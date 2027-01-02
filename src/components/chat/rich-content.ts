"use client";
import { useEffect, useSyncExternalStore } from "react";

/*
 * The heavier parts of rendering an answer (code highlighting, formulas,
 * diagrams) load on first need, once, and only on the reader's side: an answer
 * without code, a formula or a diagram never pays for them.
 */

type Lazy<T> = { get: () => T | null; load: () => Promise<T>; subscribe: (listener: () => void) => () => void };

function lazy<T>(importer: () => Promise<T>): Lazy<T> {
  let value: T | null = null, pending: Promise<T> | null = null;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    load: () => (pending ??= importer().then(result => { value = result; for (const listener of listeners) listener(); return result; }, error => { pending = null; throw error; })),
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}

export const highlighter = lazy(() => import("highlight.js/lib/common").then(module => module.default));
export const mathPlugins = lazy(() => import("./math-runtime").then(module => module.mathRuntime));

const empty = () => null;
const inactive = () => () => {};

/** Only blocks that need this library subscribe to its arrival. */
export function useLazy<T>(source: Lazy<T>, wanted: boolean): T | null {
  const value = useSyncExternalStore(wanted ? source.subscribe : inactive, wanted ? source.get : empty, empty);
  useEffect(() => { if (wanted && !value) void source.load().catch(() => {}); }, [source, wanted, value]);
  return wanted ? value : null;
}
