"use client";

import { useContext, useEffect, useState } from "react";
import { SoundContext } from "@/shared/sound/SoundProvider";
import { useSound } from "@/shared/sound/useSound";
import { Confetti } from "@/shared/anim/Confetti";
import { storageGet, storageSet } from "@/lib/storage";

/**
 * Fires a fanfare + confetti once per session when a theme set is complete,
 * so revisiting the binder doesn't re-celebrate every load.
 */
export function SetCompleteCelebration({ themeId }: { themeId: string }) {
  const inPlayArea = useContext(SoundContext) !== null;
  const { play } = useSound();
  const [fire, setFire] = useState(0);

  useEffect(() => {
    if (!inPlayArea) return; // outside the play area (e.g. admin) → no celebration
    const key = `kc.snd.celebrated.${themeId}`;
    if (storageGet("sessionStorage", key) === "1") return;
    storageSet("sessionStorage", key, "1");
    play("setComplete");
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the once-per-session check reads sessionStorage, which exists only after hydration
    setFire((n) => n + 1);
  }, [themeId, play, inPlayArea]);

  return <Confetti fire={fire} count={50} />;
}
