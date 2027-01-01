import type { ZodType } from "zod";
import type { GatewayProtocol } from "../../../../electron/model-providers";
import { BodyReadError, readLimitedJson } from "../catalog-read";
import { CatalogFetchError } from "./types";
import { providerAccessFailure } from "./access-failure";

/** Each adapter supplies its own trusted URL and credentials. */
export async function fetchCatalogJson(url: string, headers: Record<string, string>, signal: AbortSignal, maxBytes = 2 * 1024 * 1024) {
  try {
    const response = await fetch(url, {
      method: "GET", cache: "no-store", redirect: "error", signal,
      headers: { Accept: "application/json", ...headers },
    });
    if (!response.ok) {
      const data = response.status === 400 || response.status === 403
        ? await readLimitedJson(response, 64 * 1024).catch(() => null) : await response.body?.cancel();
      const rejectedKey = providerAccessFailure({ statusCode: response.status, data }) === "key";
      throw new CatalogFetchError(rejectedKey || response.status === 403 ? "unauthorized" : "http", String(response.status), rejectedKey);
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
export async function fetchPagedCatalog<Row extends { modelId: string; name?: string }>(options: {
  url: URL;
  apiKey: string;
  protocol: GatewayProtocol;
  signal: AbortSignal;
  page: ZodType<CatalogPage>;
  /** null for malformed rows, undefined for unrelated products. */
  model(value: unknown): Row | null | undefined;
}) {
  const { url, apiKey, protocol, signal, page, model } = options;
  const messages = protocol === "messages";
  const headers: Record<string, string> = messages
    ? { "x-api-key": apiKey, "anthropic-version": "2023-06-01" }
    : { Authorization: "Bearer " + apiKey };
  // Keep credentials out of UI rows, persisted snapshots and next-page URLs.
  const echoesKey = (value: string) => value === apiKey || (apiKey.length >= 8 && value.includes(apiKey));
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
      if (!row || models.has(row.modelId) || echoesKey(row.modelId) || (row.name && echoesKey(row.name))) { invalidRows++; continue; }
      models.set(row.modelId, row);
    }
    if (!more) break;
    if (!cursor || !data.length || cursors.has(cursor) || echoesKey(cursor)) throw new CatalogFetchError("invalidShape");
    if (cursors.size >= 9) throw new CatalogFetchError("tooLarge");
    cursors.add(cursor);
    url.searchParams.set(messages ? "after_id" : "after", cursor);
  }
  if (!models.size) throw new CatalogFetchError("emptyCatalog", invalidRows ? String(invalidRows) : undefined);
  return { models: [...models.values()], invalidRows };
}
