export const WEB_PAGE_LIMITS = {
  bytes: 10 * 1024 * 1024,
  timeoutMs: 30_000,
  redirects: 10,
  defaultCharacters: 20_000,
  maxCharacters: 200_000,
  /** Pages kept for reading on in parts, and for how long. */
  cachedPages: 30,
  cacheMs: 15 * 60_000,
} as const;
