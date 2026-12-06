import { describe, it, expect, vi, afterEach } from "vitest";
import { pgChildStore } from "@/db/stores/child-store.pg";
import { pgCollectionStore } from "@/db/stores/collection-store.pg";
import { pgClaimStore } from "@/db/stores/claim-store.pg";
import { pgOfferClaimStore } from "@/db/stores/offer-claim-store.pg";
import { pgTicketGrantStore } from "@/db/stores/ticket-grant-store.pg";
import { makePullService } from "@/features/pull/pull-service";
import type { Catalog } from "@/shared/pool/catalog";
import type { RewardGranter } from "@/features/rewards/reward-granter";
import type { Card } from "@/lib/types";
import { resetAll, seedChildren, seedCards, backdateClaim, strandOfferClaim } from "./db";
import { verifyOffer } from "@/features/pull/offer";
import { env } from "@/lib/env";

/**
 * Request-level idempotency (#kcpi), run directly against the REAL pg
 * adapters — same methodology as the diagnosis report's Scenarios A/B/C
 * (`pull-service.prod` + Postgres, no mocks) — so the claim-store SQL's
 * atomicity is proven against a real database, not just the in-memory fake
 * (tests/pull-service.test.ts covers the same contract there, fast).
 */

function card(id: string, rarity: Card["rarity"] = "common"): Card {
  return { id, themeId: "t1", name: id, rarity, imageUrl: "", eduText: "", sourceUrl: "" };
}

function fakeCatalog(cards: Card[]): Catalog {
  const byId = new Map(cards.map((c) => [c.id, c]));
  return {
    listCards() {
      return Promise.resolve(cards);
    },
    getCard(id) {
      return Promise.resolve(byId.get(id) ?? null);
    },
    listThemes() {
      return Promise.resolve([]);
    },
  };
}

const noRewards: RewardGranter = {
  grantCompletionRewards() {
    return Promise.resolve([]);
  },
};

async function makeService(cards: Card[]) {
  await seedCards(cards.map((c) => c.id));
  return makePullService({
    children: pgChildStore,
    collections: pgCollectionStore,
    catalog: fakeCatalog(cards),
    rewards: noRewards,
    claims: pgClaimStore,
    offerClaims: pgOfferClaimStore,
    grants: pgTicketGrantStore,
  });
}

afterEach(() => vi.restoreAllMocks());

