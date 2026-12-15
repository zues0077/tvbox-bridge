'use strict';

// Share preparation, but release a cancelled caller immediately. Other callers
// keep their work; the underlying task is cancelled when nobody needs it.
function sharedTask(tasks, key, run, signal) {
  signal?.throwIfAborted();
  let entry = tasks.get(key);
  if (!entry || entry.controller.signal.aborted) {
    entry = { controller: new AbortController(), users: 0 };
    tasks.set(key, entry);
    entry.promise = Promise.resolve().then(() => run(entry.controller.signal)).finally(() => {
      if (tasks.get(key) === entry) tasks.delete(key);
    });
  }
  entry.users++;
  let onAbort;
  return new Promise((resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    entry.promise.then(resolve, reject);
  }).finally(() => {
    signal?.removeEventListener('abort', onAbort);
    if (--entry.users === 0) entry.controller.abort();
  });
}

module.exports = { sharedTask };
