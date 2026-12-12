import type { CollectionStore } from "./collection-store";
import type { ProfileStore } from "./profile-store";

/** Seed shape: `{ [childId]: { [cardId]: count } }`. */
export type CollectionSeed = Record<string, Record<string, number>>;

/**
 * In-memory CollectionStore — the second adapter that makes the seam real.
 * Emulates the *observable* Postgres contract: the `count >= minHeld` guard on
 * removes, the `count >= 1` invariant (reducing below 1 throws, as the DB CHECK
 * would), and the guarded partial-apply of `swapCards`. Kept honest against the
 * pg adapter by the shared contract suite.
 *
 * #97: `swapCards` optionally accepts a ProfileStore to enforce the active-child
 * guard atomically, mirroring the pg adapter's EXISTS clause. When omitted, the
 * fake permits trades involving any child (backward-compatible for contract tests).
 */
export function inMemoryCollectionStore(
  seed: CollectionSeed = {},
  profiles?: ProfileStore,
): CollectionStore {
  const state = new Map<string, Map<string, number>>();
  for (const [childId, cards] of Object.entries(seed)) {
    state.set(childId, new Map(Object.entries(cards)));
  }

  const held = (childId: string, cardId: string): number =>
    state.get(childId)?.get(cardId) ?? 0;

  const setCount = (childId: string, cardId: string, n: number): void => {
    if (n < 1) {
      throw new Error("collections count CHECK violation (count >= 1)");
    }
    let row = state.get(childId);
    if (!row) {
      row = new Map();
      state.set(childId, row);
    }
    row.set(cardId, n);
  };

  return {
    grantCard(childId, cardId) {
      const n = held(childId, cardId) + 1;
      setCount(childId, cardId, n);
      return Promise.resolve({ count: n });
    },

    removeCard(childId, cardId, count = 1, minHeld = count + 1) {
      const h = held(childId, cardId);
      if (h < minHeld) return Promise.resolve(null); // guard fails → no rows changed
      const n = h - count;
      if (n === 0) {
        state.get(childId)?.delete(cardId); // 0 copies = row absence (DB CHECK)
        return Promise.resolve({ count: 0 });
      }
      setCount(childId, cardId, n);
      return Promise.resolve({ count: n });
    },

    async swapCards({ aChildId, aCardId, bChildId, bCardId }) {
      // All-or-nothing: both gives must keep count >= 1 (held >= 2), else nothing
      // applies — mirroring the CHECK-rollback of the pg batch.
      if (held(aChildId, aCardId) < 2 || held(bChildId, bCardId) < 2) return false;
      // #97: Both children must be active (when a ProfileStore is wired). Mirrors
      // the pg adapter's EXISTS(archived_at IS NULL) guard, which closes the TOCTOU
      // gap where archive commits between the service's check and the swap.
      if (profiles) {
        const [aRow, bRow] = await Promise.all([
          profiles.find(aChildId),
          profiles.find(bChildId),
        ]);
        // `find` returns null for an archived child, so an archived participant
        // fails the guard → rollback (returns false, no state change).
        if (!aRow || !bRow) return false;
      }
      setCount(aChildId, aCardId, held(aChildId, aCardId) - 1);
      setCount(aChildId, bCardId, held(aChildId, bCardId) + 1);
      setCount(bChildId, bCardId, held(bChildId, bCardId) - 1);
      setCount(bChildId, aCardId, held(bChildId, aCardId) + 1);
      return true;
    },

    ownedCounts(childId, cardIds) {
      const counts: Record<string, number> = {};
      for (const id of cardIds) counts[id] = held(childId, id);
      return Promise.resolve(counts);
    },

    cardCount(childId, cardId) {
      return Promise.resolve(held(childId, cardId));
    },

    ownedCardIds(childId) {
      const row = state.get(childId);
      return Promise.resolve(new Set(row ? row.keys() : []));
    },

    entriesForChildren(childIds) {
      const out = new Map<string, Array<{ cardId: string; count: number }>>();
      for (const childId of childIds) {
        const row = state.get(childId);
        // Absent (not empty) for a child holding nothing — mirrors the pg
        // adapter, where such a child simply has no rows to group.
        if (row && row.size > 0) {
          out.set(
            childId,
            [...row.entries()].map(([cardId, count]) => ({ cardId, count })),
          );
        }
      }
      return Promise.resolve(out);
    },

    entries(childId) {
      const row = state.get(childId);
      if (!row) return Promise.resolve([]);
      return Promise.resolve([...row.entries()].map(([cardId, count]) => ({ cardId, count })));
    },

    tradableDuplicates(childId) {
      const row = state.get(childId);
      if (!row) return Promise.resolve([]);
      const out: Array<{ cardId: string; count: number }> = [];
      for (const [cardId, count] of row) {
        if (count >= 2) out.push({ cardId, count });
      }
      return Promise.resolve(out);
    },
  };
}
