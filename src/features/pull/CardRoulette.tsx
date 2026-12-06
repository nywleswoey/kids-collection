"use client";

import { useEffect, useRef, useState } from "react";
import { CardImage } from "@/shared/card/CardImage";
import type { Card, Rarity } from "@/lib/types";
import { shouldAnimate } from "@/shared/card/rarity";
import { rarityClass } from "@/shared/card/rarity";
import { useSound } from "@/shared/sound/useSound";
import { FLASH_DIM, buildFlashDelays } from "./roulette-schedule";

export type FlashCard = { id: string; imageUrl: string; rarity: Rarity };

/**
 * Pre-reveal slot-machine (INCREMENT 7 FR1). Rapidly flashes real card fronts
 * from the pool, decelerating over ~2.5s, then lands on `finalCard` and calls
 * `onDone`. Reduced-motion skips straight to `onDone`.
 */
export function CardRoulette({
  finalCard,
  pool,
  onDone,
}: {
  finalCard: Card;
  pool: FlashCard[];
  onDone: () => void;
}) {
  const final: FlashCard = {
    id: finalCard.id,
    imageUrl: finalCard.imageUrl,
    rarity: finalCard.rarity,
  };
  const flashPool = pool.length > 0 ? pool : [final];
  const [shown, setShown] = useState<FlashCard>(flashPool[0]);
  const { play } = useSound();
  const idx = useRef(0);

  useEffect(() => {
    if (!shouldAnimate()) {
      onDone();
      return;
    }

    const delays = buildFlashDelays();
    let cancelled = false;
    const timers: ReturnType<typeof setTimeout>[] = [];
    let elapsed = 0;

    delays.forEach((delay, i) => {
      elapsed += delay;
      const timer = setTimeout(() => {
        if (cancelled) return;
        const isLast = i === delays.length - 1;
        if (isLast) {
          setShown(final);
          play("flip");
          onDone();
        } else {
          idx.current = (idx.current + 1) % flashPool.length;
          setShown(flashPool[idx.current]);
          play("click");
        }
      }, elapsed);
      timers.push(timer);
    });

    return () => {
      cancelled = true;
      timers.forEach(clearTimeout);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one spin per final card; a parent re-render (a new onDone, a sound toggle) must not restart it; useEffectEvent would fix it but is missing from Next 15's bundled React (TOT-101)
  }, [finalCard.id]);

  return (
    <div
      className={`card ${rarityClass(shown.rarity)} h-80 w-72 overflow-hidden bg-white/10`}
      data-testid="card-roulette"
      aria-hidden
    >
      <div className="card__holo" />
      <CardImage src={shown.imageUrl} alt="" dim={FLASH_DIM} priority />
    </div>
  );
}
