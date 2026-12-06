/**
 * Real `claude -p` invocation for the judge step, wrapped so
 * `src/seed/judge.ts` stays spawn-free and testable — the same split
 * `scripts/supergrok-helper/index.ts` uses for `grok -p` (`runGrokHeadless` /
 * `grokCliAvailable`).
 *
 * `--allowedTools Read` scopes the headless session to reading the candidate
 * image files named in the prompt and nothing else — no Bash, no edits, no
 * network calls of its own. No API key, no SDK: this only ever spawns the
 * locally installed, signed-in `claude` CLI.
 */
import { spawnSync } from "node:child_process";
import type { JudgeRunner, RunJudgeResult } from "@/seed/judge";

/** True when a `claude` executable can be spawned at all (not ENOENT). */
export function claudeCliAvailable(): boolean {
  const { error }: { error?: NodeJS.ErrnoException } = spawnSync("claude", ["--version"], { encoding: "utf8" });
  return error?.code !== "ENOENT";
}

export function runClaudeHeadless(prompt: string, timeoutMs: number): RunJudgeResult {
  const result = spawnSync(
    "claude",
    ["-p", prompt, "--output-format", "json", "--allowedTools", "Read", "--permission-mode", "dontAsk"],
    { timeout: timeoutMs, encoding: "utf8" },
  );
  const error: NodeJS.ErrnoException | undefined = result.error;
  if (error?.code === "ETIMEDOUT") {
    return { ok: false, timedOut: true };
  }
  if (error) return { ok: false, timedOut: false, error: error.message };
  if (result.signal) return { ok: false, timedOut: false, error: `claude killed by ${result.signal}` };
  if (result.status !== 0) {
    const output = (result.stderr || result.stdout || "").trim();
    return {
      ok: false,
      timedOut: false,
      error: `claude exited with status ${result.status}${output ? `: ${output}` : ""}`,
    };
  }
  return { ok: true, timedOut: false, output: result.stdout };
}

export const judgeRunner: JudgeRunner = (prompt, timeoutMs) => runClaudeHeadless(prompt, timeoutMs);
