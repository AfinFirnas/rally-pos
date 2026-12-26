/** The running upload queue of each album, shared by every screen that shows it. */
import { digitalApi } from './digitalApi';
import { preparePhotoInBackground } from './preparePhoto';
import { PhotoUploadQueue } from './uploadQueue';

const queues = new Map<string, PhotoUploadQueue>();

function warnBeforeLeaving(event: BeforeUnloadEvent): void {
  if ([...queues.values()].some((queue) => queue.isBusy())) event.preventDefault();
}

export function uploadQueueFor(tenantId: string, albumId: string): PhotoUploadQueue {
  const key = `${tenantId}/${albumId}`;
  let queue = queues.get(key);
  if (!queue) {
    if (queues.size === 0) window.addEventListener('beforeunload', warnBeforeLeaving);
    queue = new PhotoUploadQueue(tenantId, albumId, { api: digitalApi, prepare: preparePhotoInBackground });
    queues.set(key, queue);
  }
  return queue;
}
