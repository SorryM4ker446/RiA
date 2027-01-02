/** CSS minifiers can shorten 240ms to .24s. JS animation clocks use milliseconds. */
export function motionDurationMs(name: `--dur-${string}` | "--stagger-step", style = getComputedStyle(document.documentElement), fallback = 0) {
  const value = style.getPropertyValue(name).trim();
  const duration = value.endsWith("ms") ? Number(value.slice(0, -2))
    : value.endsWith("s") ? Number(value.slice(0, -1)) * 1000 : NaN;
  return Number.isFinite(duration) && duration >= 0 ? duration : fallback;
}
