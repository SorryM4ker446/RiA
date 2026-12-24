import { parentPort, workerData } from "node:worker_threads";
import { DesktopChatStorage, editSignal, type EditWork } from "./chat-storage";

const port = parentPort!;
const store = new DesktopChatStorage(workerData);
port.on("message", ({ edit, signal }: EditWork) => {
  let result: number = editSignal.failed;
  try {
    if (!edit) {
      store.close();
      result = editSignal.saved;
    } else {
      result = store.applyEdit(edit) ? editSignal.saved : editSignal.conflict;
    }
  } catch { /* A failed transaction leaves the previous version in storage. */ }
  // A synchronous transfer may be waiting on the main thread. It cannot
  // service the message event until this signal has already been published.
  Atomics.store(signal, 0, result);
  Atomics.notify(signal, 0);
  if (edit) port.postMessage(edit.ticket);
  else port.close();
});
