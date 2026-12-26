/**
 * Uploads for one album. Lives outside React so a running upload survives
 * switching to the POS tab and back.
 *
 *   waiting -> preparing (one at a time) -> uploading (up to 3) -> done
 *
 * A photo that fails or is cancelled gives its booked space back at once.
 */
import { ApiHttpError } from '../../services/api/http';
import { albumFullMessage, type AlbumDetail, type StorageUsage } from './digitalContracts';
import type { digitalApi } from './digitalApi';
import type { PreparedPhoto, PrepareOptions } from './photoPipeline';
import { rejectPhotoFile } from './photoRules';

export type UploadStatus = 'waiting' | 'preparing' | 'uploading' | 'done' | 'failed';

export interface UploadItem {
  key: number;
  name: string;
  status: UploadStatus;
  sizeBytes: number;
  /** 0..1 of master + preview. */
  progress: number;
  error: string | null;
  canRetry: boolean;
}

export interface UploadSnapshot {
  items: readonly UploadItem[];
  /** The album after the latest finished photo. */
  detail: AlbumDetail | null;
}

export interface UploadQueueDeps {
  api: Pick<
    typeof digitalApi,
    'startPhotoUpload' | 'uploadFile' | 'completePhotoUpload' | 'deletePhoto'
  >;
  prepare: (file: File, options: PrepareOptions) => Promise<PreparedPhoto>;
}

const PARALLEL_UPLOADS = 3;
/** 409 album or booth full, 507 all of RallyPOS full: the photos behind this one would fail too. */
const FULL_STATUSES = new Set([409, 507]);

interface Job {
  file: File;
  optimize: boolean;
  abort: AbortController;
}

const isActive = (item: UploadItem) => item.status !== 'done' && item.status !== 'failed';

