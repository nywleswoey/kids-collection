"use client";

import { useSyncExternalStore } from "react";
import { prefersReducedMotion } from "@/lib/motion";

function subscribe(onChange: () => void): () => void {
  if (!window.matchMedia) return () => {};
  const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
  mq.addEventListener("change", onChange);
  return () => mq.removeEventListener("change", onChange);
}

/**
 * True when the OS asks for reduced motion, live-updating on the media query.
 * The server snapshot is false, so hydration matches SSR; a component mounted
 * after hydration reads the real value on its first render.
 */
export function useReducedMotion(): boolean {
  return useSyncExternalStore(subscribe, prefersReducedMotion, () => false);
}
