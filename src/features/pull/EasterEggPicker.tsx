"use client";

import posthog from "posthog-js";
import { CardImage } from "@/shared/card/CardImage";
import { useRef, useState } from "react";
import type { Card as CardType, Rarity } from "@/lib/types";
import { Card } from "@/shared/card/Card";
import { RARITY_META } from "@/shared/card/rarity";
import { Fireworks } from "@/shared/anim/Fireworks";
import { ErrorBanner } from "@/shared/ui/ErrorBanner";
import { useSound } from "@/shared/sound/useSound";
import { playFanfare } from "@/shared/sound/sfx";
import { recoverIfStale } from "@/shared/stale-deploy/recovery";
import { claimEasterEggAction } from "./actions";
import type { PullOutcome } from "./pull-service";
import "@/shared/anim/anim.css";

type Phase = "choosing" | "revealed";

/**
 * Rare pick-1-of-5 easter egg (U6-FR2/FR3/FR4). Kid picks a card; the server
 * claim decides/records it, then straight to fireworks + the revealed card.
 * Inc13 FR5: the post-pick roulette spin is removed — the child already chose,
 * so the suspense spin added nothing. Uses the static Card (fireworks only).
 */
export function EasterEggPicker({
  choices,
  ownedCounts = {},
  revealRarity,
  offer,
  onDone,
}: {
  choices: CardType[];
  /** Inc16 FR4: active child's owned count per choice card (0 = new). */
  ownedCounts?: Record<string, number>;
  /** Inc19 FR4: server-rolled tier for the unified Easter Egg ticket, surprise-
   *  revealed above the choices. Absent for the random ~1% eggs. */
  revealRarity?: Rarity;
  offer: string;
  // `claimEasterEggAction` never returns the pull()-only "still in progress"
  // outcome (#kcpi), so excluding it keeps the callback's `card`/`isDuplicate`
  // fields narrowed without the caller needing its own guard.
  onDone: (result: Extract<PullOutcome, { outOfTokens: false; stillInProgress?: false; refunded?: false }>) => void;
}) {
  const [phase, setPhase] = useState<Phase>("choosing");
  const [active, setActive] = useState(-1);
  const [won, setWon] = useState<CardType | null>(null);
  const [fire, setFire] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const { play } = useSound();
  // Guards a double tap BEFORE the first await settles (`phase` alone doesn't:
  // it only flips to "revealed" after the server round trip, so two taps fired
  // in quick succession would both pass that check). The server is the real
  // backstop (claimEasterEgg's offer is single-use), but failing fast here
  // means a double tap never even shows the WRONG choice highlighted.
  const submittingRef = useRef(false);

  async function pick(index: number) {
    if (phase !== "choosing" || submittingRef.current) return;
    submittingRef.current = true;

    let result: PullOutcome;
    try {
      result = await claimEasterEggAction(offer, choices[index].id);
    } catch (e) {
      submittingRef.current = false;
      // A page from before a deploy is reloading; say nothing about the prize.
      if (recoverIfStale(e)) return;
      setError("That prize expired — discover again for another chance!");
      return;
    }
    if (result.refunded) {
      setError("That prize got stuck, so your ticket was given back — discover again!");
      return;
    }
    if (result.outOfTokens || !("card" in result)) {
      submittingRef.current = false;
      setError("Out of tickets to claim this prize.");
      return;
    }

    // Inc13 FR5: no roulette — reveal the chosen card immediately.
    setActive(index);
    setWon(result.card);
    setFire((n) => n + 1);
    setPhase("revealed");
    // Inc15 FR2/FR3.3: layer the reward fanfare on the jackpot when epic/legendary.
    playFanfare(play, result.card.rarity);
    posthog.capture("easter_egg_picked", {
      card_rarity: result.card.rarity,
      is_new_card: (ownedCounts[result.card.id] ?? 0) === 0,
    });
    onDone(result);
  }

  if (phase === "revealed" && won) {
    return (
      <div className="flex flex-col items-center gap-3" data-testid="easter-egg-won">
        <span className="pill pill--gold text-base">🎆 Jackpot! 🎆</span>
        <Card card={won} interactive size="lg" />
        <Fireworks fire={fire} />
      </div>
    );
  }

  return (
    <div className="flex flex-col items-center gap-5" data-testid="easter-egg-picker">
      <div className="flex flex-col items-center gap-1 text-center">
        {revealRarity ? (
          <span
            data-testid="easter-egg-reveal"
            className="pill pill--gold text-base"
            style={{ color: RARITY_META[revealRarity].frame }}
          >
            🥚 {RARITY_META[revealRarity].label} Egg! 🥚
          </span>
        ) : (
          <span className="pill pill--gold text-base">✨ Lucky Star! ✨</span>
        )}
        <p className="display text-lg">Pick one special card!</p>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
        {choices.map((c, i) => {
          const meta = RARITY_META[c.rarity];
          const owned = ownedCounts[c.id] ?? 0; // Inc16 FR4
          return (
            <button
              key={c.id}
              type="button"
              disabled={phase !== "choosing"}
              onClick={() => void pick(i)}
              data-testid={`easter-egg-choice-${i}`}
              className={`roulette-item ${active === i ? "roulette-item--active" : ""} relative overflow-hidden rounded-xl border-2 bg-white/10 disabled:cursor-default`}
              style={{ borderColor: meta.frame }}
            >
              <span className="rarity-badge">{meta.label}</span>
              {owned === 0 ? (
                <span
                  data-testid={`easter-egg-new-${i}`}
                  className="badge-new absolute right-1 top-1"
                >
                  🆕 New
                </span>
              ) : (
                <span
                  data-testid={`easter-egg-dup-${i}`}
                  className="badge-count absolute right-1 top-1"
                >
                  ➕ ×{owned}
                </span>
              )}
              <CardImage src={c.imageUrl} alt={c.name} dim={200} />
            </button>
          );
        })}
      </div>

      <ErrorBanner testId="easter-egg-error" message={error} />
    </div>
  );
}
