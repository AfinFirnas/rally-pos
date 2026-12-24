/** Web Worker around photoPipeline.ts, so encoding a 60 MP photo never freezes the page. */
import { preparePhoto, type PreparedPhoto, type PrepareOptions } from './photoPipeline';

export interface PrepareRequest {
  id: number;
  file: File;
  options: PrepareOptions;
}
export type PrepareReply = { id: number } & ({ photo: PreparedPhoto } | { error: string });

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<PrepareRequest>) => void) | null;
  postMessage(reply: PrepareReply): void;
};

scope.onmessage = async ({ data: { id, file, options } }) => {
  try {
    scope.postMessage({ id, photo: await preparePhoto(file, options) });
  } catch (err) {
    scope.postMessage({ id, error: err instanceof Error ? err.message : String(err) });
  }
};
