// CMS-248: files dropped on the Documents list or a Binder page are handed to
// the Upload multiple documents page, which queues each as its own row. File
// objects cannot travel in a URL, so they wait here — in memory, for the single
// navigation in between — and the upload page takes them exactly once.

let pending: File[] = [];

export function stashDroppedFiles(files: File[]): void {
  pending = files;
}

/** The dropped files, emptied on read so a later visit to the page starts clean. */
export function takeDroppedFiles(): File[] {
  const files = pending;
  pending = [];
  return files;
}
