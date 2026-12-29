import { z } from "zod";

/** Display quotes, separate from user-configured rates used to estimate calls. */
export const catalogPriceSchema = z.object({
  billable: z.string().min(1).max(160),
  unit: z.string().min(1).max(80),
  costUsd: z.string().max(80),
  variant: z.string().max(160).optional(),
  provider: z.string().max(160).optional(),
});
export type CatalogPrice = z.infer<typeof catalogPriceSchema>;

export const catalogPriceInfoSchema = z.object({
  rates: z.array(catalogPriceSchema).max(2000),
  updatedAt: z.iso.datetime().nullable(),
  error: z.boolean(),
});
export type CatalogPriceInfo = z.infer<typeof catalogPriceInfoSchema>;

export function numericPrice(raw: unknown): number | null {
  if (typeof raw !== "number" && typeof raw !== "string") return null;
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(String(raw).trim())) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

const imagePrice = z.object({
  billable: z.string().min(1).max(160), unit: z.string().min(1).max(80),
  cost_usd: z.union([z.string().max(80), z.number()]),
  variant: z.string().max(160).optional(),
});

export function openRouterImagePrices(value: unknown): { rates: CatalogPrice[]; error: boolean } {
  const parsed = z.object({ endpoints: z.array(z.object({
    provider_name: z.string().max(160).optional(), pricing: z.array(z.unknown()).max(100).optional(),
  }).passthrough()).max(100) }).safeParse(value);
  if (!parsed.success) return { rates: [], error: true };
  let error = false;
  const unique = new Map<string, CatalogPrice>();
  for (const endpoint of parsed.data.endpoints) {
    for (const raw of endpoint.pricing ?? []) {
      const price = imagePrice.safeParse(raw);
      if (!price.success || numericPrice(price.data.cost_usd) === null) { error = true; continue; }
      const rate: CatalogPrice = {
        billable: price.data.billable, unit: price.data.unit, costUsd: String(price.data.cost_usd),
        ...(price.data.variant ? { variant: price.data.variant } : {}),
        ...(endpoint.provider_name ? { provider: endpoint.provider_name } : {}),
      };
      unique.set(JSON.stringify(rate), rate);
    }
  }
  if (unique.size > 2000) error = true;
  return { rates: [...unique.values()].slice(0, 2000), error };
}
