import type { ChildStore } from "./child-store";
import type { CollectionStore } from "./collection-store";
import type { ClaimStore } from "./claim-store";

type Lease = { fence: number };

interface ClaimRow {
  childId: string;
  status: "granting" | "done";
  fence: number;
  spentBalance: number | null;
  /** How many `pullTokens` THIS claim spent (1 for a single pull, 5/10 for a
   *  mass-draw pack) — tracked directly as a plain field here, unlike the pg
   *  adapter's transient `outcome.packSize` marker (that trick exists only to
   *  avoid a new Postgres column; the fake has no such constraint). Read by
   *  cleanupFailure/sweepAbandoned to refund the right amount. */
  packSize: number;
  outcome: unknown;
  claimedAtMs: number;
  /** Set once, at claim time — unlike `claimedAtMs`, never bumped by a
   *  takeover/sweep, so it stays the right field to order the activity log by. */
  createdAtMs: number;
}

/**
 * In-memory ClaimStore — delegates the actual spend/refund/grant side effects
 * to the SAME ChildStore/CollectionStore fakes the rest of a test observes
 * (mirroring the pg adapter, which spends/grants against the same
 * `children`/`collections` tables it claims against), and keeps its own map
 * for the "pull_claims" bookkeeping: fence-guarded ownership and
 * staleness-gated takeover. `now` is injectable so tests can simulate a stale
 * claim without sleeping. See claim-store.ts for why this is exercised
 * through pull-service.ts's own tests rather than a standalone contract.
 */
export function inMemoryClaimStore(
  children: ChildStore,
  collections: CollectionStore,
  now: () => number = () => Date.now(),
): ClaimStore {
  const claims = new Map<string, ClaimRow>();

  const own = (requestId: string, lease: unknown): ClaimRow | null => {
    const row = claims.get(requestId);
    if (!row) return null;
    if (row.status !== "granting") return null;
    if (row.fence !== (lease as Lease).fence) return null;
    return row;
  };

  return {
    async claimAndSpend(requestId, childId, count = 1) {
      if (claims.has(requestId)) return { kind: "duplicate" };
      claims.set(requestId, {
        childId,
        status: "granting",
        fence: 1,
        spentBalance: null,
        packSize: count,
        outcome: null,
        claimedAtMs: now(),
        createdAtMs: now(),
      });
      const newBalance = await children.spendOne(childId, "pullTokens", count);
      if (newBalance === null) {
        claims.delete(requestId);
        return { kind: "out_of_tokens" };
      }
      claims.get(requestId)!.spentBalance = newBalance;
      return { kind: "fresh", lease: { fence: 1 } satisfies Lease, newBalance };
    },

    read(requestId) {
      const row = claims.get(requestId);
      if (!row) return Promise.resolve(null);
      return Promise.resolve({ childId: row.childId, status: row.status, outcome: row.outcome });
    },

    takeOverIfStale(requestId, staleMs) {
      const row = claims.get(requestId);
      if (!row || row.status !== "granting") return Promise.resolve(null);
      if (now() - row.claimedAtMs < staleMs) return Promise.resolve(null);
      row.fence += 1;
      row.claimedAtMs = now();
      return Promise.resolve({
        lease: { fence: row.fence } satisfies Lease,
        spentBalance: row.spentBalance!,
        packSize: row.packSize,
      });
    },

    async finishWithCardGrant(lease, requestId, childId, cardId, cardJson, newBalance) {
      const row = own(requestId, lease);
      if (!row) return null;
      const { count } = await collections.grantCard(childId, cardId);
      const outcome = { outOfTokens: false, card: cardJson, isDuplicate: count > 1, newBalance };
      row.status = "done";
      row.outcome = outcome;
      return outcome;
    },

    async finishWithPackGrant(lease, requestId, childId, cards, newBalance) {
      const row = own(requestId, lease);
      if (!row) return null;
      // Sequential, in draw order — unlike the pg adapter there is no SQL
      // "same row twice" trap to pre-aggregate around here, and granting one
      // at a time naturally gives each slot its own correct running
      // isDuplicate (post-grant count > 1), same meaning as the single-card path.
      const results: Array<{ card: unknown; isDuplicate: boolean }> = [];
      for (const { cardId, cardJson } of cards) {
        const { count } = await collections.grantCard(childId, cardId);
        results.push({ card: cardJson, isDuplicate: count > 1 });
      }
      const outcome = { outOfTokens: false, cards: results, newBalance };
      row.status = "done";
      row.outcome = outcome;
      return outcome;
    },

    async finishWithRefund(lease, requestId, childId, outcome) {
      const row = own(requestId, lease);
      if (!row) return false;
      await children.incrementColumn(childId, "pullTokens", 1);
      row.status = "done";
      row.outcome = outcome;
      return true;
    },

    async cleanupFailure(lease, requestId, childId) {
      const row = own(requestId, lease);
      if (!row) return;
      await children.incrementColumn(childId, "pullTokens", row.packSize);
      claims.delete(requestId);
    },

    async sweepAbandoned(childId, staleMs, excludeRequestId) {
      let refund = 0;
      let swept = 0;
      for (const [id, row] of claims.entries()) {
        if (id === excludeRequestId) continue;
        if (row.childId !== childId || row.status !== "granting") continue;
        if (now() - row.claimedAtMs < staleMs) continue;
        refund += row.packSize;
        row.status = "done";
        row.fence += 1;
        row.claimedAtMs = now();
        row.outcome = { refunded: true };
        swept += 1;
      }
      if (refund > 0) await children.incrementColumn(childId, "pullTokens", refund);
      return swept;
    },

    completedForChild(childId, limit) {
      return Promise.resolve(
        [...claims.entries()]
          .filter(([, row]) => row.childId === childId && row.status === "done")
          .sort((a, b) => b[1].createdAtMs - a[1].createdAtMs)
          .slice(0, limit)
          .map(([requestId, row]) => ({
            requestId,
            outcome: row.outcome,
            createdAt: new Date(row.createdAtMs),
          })),
      );
    },
  };
}
