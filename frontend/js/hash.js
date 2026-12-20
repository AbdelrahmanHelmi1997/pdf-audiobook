// A book's identity: the SHA-256 of its contents. The same PDF gets the same id on every
// device, whatever its file name; only this id (never the file) is sent to an account.

let worker = null;
let nextId = 0;
const waiting = new Map();

function getWorker() {
  if (!worker) {
    worker = new Worker(new URL("./hash-worker.js", import.meta.url));
    worker.onmessage = ({ data: { id, hash, error } }) => {
      const request = waiting.get(id);
      waiting.delete(id);
      if (error) request?.reject(new Error(error));
      else request?.resolve(hash);
    };
  }
  return worker;
}

// Resolves to "sha256:<64 hex digits>".
export function contentHash(file) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve: (hex) => resolve(`sha256:${hex}`), reject });
    getWorker().postMessage({ id, file });
  });
}