describe("pull() request-level idempotency, against real Postgres (#kcpi)", () => {
  it("a duplicate request id charges exactly one ticket (Scenario C, fixed)", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.99); // no egg rolls
    await resetAll();
    await seedChildren({ kid: { pullTokens: 10 } });
    const service = await makeService([card("c1")]);

    const first = await service.pull("kid", undefined, "req-dup");
    const second = await service.pull("kid", undefined, "req-dup"); // "reload" / double-tap

    expect(second).toEqual(first);
    expect(await pgChildStore.readColumn("kid", "pullTokens")).toBe(9); // ONE charge, not two
  });

  it("a duplicate of the pull that spent the last ticket replays its card, not out-of-tokens", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.99); // no egg rolls
    await resetAll();
    await seedChildren({ kid: { pullTokens: 1 } });
    const service = await makeService([card("c1")]);

    const first = await service.pull("kid", undefined, "req-last");
    const second = await service.pull("kid", undefined, "req-last");

    expect("card" in first).toBe(true);
    expect(second).toEqual(first);
    expect(await pgChildStore.readColumn("kid", "pullTokens")).toBe(0);
  });

  it("an out-of-tokens request id is not burned: it can spend once a ticket arrives", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.99); // no egg rolls
    await resetAll();
    await seedChildren({ kid: { pullTokens: 0 } });
    const service = await makeService([card("c1")]);

    expect(await service.pull("kid", undefined, "req-oot")).toEqual({ outOfTokens: true });
    expect(await pgClaimStore.read("req-oot")).toBeNull();
    await pgChildStore.incrementColumn("kid", "pullTokens", 1);

    const retry = await service.pull("kid", undefined, "req-oot");
    if (!("card" in retry)) throw new Error("expected a card outcome");
    expect(retry.newBalance).toBe(0);
  });

  it("distinct request ids are independent pulls", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.99); // no egg rolls
    await resetAll();
    await seedChildren({ kid: { pullTokens: 10 } });
    const service = await makeService([card("c1")]);

    const first = await service.pull("kid", undefined, "req-a");
    const second = await service.pull("kid", undefined, "req-b");

    if (!("card" in first) || !("card" in second)) throw new Error("expected card outcomes");
    expect(first.newBalance).toBe(9);
    expect(second.newBalance).toBe(8);
    expect(await pgChildStore.readColumn("kid", "pullTokens")).toBe(8);
  });

  it(
    "killed-after-spend then retry recovers the SAME spend — no lost ticket (Scenario A, fixed)",
    async () => {
      vi.spyOn(Math, "random").mockReturnValue(0.99); // no egg rolls
      await resetAll();
      await seedChildren({ kid: { pullTokens: 10 } });
      const service = await makeService([card("c1")]);

      // Reproduce the report's Scenario A directly: the spend commits, then
      // the request is killed before the draw/grant ever runs — simulated by
      // calling the claim store's spend step directly and stopping there,
      // never calling completeGrant.
      const claimed = await pgClaimStore.claimAndSpend("req-killed", "kid");
      if (claimed.kind !== "fresh") throw new Error("expected a fresh claim");
      expect(await pgChildStore.readColumn("kid", "pullTokens")).toBe(9); // spend committed
      expect(await pgCollectionStore.cardCount("kid", "c1")).toBe(0); // nothing delivered

      // Backdate the claim past the service's staleness window so a retry is
      // willing to treat it as abandoned (no real sleep needed).
      await backdateClaim("req-killed", 20);

      const recovered = await service.pull("kid", undefined, "req-killed");
      if (!("card" in recovered)) throw new Error("expected a card outcome");
      expect(recovered.newBalance).toBe(9); // the ORIGINAL spend, not a new one
      expect(await pgChildStore.readColumn("kid", "pullTokens")).toBe(9); // one ticket spent, total
      expect(await pgCollectionStore.cardCount("kid", "c1")).toBe(1); // granted exactly once

      // A further retry with the same id just replays the recovered outcome.
      const replay = await service.pull("kid", undefined, "req-killed");
      expect(replay).toEqual(recovered);
      expect(await pgCollectionStore.cardCount("kid", "c1")).toBe(1); // not granted twice
    },
  );

  it("a retry while the original claim is still fresh is told to wait, without spending again", async () => {
    await resetAll();
    await seedChildren({ kid: { pullTokens: 10 } });
    const service = await makeService([card("c1")]);

    const claimed = await pgClaimStore.claimAndSpend("req-fresh", "kid");
    if (claimed.kind !== "fresh") throw new Error("expected a fresh claim");
    expect(await pgChildStore.readColumn("kid", "pullTokens")).toBe(9);

    // No backdate — the claim is well within the staleness window.
    const retry = await service.pull("kid", undefined, "req-fresh");

    expect(retry).toEqual({ outOfTokens: false, stillInProgress: true, newBalance: 9 });
    expect(await pgChildStore.readColumn("kid", "pullTokens")).toBe(9); // untouched
  });

  it("an easter-egg roll refunds the token atomically with marking the claim done", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.001); // forces the epic+ egg roll
    await resetAll();
    await seedChildren({ kid: { pullTokens: 10 } });
    const service = await makeService([card("c1"), card("epic1", "epic")]);

    const first = await service.pull("kid", undefined, "req-egg");
    if (!("easterEgg" in first) || !first.easterEgg) throw new Error("expected an easter-egg outcome");
    expect(first.newBalance).toBe(10); // spent then refunded (re-spent at claim)
    expect(await pgChildStore.readColumn("kid", "pullTokens")).toBe(10);

    // Duplicate id replays the SAME offer rather than rolling (and refunding) again.
    const second = await service.pull("kid", undefined, "req-egg");
    expect(second).toEqual(first);
    expect(await pgChildStore.readColumn("kid", "pullTokens")).toBe(10);
  });

  it("a draw failure refunds and deletes the claim atomically — the same id retries clean", async () => {
    await resetAll();
    await seedChildren({ kid: { pullTokens: 10 } });
    const service = await makeService([]); // empty pool -> completeGrant throws

    await expect(service.pull("kid", undefined, "req-fail")).rejects.toThrow("empty pool");
    expect(await pgChildStore.readColumn("kid", "pullTokens")).toBe(10); // refunded, not lost

    // The id is free again (not stuck "granting") — retrying behaves like new.
    await expect(service.pull("kid", undefined, "req-fail")).rejects.toThrow("empty pool");
    expect(await pgChildStore.readColumn("kid", "pullTokens")).toBe(10); // refunded again, not double
  });

  it("a pull that finds no tickets refunds a claim abandoned past the sweep threshold, exactly once", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.99); // no egg rolls
    await resetAll();
    await seedChildren({ kid: { pullTokens: 1 } });
    const service = await makeService([card("c1")]);

    const claimed = await pgClaimStore.claimAndSpend("req-abandoned", "kid");
    if (claimed.kind !== "fresh") throw new Error("expected a fresh claim");
    await backdateClaim("req-abandoned", 11 * 60); // tab closed; nobody retries it

    const next = await service.pull("kid", undefined, "req-next");
    if (!("card" in next)) throw new Error("expected a card outcome");
    expect(next.newBalance).toBe(0); // 0 + 1 refunded - 1 spent
    expect(await pgChildStore.readColumn("kid", "pullTokens")).toBe(0);
    expect(await pgClaimStore.read("req-abandoned")).toEqual({
      childId: "kid",
      status: "done",
      outcome: { refunded: true },
    });

    expect(await service.pull("kid", undefined, "req-after")).toEqual({ outOfTokens: true });
    expect(await pgChildStore.readColumn("kid", "pullTokens")).toBe(0); // not refunded twice
  });

  it("the sweep leaves a recent granting claim untouched", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.99); // no egg rolls
    await resetAll();
    await seedChildren({ kid: { pullTokens: 1 } });
    const service = await makeService([card("c1")]);

    const claimed = await pgClaimStore.claimAndSpend("req-recent", "kid");
    if (claimed.kind !== "fresh") throw new Error("expected a fresh claim");
    await backdateClaim("req-recent", 20); // past CLAIM_STALE_MS, far from abandoned

    expect(await service.pull("kid", undefined, "req-next")).toEqual({ outOfTokens: true });

    expect(await pgClaimStore.read("req-recent")).toMatchObject({ status: "granting" });
    expect(await pgChildStore.readColumn("kid", "pullTokens")).toBe(0); // no refund
  });

  it("concurrent pulls racing the same abandoned claim refund it only once", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.99); // no egg rolls
    await resetAll();
    await seedChildren({ kid: { pullTokens: 1 } });
    const service = await makeService([card("c1")]);

    const claimed = await pgClaimStore.claimAndSpend("req-abandoned", "kid");
    if (claimed.kind !== "fresh") throw new Error("expected a fresh claim");
    await backdateClaim("req-abandoned", 11 * 60);

    const outcomes = await Promise.all([
      service.pull("kid", undefined, "req-a"),
      service.pull("kid", undefined, "req-b"),
    ]);

    expect(outcomes.filter((o) => "card" in o)).toHaveLength(1);
    expect(outcomes.filter((o) => o.outOfTokens)).toHaveLength(1);
    expect(await pgChildStore.readColumn("kid", "pullTokens")).toBe(0); // 0 + 1 refund - 1 spend
    expect(await pgCollectionStore.cardCount("kid", "c1")).toBe(1);
  });

  it("a swept claim's old holder can no longer grant or refund", async () => {
    await resetAll();
    await seedChildren({ kid: { pullTokens: 10 } });
    await seedCards(["c1"]);

    const claimed = await pgClaimStore.claimAndSpend("req-slow", "kid");
    if (claimed.kind !== "fresh") throw new Error("expected a fresh claim");
    await backdateClaim("req-slow", 11 * 60);
    expect(await pgClaimStore.sweepAbandoned("kid", 10 * 60_000, "req-other")).toBe(1);

    const late = await pgClaimStore.finishWithCardGrant(claimed.lease, "req-slow", "kid", "c1", card("c1"), 9);
    await pgClaimStore.cleanupFailure(claimed.lease, "req-slow", "kid");

    expect(late).toBeNull();
    expect(await pgCollectionStore.cardCount("kid", "c1")).toBe(0);
    expect(await pgChildStore.readColumn("kid", "pullTokens")).toBe(10); // refunded once by the sweep only
  });

  it("a same-id retry after the sweep threshold still gets its card for the original spend", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.99); // no egg rolls
    await resetAll();
    await seedChildren({ kid: { pullTokens: 10 } });
    const service = await makeService([card("c1")]);

    const claimed = await pgClaimStore.claimAndSpend("req-late", "kid");
    if (claimed.kind !== "fresh") throw new Error("expected a fresh claim");
    await backdateClaim("req-late", 11 * 60); // same tab, reopened much later

    const recovered = await service.pull("kid", undefined, "req-late");

    if (!("card" in recovered)) throw new Error("expected a card outcome");
    expect(recovered.newBalance).toBe(9); // the original spend: no refund, no second charge
    expect(await pgChildStore.readColumn("kid", "pullTokens")).toBe(9);
    expect(await pgCollectionStore.cardCount("kid", "c1")).toBe(1);
  });

  it("another tab replaying a request id swept by a different pull sees the refund, not a denial", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.99); // no egg rolls
    await resetAll();
    await seedChildren({ kid: { pullTokens: 1 } });
    const service = await makeService([card("c1")]);

    const claimed = await pgClaimStore.claimAndSpend("req-x", "kid"); // tab A, killed after spend
    if (claimed.kind !== "fresh") throw new Error("expected a fresh claim");
    await backdateClaim("req-x", 11 * 60);
    await service.pull("kid", undefined, "req-y"); // tab B: sweeps req-x, then spends

    const replay = await service.pull("kid", undefined, "req-x"); // tab A taps again

    const live = await pgChildStore.readColumn("kid", "pullTokens");
    expect(live).toBe(0); // 1 - 1 (x) + 1 (refund) - 1 (y)
    expect(replay).toEqual({ outOfTokens: false, refunded: true, newBalance: live });
  });
});

