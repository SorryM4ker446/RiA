import type { Prisma } from "@prisma/client";
import { db } from "@/db";

export type WriteAccess = {
  signal?: AbortSignal;
  writeRefusal?: (tx: Prisma.TransactionClient) => Promise<Error | null>;
};

/** Check the reservation in the same snapshot as the data it protects.
 * The check can itself record an expired deadline. Commit that decision
 * without publishing the operation. An abort during publication rolls
 * back the whole write, including any associated activity records. */
export async function checkedWrite<Prepared, Saved>(
  access: WriteAccess | undefined,
  prepare: (tx: Prisma.TransactionClient) => Promise<Prepared>,
  publish: (tx: Prisma.TransactionClient, prepared: Prepared) => Promise<Saved>,
) {
  const signal = access?.signal;
  signal?.throwIfAborted();
  const result = await db.$transaction(async tx => {
    signal?.throwIfAborted();
    const prepared = await prepare(tx);
    const refusal = await access?.writeRefusal?.(tx);
    if (refusal) return { refusal };
    signal?.throwIfAborted();
    const saved = await publish(tx, prepared);
    signal?.throwIfAborted();
    return { saved };
  });
  if (result.refusal) throw result.refusal;
  return result.saved;
}
