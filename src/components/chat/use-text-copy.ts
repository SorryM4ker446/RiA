"use client";

import { useEffect, useRef, useState } from "react";
import { writeToClipboard } from "@/lib/clipboard";

/** Feedback belongs to the button that initiated the copy. A late result
 * cannot replace a newer one or schedule work after the control is gone. */
export function useTextCopy() {
  const [state, setState] = useState<"copied" | "refused" | null>(null);
  const attempt = useRef(0);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => {
    attempt.current++;
    window.clearTimeout(timer.current);
  }, []);
  async function copy(text: string) {
    const id = ++attempt.current;
    const result = await writeToClipboard(text);
    if (id !== attempt.current || result === "unavailable") return;
    window.clearTimeout(timer.current);
    setState(result);
    timer.current = window.setTimeout(() => setState(null), 2000);
  }
  return { state, copy };
}