describe("mass-draw packs (#kcmassdraw), against real Postgres", () => {
  // The critical regression this feature adds (plan §2.2/§2.8): a naive
  // once-per-slot `collections` upsert hits Postgres's "ON CONFLICT affects
  // the same row twice in one statement" error the moment a pack repeats a
  // card — only a REAL Postgres statement can prove the pre-aggregation fix,
  // the in-memory fake has no such trap to catch.
  it("a pack that draws the same card more than once upserts once per distinct card, with no ON CONFLICT error", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.99); // no egg rolls
    await resetAll();
    await seedChildren({ kid: { pullTokens: 10 } });
    // A single-card pool forces every one of the 5 slots to draw "c1".
    const service = await makeService([card("c1")]);

    const result = await service.pull("kid", undefined, "req-samecard", undefined, 5);

    if (!("cards" in result)) throw new Error("expected a pack outcome");
    expect(result.cards).toHaveLength(5);
    expect(await pgCollectionStore.cardCount("kid", "c1")).toBe(5); // accumulated once, not 5 conflicting writes
    expect(result.cards.map((c) => c.isDuplicate)).toEqual([false, true, true, true, true]);
    expect(await pgChildStore.readColumn("kid", "pullTokens")).toBe(5);
  });

  it("a duplicate request id for a pack charges once and replays the same cards (atomicity generalized to N)", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.99); // no egg rolls
    await resetAll();
    await seedChildren({ kid: { pullTokens: 10 } });
    const service = await makeService([card("c1"), card("c2")]);

    const first = await service.pull("kid", undefined, "req-packdup", undefined, 5);
    const second = await service.pull("kid", undefined, "req-packdup", undefined, 5); // "reload" / double-tap

    expect(second).toEqual(first);
    expect(await pgChildStore.readColumn("kid", "pullTokens")).toBe(5); // ONE charge of 5, not two
  });

  it("a killed-after-spend pack recovers the SAME spend on retry — no lost tokens", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.99); // no egg rolls
    await resetAll();
    await seedChildren({ kid: { pullTokens: 10 } });
    const service = await makeService([card("c1")]);

    const claimed = await pgClaimStore.claimAndSpend("req-packkilled", "kid", 5);
    if (claimed.kind !== "fresh") throw new Error("expected a fresh claim");
    expect(await pgChildStore.readColumn("kid", "pullTokens")).toBe(5); // 5 spent, nothing granted yet
    expect(await pgCollectionStore.cardCount("kid", "c1")).toBe(0);

    await backdateClaim("req-packkilled", 20); // past CLAIM_STALE_MS

    const recovered = await service.pull("kid", undefined, "req-packkilled", undefined, 5);
    if (!("cards" in recovered)) throw new Error("expected a pack outcome");
    expect(recovered.cards).toHaveLength(5);
    expect(await pgChildStore.readColumn("kid", "pullTokens")).toBe(5); // the ORIGINAL spend, not a new one
    expect(await pgCollectionStore.cardCount("kid", "c1")).toBe(5);
  });

  it("a draw failure refunds the whole pack's tokens, not just one", async () => {
    await resetAll();
    await seedChildren({ kid: { pullTokens: 10 } });
    const service = await makeService([]); // empty pool -> throws

    await expect(service.pull("kid", undefined, "req-packfail", undefined, 10)).rejects.toThrow("empty pool");
    expect(await pgChildStore.readColumn("kid", "pullTokens")).toBe(10); // refunded in full

    await expect(service.pull("kid", undefined, "req-packfail", undefined, 10)).rejects.toThrow("empty pool");
    expect(await pgChildStore.readColumn("kid", "pullTokens")).toBe(10); // refunded again, not double
  });

  it("the abandoned-claim sweep refunds a stranded pack's full spend, not a flat one-per-claim", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.99); // no egg rolls
    await resetAll();
    await seedChildren({ kid: { pullTokens: 10 } });
    const service = await makeService([card("c1")]);

    const claimed = await pgClaimStore.claimAndSpend("req-packabandoned", "kid", 10);
    if (claimed.kind !== "fresh") throw new Error("expected a fresh claim");
    expect(await pgChildStore.readColumn("kid", "pullTokens")).toBe(0); // all 10 spent
    await backdateClaim("req-packabandoned", 11 * 60); // tab closed; nobody retries it

    const next = await service.pull("kid", undefined, "req-afterpack", undefined, 1);
    if (!("card" in next)) throw new Error("expected a card outcome");
    expect(next.newBalance).toBe(9); // 0 + 10 refunded - 1 spent (not 0 + 1 - 1)
    expect(await pgClaimStore.read("req-packabandoned")).toEqual({
      childId: "kid",
      status: "done",
      outcome: { refunded: true },
    });
  });
});

