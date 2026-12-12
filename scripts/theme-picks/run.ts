/**
 * Orders `theme-picks`' two steps: record the picks, then (only with
 * `--animate`, only if recording succeeded) animate the legendary cards.
 * The steps are injected so tests need neither the seed file nor `grok`.
 */
import type { ThemePicksArgs } from "./args";

interface ThemePicksSteps {
  /** Writes the picks; returns 0 on success, non-zero when it refused or failed. */
  record: () => number;
  /** Runs the `--auto-video` lane for the theme; returns 0 on success. */
  animate: (themeName: string) => number;
}

export function runThemePicks(args: ThemePicksArgs, steps: ThemePicksSteps): number {
  const recorded = steps.record();
  if (recorded !== 0 || !args.animate) return recorded;

  console.log(`\nAnimating "${args.themeName}" legendary cards (--auto-video)...`);
  const animated = steps.animate(args.themeName);
  if (animated !== 0) {
    console.error(
      `\n⛔ Animation failed (exit ${animated}). The picks above are recorded and stand.\n` +
        `   Re-run the animate step alone: pnpm supergrok "${args.themeName}" --auto-video`,
    );
    return animated;
  }
  return 0;
}