export class PhotoUploadQueue {
  private snapshot: UploadSnapshot = { items: [], detail: null };
  private readonly jobs = new Map<number, Job>();
  private readonly listeners = new Set<() => void>();
  private nextKey = 1;
  private maxPhotoBytes = 0;
  private preparing = false;
  private uploading = 0;
  private confirming: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly tenantId: string,
    private readonly albumId: string,
    private readonly deps: UploadQueueDeps
  ) {}

  getSnapshot = (): UploadSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  isBusy(): boolean {
    return this.snapshot.items.some(isActive);
  }

  /** `photoCount` = photos already in the album. */
  add(files: readonly File[], options: { optimize: boolean; usage: StorageUsage; photoCount: number }): void {
    const { optimize, usage, photoCount } = options;
    this.maxPhotoBytes = usage.max_photo_bytes;
    let free = usage.max_photos_per_album - photoCount - this.snapshot.items.filter(isActive).length;
    const added = files.map((file): UploadItem => {
      let error = rejectPhotoFile(file, { maxPhotoBytes: usage.max_photo_bytes, optimize });
      if (!error && free <= 0) error = albumFullMessage(usage.max_photos_per_album);
      if (!error) free -= 1;
      const key = this.nextKey++;
      if (!error) this.jobs.set(key, { file, optimize, abort: new AbortController() });
      return {
        key,
        name: file.name,
        status: error ? 'failed' : 'waiting',
        sizeBytes: file.size,
        progress: 0,
        error,
        canRetry: false,
      };
    });
    // Finished rows of the previous batch have done their job.
    this.publish({ items: [...this.snapshot.items.filter((i) => i.status !== 'done'), ...added] });
    this.pump();
  }

  retry(key: number): void {
    const job = this.jobs.get(key);
    if (!job || this.find(key)?.status !== 'failed') return;
    job.abort = new AbortController();
    this.update(key, { status: 'waiting', progress: 0, error: null, canRetry: false });
    this.pump();
  }

  /** Cancel a running upload, or clear a finished / failed row. */
  remove(key: number): void {
    this.jobs.get(key)?.abort.abort();
    this.jobs.delete(key);
    this.publish({ items: this.snapshot.items.filter((i) => i.key !== key) });
    this.pump();
  }

  clearFinished(): void {
    for (const item of this.snapshot.items) if (!isActive(item)) this.jobs.delete(item.key);
    this.publish({ items: this.snapshot.items.filter(isActive) });
  }

  private find(key: number): UploadItem | undefined {
    return this.snapshot.items.find((i) => i.key === key);
  }

  private publish(change: Partial<UploadSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...change };
    for (const listener of this.listeners) listener();
  }

  private update(key: number, change: Partial<UploadItem>): void {
    this.publish({ items: this.snapshot.items.map((i) => (i.key === key ? { ...i, ...change } : i)) });
  }

  private fail(key: number, err: unknown): void {
    this.update(key, {
      status: 'failed',
      error: err instanceof Error ? err.message : 'This upload failed. Please try again.',
      canRetry: true,
    });
    if (!(err instanceof ApiHttpError) || !FULL_STATUSES.has(err.status)) return;
    for (const item of this.snapshot.items) {
      if (item.status === 'waiting') this.update(item.key, { status: 'failed', error: err.message, canRetry: true });
    }
  }

  /** Start the next photo whenever there is room for one. */
  private pump(): void {
    if (this.preparing || this.uploading >= PARALLEL_UPLOADS) return;
    const next = this.snapshot.items.find((i) => i.status === 'waiting');
    const job = next && this.jobs.get(next.key);
    if (!next || !job) return;
    this.preparing = true;
    void this.run(next.key, job);
  }

  private async run(key: number, job: Job): Promise<void> {
    const { signal } = job.abort;
    let photo: PreparedPhoto;
    try {
      this.update(key, { status: 'preparing' });
      photo = await this.deps.prepare(job.file, { optimize: job.optimize, maxPhotoBytes: this.maxPhotoBytes });
      signal.throwIfAborted();
    } catch (err) {
      if (!signal.aborted) this.fail(key, err);
      this.preparing = false;
      this.pump();
      return;
    }
    this.uploading += 1;
    this.preparing = false;
    const upload = this.upload(key, photo, signal);
    this.pump();
    try {
      await upload;
    } catch (err) {
      if (!signal.aborted) this.fail(key, err);
    } finally {
      this.uploading -= 1;
      this.pump();
    }
  }

  private async upload(key: number, photo: PreparedPhoto, signal: AbortSignal): Promise<void> {
    const { api } = this.deps;
    const totalBytes = photo.master.size + photo.preview.size;
    this.update(key, { status: 'uploading', sizeBytes: photo.master.size });
    const { filename, mime_type, width, height } = photo;
    const intent = await api.startPhotoUpload(this.tenantId, this.albumId, {
      filename,
      mime_type,
      width,
      height,
      master_size_bytes: photo.master.size,
      preview_size_bytes: photo.preview.size,
    });
    try {
      signal.throwIfAborted();
      const report = (sentBytes: number) => this.update(key, { progress: Math.min(1, sentBytes / totalBytes) });
      // The small preview goes first: a dead connection shows before 50 MB were sent.
      await api.uploadFile(intent.preview_upload, photo.preview, { signal });
      await api.uploadFile(intent.master_upload, photo.master, {
        signal,
        onProgress: (sent) => report(photo.preview.size + sent),
      });
      // One at a time, so `detail` always holds the newest state of the album.
      const confirmed = this.confirming.then(() => {
        signal.throwIfAborted();
        return api.completePhotoUpload(this.tenantId, this.albumId, intent.photo_id);
      });
      this.confirming = confirmed.catch(() => undefined);
      const detail = await confirmed;
      this.jobs.delete(key);
      this.publish({ detail });
      this.update(key, { status: 'done', progress: 1 });
    } catch (err) {
      // Give the booked space back. If this fails too, the server does it later.
      await api.deletePhoto(this.tenantId, this.albumId, intent.photo_id).catch(() => undefined);
      throw err;
    }
  }
}
