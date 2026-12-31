import type { ZodType } from "zod";
import { BodyReadError, readLimitedJson } from "../catalog-read";
import { CatalogFetchError } from "./types";

/** Each adapter supplies its own trusted URL and credentials. */
export async function fetchCatalogJson(url: string, headers: Record<string, string>, signal: AbortSignal, maxBytes = 2 * 1024 * 1024) {
  try {
    const response = await fetch(url, {
      method: "GET", cache: "no-store", redirect: "error", signal,
      headers: { Accept: "application/json", ...headers },
    });
    if (!response.ok) {
      await response.body?.cancel();
      const unauthorized = response.status === 401 || response.status === 403;
      throw new CatalogFetchError(unauthorized ? "unauthorized" : "http", String(response.status));
    }
    return await readLimitedJson(response, maxBytes);
  } catch (error) {
    if (error instanceof CatalogFetchError) throw error;
    if (error instanceof BodyReadError) throw new CatalogFetchError(error.failure);
    if (signal.aborted || (error instanceof Error && error.name === "AbortError")) throw new CatalogFetchError("timeout");
    throw new CatalogFetchError("network");
  }
}

type CatalogPage = { data: unknown[]; has_more?: boolean; last_id?: string | null };

/** Never publish a partial account catalog as evidence of a delisting. */
export async function fetchPagedCatalog<Row extends { modelId: string }>(options: {
  url: URL;
  headers: Record<string, string>;
  signal: AbortSignal;
  cursorParam: string;
  page: ZodType<CatalogPage>;
  /** null for malformed rows, undefined for unrelated products. */
  model(value: unknown): Row | null | undefined;
}) {
  const { url, headers, signal, cursorParam, page, model } = options;
  const models = new Map<string, Row>();
  const cursors = new Set<string>();
  let invalidRows = 0;
  for (;;) {
    const parsed = page.safeParse(await fetchCatalogJson(url.href, headers, signal));
    if (!parsed.success) throw new CatalogFetchError("invalidShape");
    const { data, has_more: more, last_id: cursor } = parsed.data;
    for (const value of data) {
      const row = model(value);
      if (row === undefined) continue;
      if (!row || models.has(row.modelId)) { invalidRows++; continue; }
      models.set(row.modelId, row);
    }
    if (!more) break;
    if (!cursor || !data.length || cursors.has(cursor)) throw new CatalogFetchError("invalidShape");
    if (cursors.size >= 9) throw new CatalogFetchError("tooLarge");
    cursors.add(cursor);
    url.searchParams.set(cursorParam, cursor);
  }
  if (!models.size) throw new CatalogFetchError("emptyCatalog", invalidRows ? String(invalidRows) : undefined);
  return { models: [...models.values()], invalidRows };
}
