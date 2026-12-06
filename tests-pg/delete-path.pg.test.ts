import { describe, it, expect, beforeEach } from "vitest";
import { neon } from "@neondatabase/serverless";
import { pgProfileStore } from "@/db/stores/profile-store.pg";
import {
  countCollections,
  deleteCardsNotIn,
  deleteThemesNotIn,
  PruneEmptyKeepListError,
} from "@/seed/writer";
import { resetAll, seedChildren, seedCollections } from "./db";

/**
 * OQ-CS-3, the half a fake cannot state. Every row that disappears from
 * `collections` in production disappears through a CASCADE — `collections`
 * references both `children` and `cards` with ON DELETE CASCADE — and an
 * in-memory store has no cascades to get wrong. The service-layer scoping
 * property lives in tests/delete-path.pbt.test.ts and runs at depth; this file
 * is about the deletes that no service ever asks for.
 *
 * Two paths reach them, and they are NOT equally guarded:
 *
 *   `resetPool()`  — refuses outright while any collection row exists (Inc23
 *                    FR1), and is pinned in pool-writer.pg.test.ts.
 *   the PRUNERS    — `deleteThemesNotIn` / `deleteCardsNotIn`, the `seed --sync`
 *                    delta path. Their CLI-layer protection (`--allow-prune`
 *                    plus a typed confirmation) is a different layer and a
 *                    different failure mode from a structural guard, so #96
 *                    added one at the writer: an empty keep-list is refused
 *                    outright (`PruneEmptyKeepListError`), the same way
 *                    `resetPool` refuses rather than running unrestricted.
 *                    Nothing here makes a legitimate prune impossible — a
 *                    non-empty keep-list that drops a card or a whole theme
 *                    behaves exactly as before — but the one input that used
 *                    to mean "no filter" now means "refuse", not "delete
 *                    everything in scope".
 */
const sql = neon(process.env.DATABASE_URL!);

/** Two themes so the pruners' scoping has something to be wrong about. */
async function seedTwoThemes(): Promise<void> {
  await resetAll();
  await sql`INSERT INTO themes (id, name) VALUES ('t1', 'Animals'), ('t2', 'Vehicles')`;
  await sql`INSERT INTO cards (id, theme_id, name, rarity, image_url, edu_text) VALUES
    ('a1', 't1', 'Ant',   'common'::rarity, '', ''),
    ('a2', 't1', 'Bear',  'common'::rarity, '', ''),
    ('v1', 't2', 'Car',   'common'::rarity, '', ''),
    ('v2', 't2', 'Digger','common'::rarity, '', '')`;
  await seedChildren({ kid1: {}, kid2: {} });
  await seedCollections({ kid1: { a1: 2, a2: 1, v1: 3 }, kid2: { a1: 1, v2: 4 } });
}

type CountRow = { n: number };

const rowsFor = async (cardId: string): Promise<number> => {
  const [{ n }] = (await sql`SELECT count(*)::int AS n FROM collections WHERE card_id = ${cardId}`) as CountRow[];
  return n;
};

const rowsOwnedBy = async (childId: string): Promise<number> => {
  const [{ n }] = (await sql`SELECT count(*)::int AS n FROM collections WHERE child_id = ${childId}`) as CountRow[];
  return n;
};

/**
 * BR14, now reached by raw SQL rather than through the store. Since #97 there is
 * NO hard delete in the port — `remove()` is gone and archiving replaced it — so
 * the only way to fire this cascade is the SQL prompt.
 *
 * It is still worth pinning, for two reasons. It is the shape of a deliberate
 * purge, which is a thing a human may still do; and it is the reasoning
 * `docs/RESTORE.md` and `docs/DATA-PRESERVATION-0009.md` rest on when they say
 * what soft-delete bought. A test that stopped running here would leave both
 * documents asserting an unverified cascade.
 */
const hardDeleteChild = (childId: string) =>
  sql`DELETE FROM children WHERE id = ${childId}`;

describe("BR14: deleting a child row takes their collection rows and nobody else's", () => {
  beforeEach(seedTwoThemes);

  it("cascades to exactly the deleted child's rows", async () => {
    expect(await countCollections()).toBe(5);

    await hardDeleteChild("kid1");

    // kid1's three rows are gone; kid2's two are untouched.
    expect(await rowsOwnedBy("kid1")).toBe(0);
    expect(await rowsOwnedBy("kid2")).toBe(2);
    expect(await countCollections()).toBe(2);

    // And the cascade stops at collections — it must not take the pool with it.
    const [{ n: cards }] = await sql`SELECT count(*)::int AS n FROM cards`;
    expect(cards).toBe(4);
  });

  it("leaves a shared card's other owner alone", async () => {
    // Both children hold a1. Deleting one must not remove the card, nor the
    // other child's copy of it — the case a per-child delete gets wrong when it
    // reaches for the card instead of the row.
    await hardDeleteChild("kid1");
    expect(await rowsFor("a1")).toBe(1);
    expect(await sql`SELECT count(*)::int AS n FROM cards WHERE id = 'a1'`.then((r) => (r as CountRow[])[0].n)).toBe(1);
  });
});

