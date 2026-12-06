import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const afterResponse: Array<() => unknown> = [];
vi.mock("next/server", () => ({ after: (task: () => unknown) => void afterResponse.push(task) }));

// A stand-in for PostHog's ingest endpoint that answers slowly, so a caller that
// does not wait for the reply sees nothing acknowledged yet.
const acknowledged: string[] = [];
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk: Buffer) => (body += chunk.toString()));
  req.on("end", () => {
    setTimeout(() => {
      const { batch } = JSON.parse(body) as { batch: Array<{ event: string }> };
      acknowledged.push(...batch.map((m) => m.event));
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    }, 100);
  });
});

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  vi.stubEnv("NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN", "phc_test");
  vi.stubEnv("NEXT_PUBLIC_POSTHOG_HOST", `http://127.0.0.1:${port}`);
});

afterAll(() => {
  vi.unstubAllEnvs();
  server.close();
});

beforeEach(() => {
  afterResponse.length = 0;
  acknowledged.length = 0;
});

async function runAfterResponse(): Promise<void> {
  await Promise.all(afterResponse.map((task) => task()));
}

describe("server-side PostHog delivery", () => {
  it("sends a captured event once the response is out, and the after-response task waits for the reply", async () => {
    const { flushAfterResponse, getPostHogClient } = await import("@/lib/posthog-server");
    const posthog = getPostHogClient()!;
    posthog.capture({ distinctId: "parent-1", event: "admin_unlocked" });
    flushAfterResponse(posthog);

    expect(afterResponse).toHaveLength(1);
    await runAfterResponse();
    expect(acknowledged).toEqual(["admin_unlocked"]);
  });

  it("keeps the shared client usable for the next request after a flush", async () => {
    const { flushAfterResponse, getPostHogClient } = await import("@/lib/posthog-server");
    const posthog = getPostHogClient()!;
    posthog.capture({ distinctId: "parent-1", event: "tokens_granted" });
    flushAfterResponse(posthog);
    await runAfterResponse();
    afterResponse.length = 0;

    posthog.capture({ distinctId: "parent-1", event: "profile_selected" });
    flushAfterResponse(posthog);
    await runAfterResponse();
    expect(acknowledged).toEqual(["tokens_granted", "profile_selected"]);
  });

  it("reports a server exception after the response and never throws itself", async () => {
    const { captureServerException } = await import("@/lib/posthog-server");
    expect(() => captureServerException(new Error("boom"), { distinctId: "parent-1", action: "unlock_admin" })).not.toThrow();
    await runAfterResponse();
    expect(acknowledged).toEqual(["$exception"]);
  });

  it("skips Next's redirect signal", async () => {
    const { captureServerException } = await import("@/lib/posthog-server");
    captureServerException(Object.assign(new Error("NEXT_REDIRECT"), { digest: "NEXT_REDIRECT;replace;/admin" }), {});
    expect(afterResponse).toHaveLength(0);
  });
});
