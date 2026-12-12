"use client";

import { useEffect, useState } from "react";
import { useOneShotBurst } from "./useOneShotBurst";
import { useReducedMotion } from "./useReducedMotion";

/**
 * Periodic asteroid that streaks across the play-area backdrop (Increment 3).
 * One at a time, every ~8–15s, purely decorative (behind content, aria-hidden,
 * non-interactive). Disabled under prefers-reduced-motion; SSR-safe (renders
 * nothing until mounted). Self-cleans all timers on unmount.
 */

const MIN_GAP_MS = 8_000;
const MAX_GAP_MS = 15_000;
const FLIGHT_MS = 1_500; // must match asteroid-streak keyframe pacing

interface Streak {
  id: number;
  top: number; // vh start offset, %
}

/**
 * Periodic asteroid animation component. Streaks across backdrop every 8-15
 * seconds. Respects reduced-motion preference. Accepts optional `trigger` prop
 * for on-demand streaks (admin panel).
 */
export function Asteroids({ trigger = 0 }: { trigger?: number } = {}) {
  const reduced = useReducedMotion();
  const [streak, setStreak] = useState<Streak | null>(null);
  // On-demand streak when `trigger` changes (admin effect panel, U4-FR3).
  const onDemand = useOneShotBurst(trigger, FLIGHT_MS);

  useEffect(() => {
    if (reduced) return;

    let nextId = 0;
    let flightTimer: ReturnType<typeof setTimeout> | undefined;

    const scheduleNext = () => {
      const gap = MIN_GAP_MS + Math.random() * (MAX_GAP_MS - MIN_GAP_MS);
      return setTimeout(fire, gap);
    };

    function fire() {
      setStreak({ id: nextId++, top: 4 + Math.random() * 46 });
      flightTimer = setTimeout(() => {
        setStreak(null);
        gapTimer = scheduleNext();
      }, FLIGHT_MS);
    }

    let gapTimer = scheduleNext();

    return () => {
      clearTimeout(gapTimer);
      if (flightTimer) clearTimeout(flightTimer);
    };
  }, [reduced]);

  // Render must stay pure, so the on-demand start height is a fixed spread of
  // `trigger` (as Confetti does per burst) rather than Math.random.
  const shown = onDemand
    ? { id: 1_000_000 + trigger, top: 4 + ((Math.sin(trigger * 12.9) + 1) / 2) * 46 }
    : streak;

  if (!shown || reduced) return null;

  return (
    <div className="asteroid-layer" aria-hidden>
      <span
        key={shown.id}
        className="asteroid"
        style={{ top: `${shown.top}%`, animationDuration: `${FLIGHT_MS}ms` }}
      >
        ☄️
      </span>
    </div>
  );
}
