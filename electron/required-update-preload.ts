import { ipcRenderer } from "electron";
import type { RequiredUpdateView } from "./required-update-window";

// The page itself has no script or desktop bridge. Only this window's main
// process receives its two choices. All dynamic text stays out of the HTML.
window.addEventListener("DOMContentLoaded", () => {
  if (location.protocol !== "data:") return;
  const apply = document.querySelector<HTMLButtonElement>("#apply")!;
  const quit = document.querySelector<HTMLButtonElement>("#quit")!;
  const heading = document.querySelector("h1")!;
  const detail = document.querySelector("#detail")!;
  const status = document.querySelector("#status")!;
  const progress = document.querySelector("progress")!;
  apply.addEventListener("click", () => {
    apply.disabled = true;
    ipcRenderer.send("required-update:apply");
  });
  quit.addEventListener("click", () => ipcRenderer.send("required-update:quit"));
  window.addEventListener("keydown", event => {
    if (event.key === "Escape" && !event.isComposing) quit.click();
  });
  let presented = false;
  ipcRenderer.on("required-update:view", (_event, view: RequiredUpdateView) => {
    if (heading.textContent !== view.title) heading.textContent = view.title;
    if (detail.textContent !== view.detail) detail.textContent = view.detail;
    status.textContent = view.status;
    status.classList.toggle("error", view.error);
    progress.hidden = !view.checking && view.percent === null;
    if (view.percent !== null) progress.value = view.percent;
    apply.hidden = apply.disabled = !view.canApply;
    quit.disabled = !view.canQuit;
    if (!presented) {
      presented = true;
      void document.fonts.ready.then(() => ipcRenderer.send("required-update:presented"));
    }
  });
});