describe("#97: archiving is the path the app actually takes, and it deletes nothing", () => {
  beforeEach(seedTwoThemes);

  // Which reads see an archived child is a PORT contract and lives in
  // tests/contracts/profile-store-contract.ts, where it runs against both
  // adapters. Everything below is the half a fake cannot state: the rows on the
  // OTHER side of the four cascades, which only a real database has.

  it("leaves every collection row in place — the rows a delete destroyed", async () => {
    expect(await countCollections()).toBe(5);

    await pgProfileStore.archive("kid1");

    expect(await rowsOwnedBy("kid1")).toBe(3);
    expect(await countCollections()).toBe(5);
    const [{ n: childRows }] = await sql`SELECT count(*)::int AS n FROM children`;
    expect(childRows).toBe(2);
  });

  it("restore gives the child their collection back untouched", async () => {
    await pgProfileStore.archive("kid1");
    await pgProfileStore.restore("kid1");

    expect(await rowsOwnedBy("kid1")).toBe(3);
    expect(await countCollections()).toBe(5);
  });

  it("survives the reward and quiz rows that a delete would have cascaded away", async () => {
    // The other three tables that hang off `children` with ON DELETE CASCADE.
    await sql`INSERT INTO collection_rewards (child_id, theme_id, rarity, card_id)
      VALUES ('kid1', 't1', 'common'::rarity, 'a1')`;
    await sql`INSERT INTO quiz_completions (child_id, topic, correct, total, passed, awarded)
      VALUES ('kid1', 'maths', 5, 5, true, true)`;
    await sql`INSERT INTO quiz_seen_questions (child_id, topic, question_id)
      VALUES ('kid1', 'grammar', 'vt-1')`;

    await pgProfileStore.archive("kid1");

    const rewards = await sql`SELECT count(*)::int AS n FROM collection_rewards WHERE child_id = 'kid1'`;
    const quizzes = await sql`SELECT count(*)::int AS n FROM quiz_completions WHERE child_id = 'kid1'`;
    const seen = await sql`SELECT count(*)::int AS n FROM quiz_seen_questions WHERE child_id = 'kid1'`;
    expect(rewards[0].n).toBe(1);
    expect(quizzes[0].n).toBe(1);
    expect(seen[0].n).toBe(1);
  });
});

describe("the seed --sync pruners: scope, and the blast radius when scope is empty", () => {
  beforeEach(seedTwoThemes);

  it("deleteCardsNotIn keeps the collection rows of cards it keeps", async () => {
    // Drop 'Bear' from theme t1, keep 'Ant'. kid1 loses their a2 row and nothing
    // else; the OTHER theme's cards are outside the scope entirely.
    const deleted = await deleteCardsNotIn("t1", ["Ant"]);
    expect(deleted).toBe(1);

    expect(await rowsFor("a2")).toBe(0); // pruned card's rows cascade away
    expect(await rowsFor("a1")).toBe(2); // kept card, BOTH owners intact
    expect(await rowsFor("v1")).toBe(1); // other theme untouched
    expect(await rowsFor("v2")).toBe(1);
    expect(await countCollections()).toBe(4);
  });

  it("deleteCardsNotIn is scoped to its theme — a name shared with another theme survives", async () => {
    // 'Car' exists only in t2. Pruning t1 down to nothing — a non-empty
    // keep-list that matches none of t1's cards — must not reach it.
    await deleteCardsNotIn("t1", ["Nonexistent"]);
    expect(await rowsFor("v1")).toBe(1);
    expect(await rowsFor("v2")).toBe(1);
    expect(await rowsOwnedBy("kid1")).toBe(1); // only v1 left
  });

  it("deleteThemesNotIn removes one theme's cards and their rows, not the other's", async () => {
    const deleted = await deleteThemesNotIn(["Animals"]);
    expect(deleted).toBe(1);

    expect(await rowsFor("a1")).toBe(2);
    expect(await rowsFor("v1")).toBe(0);
    expect(await rowsFor("v2")).toBe(0);
  });

  it("deleteThemesNotIn refuses an empty keep-list — #96's guard, not the hazard", async () => {
    // This used to be the sharpest edge in the file: `pruneNotIn` treated an
    // empty keep-list as "no filter", so the delete ran unrestricted and took
    // every theme, every card, and every collection row with it. #96 makes an
    // empty keep-list a distinct, always-refused case instead — "prune
    // nothing" rather than "prune everything" — so this now asserts the
    // refusal, and that nothing was touched, in place of the old hazard.
    expect(await countCollections()).toBe(5);

    await expect(deleteThemesNotIn([])).rejects.toThrow(PruneEmptyKeepListError);

    expect(await countCollections()).toBe(5);
    const [{ n: cards }] = await sql`SELECT count(*)::int AS n FROM cards`;
    expect(cards).toBe(4);
    const [{ n: themeRows }] = await sql`SELECT count(*)::int AS n FROM themes`;
    expect(themeRows).toBe(2);
  });

  it("deleteCardsNotIn refuses an empty keep-list too — same guard, the per-theme pruner", async () => {
    expect(await countCollections()).toBe(5);

    await expect(deleteCardsNotIn("t1", [])).rejects.toThrow(PruneEmptyKeepListError);

    expect(await countCollections()).toBe(5);
    const [{ n: cards }] = await sql`SELECT count(*)::int AS n FROM cards`;
    expect(cards).toBe(4);
  });
});