describe("claimEasterEgg single-use offer redemption, against real Postgres (overcharge fix)", () => {
  it("two concurrent claims of the SAME offer (double tap) spend once and grant one copy", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.001); // forces the epic+ egg roll
    await resetAll();
    await seedChildren({ kid: { pullTokens: 10 } });
    const service = await makeService([card("c1"), card("epic1", "epic")]);

    const offer = await service.pull("kid", undefined, "req-egg");
    if (!("easterEgg" in offer) || !offer.easterEgg) throw new Error("expected an easter-egg outcome");

    const [first, second] = await Promise.all([
      service.claimEasterEgg("kid", offer.offer, offer.choices[0].id),
      service.claimEasterEgg("kid", offer.offer, offer.choices[0].id),
    ]);

    expect(second).toEqual(first); // the double tap REPLAYS, it never re-spends/re-grants
    // Rolling the egg already re-spent the refunded token at claim time; a
    // second concurrent claim call must not charge ANOTHER one on top of it.
    expect(await pgChildStore.readColumn("kid", "pullTokens")).toBe(9);
    expect(await pgCollectionStore.cardCount("kid", offer.choices[0].id)).toBe(1);
  });

  it("a sequential retry (reload after a slow claim) replays the first claim's card, not a second copy", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.001); // forces the epic+ egg roll
    await resetAll();
    await seedChildren({ kid: { pullTokens: 10 } });
    const service = await makeService([card("c1"), card("epic1", "epic")]);

    const offer = await service.pull("kid", undefined, "req-egg2");
    if (!("easterEgg" in offer) || !offer.easterEgg) throw new Error("expected an easter-egg outcome");
    const chosenId = offer.choices[0].id;

    const first = await service.claimEasterEgg("kid", offer.offer, chosenId);
    const retry = await service.claimEasterEgg("kid", offer.offer, chosenId); // same offer, tapped again

    expect(retry).toEqual(first);
    expect(await pgChildStore.readColumn("kid", "pullTokens")).toBe(9); // ONE charge, not two
    expect(await pgCollectionStore.cardCount("kid", chosenId)).toBe(1); // ONE copy, not two
  });

  it("an easter-egg-ticket offer's double claim spends the ticket once, not the ticket twice", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0); // rollWeightedRarity → common (always in pool)
    await resetAll();
    await seedChildren({ kid: { pullTokens: 5, easterEggTickets: 1 } });
    const service = await makeService([card("c1"), card("c2")]);

    const offer = await service.pullEasterEgg("kid");
    if (!("easterEgg" in offer) || !offer.easterEgg) throw new Error("expected an easter-egg outcome");
    const chosenId = offer.choices[0].id;

    const [first, second] = await Promise.all([
      service.claimEasterEgg("kid", offer.offer, chosenId),
      service.claimEasterEgg("kid", offer.offer, chosenId),
    ]);

    expect(second).toEqual(first);
    expect(await pgChildStore.readColumn("kid", "easterEggTickets")).toBe(0); // spent once
    expect(await pgCollectionStore.cardCount("kid", chosenId)).toBe(1); // granted once
  });

  it("a retry of a claim that spent the LAST ticket replays it, not out-of-tickets", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0); // rollWeightedRarity → common (always in pool)
    await resetAll();
    await seedChildren({ kid: { pullTokens: 5, easterEggTickets: 1 } });
    const service = await makeService([card("c1"), card("c2")]);

    const offer = await service.pullEasterEgg("kid");
    if (!("easterEgg" in offer) || !offer.easterEgg) throw new Error("expected an easter-egg outcome");
    const chosenId = offer.choices[0].id;

    const first = await service.claimEasterEgg("kid", offer.offer, chosenId);
    const retry = await service.claimEasterEgg("kid", offer.offer, chosenId);

    expect(first).toMatchObject({ outOfTokens: false });
    expect(retry).toEqual(first);
    expect(await pgChildStore.readColumn("kid", "easterEggTickets")).toBe(0);
    expect(await pgCollectionStore.cardCount("kid", chosenId)).toBe(1);
  });

  it("a claim stranded between its spend and its grant is refunded by a later retry, not left charged forever", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0); // rollWeightedRarity → common (always in pool)
    await resetAll();
    await seedChildren({ kid: { pullTokens: 5, easterEggTickets: 1 } });
    const service = await makeService([card("c1"), card("c2")]);

    const offer = await service.pullEasterEgg("kid");
    if (!("easterEgg" in offer) || !offer.easterEgg) throw new Error("expected an easter-egg outcome");
    const chosenId = offer.choices[0].id;
    const payload = await verifyOffer(offer.offer, env.authSecret, Date.now());
    if (!payload) throw new Error("expected a valid offer");

    // Phase one committed (ticket spent, claim "granting"), then the caller
    // died before phase two, long enough ago to be stale.
    await strandOfferClaim(payload.jti, "kid", chosenId, "easter_egg_tickets", 60);
    expect(await pgChildStore.readColumn("kid", "easterEggTickets")).toBe(0);

    const retry = await service.claimEasterEgg("kid", offer.offer, chosenId);
    expect(retry).toEqual({ outOfTokens: false, refunded: true, newBalance: 5 });
    expect(await pgChildStore.readColumn("kid", "easterEggTickets")).toBe(1); // given back
    expect(await pgCollectionStore.cardCount("kid", chosenId)).toBe(0); // nothing granted

    const again = await service.claimEasterEgg("kid", offer.offer, chosenId);
    expect(again).toEqual(retry); // the refund replays; it never refunds twice
    expect(await pgChildStore.readColumn("kid", "easterEggTickets")).toBe(1);
  });
});
