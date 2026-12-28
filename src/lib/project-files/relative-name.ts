/** Preserve invalid segments for the grant resolver. Never resolve a parent
 * segment or turn a relative name into an absolute one. */
export function workspacePathName(value: string): string {
  const name = value.trim().replaceAll("\\", "/");
  if (!name.startsWith("./")) return name;
  const relative = name.replace(/^(?:\.\/)+/, "");
  if (!relative) return ".";
  if (/^[\s/]|[:\0]|(?:^|\/)\.{1,2}(?:\/|$)/.test(relative)) return name;
  return relative;
}

/** Compare the nonempty components accepted by the relative path resolver.
 * An absolute or malformed spelling must not acquire a relative identity. */
export function workspacePathKey(value: string): string {
  const name = workspacePathName(value);
  if (/^\/|[:\0]|(?:^|\/)\.{1,2}(?:\/|$)/.test(name)) return name;
  return name.split("/").filter(Boolean).join("/");
}
