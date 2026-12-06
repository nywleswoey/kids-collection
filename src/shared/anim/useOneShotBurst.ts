"use client";

import { useEffect, useState } from "react";
import { useReducedMotion } from "./useReducedMotion";

/**
 * Drives a one-shot animation burst. Bump `fire` (a counter or timestamp) to
 * trigger; the returned flag is true for `durationMs` then falls back to false.
 * Always false under reduced motion, so callers can render `null` when it is.
 */
export function useOneShotBurst(fire: number, durationMs: number): boolean {
  const reduced = useReducedMotion();
  // The last `fire` whose burst ran its course. A bumped `fire` differs from
  // it, so the burst shows in the same render as the bump.
  const [spentFire, setSpentFire] = useState(0);

  useEffect(() => {
    if (!fire || reduced) return;
    const t = setTimeout(() => setSpentFire(fire), durationMs);
    return () => clearTimeout(t);
  }, [fire, reduced, durationMs]);

  return fire !== 0 && fire !== spentFire && !reduced;
}
