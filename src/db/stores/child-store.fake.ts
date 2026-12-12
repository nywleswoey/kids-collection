import type { BalanceColumn, ChildStore } from "./child-store";

/** Seed shape: `{ [childId]: { pullTokens?, easterEggTickets? } }`. Absent columns
 *  read as 0; a childId absent from the seed is an absent child. */
export type ChildSeed = Record<string, Partial<Record<BalanceColumn, number>>>;

/**
 * In-memory ChildStore — the second adapter that makes the seam real. Emulates
 * the observable Postgres contract: the `>= 1` guard on `spendOne` (returning the
 * resulting `pullTokens`, or null), the `GREATEST(0, …)` clamp on `clampedGrant`,
 * and null-on-absent-child. Kept honest by the shared contract suite.
 */
export function inMemoryChildStore(seed: ChildSeed = {}): ChildStore {
  const state = new Map<string, Partial<Record<BalanceColumn, number>>>();
  for (const [childId, cols] of Object.entries(seed)) {
    state.set(childId, { ...cols });
  }

  const val = (childId: string, column: BalanceColumn): number =>
    state.get(childId)?.[column] ?? 0;

  return {
    spendOne(childId, column, count = 1) {
      const row = state.get(childId);
      if (!row) return Promise.resolve(null);
      if ((row[column] ?? 0) < count) return Promise.resolve(null); // guard failed
      row[column] = (row[column] ?? 0) - count;
      return Promise.resolve(row.pullTokens ?? 0);
    },

    incrementColumn(childId, column, by) {
      const row = state.get(childId);
      if (!row) return Promise.resolve(); // absent child → no-op, matching WHERE id = childId
      row[column] = (row[column] ?? 0) + by;
      return Promise.resolve();
    },

    clampedGrant(childId, column, delta) {
      const row = state.get(childId);
      if (!row) return Promise.resolve(null);
      const prev = row[column] ?? 0;
      const next = Math.max(0, prev + delta);
      row[column] = next;
      return Promise.resolve({ balance: next, applied: next - prev });
    },

    readColumn(childId, column) {
      return Promise.resolve(val(childId, column));
    },
  };
}
