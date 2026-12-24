/** Prepares photos in the background worker, one at a time. */
import type { PreparedPhoto, PrepareOptions } from './photoPipeline';
import type { PrepareReply, PrepareRequest } from './photoWorker';

type Waiting = { resolve: (photo: PreparedPhoto) => void; reject: (err: Error) => void };

const waiting = new Map<number, Waiting>();
let nextId = 1;
/** undefined = not started yet, null = this browser cannot run it. */
let worker: Worker | null | undefined;

function startWorker(): Worker | null {
  // Without OffscreenCanvas a worker has nothing to draw on (older Safari).
  if (typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined') return null;
  const started = new Worker(new URL('./photoWorker.ts', import.meta.url), { type: 'module' });
  started.onmessage = ({ data }: MessageEvent<PrepareReply>) => {
    const job = waiting.get(data.id);
    waiting.delete(data.id);
    if ('photo' in data) job?.resolve(data.photo);
    else job?.reject(new Error(data.error));
  };
  // The worker script did not load or ran out of memory: fail its jobs, start a fresh one next time.
  started.onerror = () => {
    started.terminate();
    worker = undefined;
    for (const job of waiting.values()) job.reject(new Error('This photo could not be prepared. Please try again.'));
    waiting.clear();
  };
  return started;
}

export async function preparePhotoInBackground(file: File, options: PrepareOptions): Promise<PreparedPhoto> {
  if (worker === undefined) worker = startWorker();
  const active = worker;
  if (!active) return (await import('./photoPipeline')).preparePhoto(file, options);
  return new Promise((resolve, reject) => {
    const id = nextId++;
    waiting.set(id, { resolve, reject });
    active.postMessage({ id, file, options } satisfies PrepareRequest);
  });
}
