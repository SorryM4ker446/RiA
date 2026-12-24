// The version is fixed for this document, including while a suspended
// window is reconnecting. Never adopt a new version in an old session.
export function windowVersion() {
  return typeof document === "undefined" ? "original" : document.documentElement.dataset?.workspaceVersion ?? "original";
}

export function storagePrefix() {
  const version = windowVersion();
  return version === "original" ? "" : version + "/";
}

export function workspaceHeaders(options?: RequestInit) {
  const headers = new Headers(options?.headers);
  headers.set("X-RiA-Workspace", windowVersion());
  return headers;
}

/** Keep the version of the initiating window across navigation and restore. */
export function workspaceFetch(url: string, options?: RequestInit) {
  return fetch(url, { ...options, headers: workspaceHeaders(options) });
}
