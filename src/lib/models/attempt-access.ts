/** A local refusal also rules out an alternate model or a degraded result. */
export function attemptAccess(check?: () => Promise<void>) {
  let refused = false;
  const beforeSubmit = check && (async () => {
    try { await check(); }
    catch (error) { refused = true; throw error; }
  });
  return { beforeSubmit, canFallback: () => !refused };
}
