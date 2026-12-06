import { basename } from "node:path";
import { describe, it, expect, vi } from "vitest";

// Every pool read and write is injected below, so nothing here may reach the
// real client. A proxy that throws on any use proves it, and keeps importing
// the CLI free of a DATABASE_URL.
vi.mock("@/db", () => ({
  db: new Proxy(
    {},
    {
      get() {
        throw new Error("seed-dispatch tests must not touch the real database");
      },
    },
  ),
}));

import { runSeed, type SeedDeps } from "../scripts/seed/index";
import { providerById } from "@/seed/providers";
import { buildSidecar, reviewFileName, sidecarFileName } from "@/seed/review-files";
import { parseProvenance } from "@/seed/provenance";
import { cardKey } from "@/seed/publish-plan";
import {
  animatedReviewFileName,
  animatedStem,
  findAnimatedDropFile,
} from "@/seed/animated-brief";
import { buildPrompt } from "@/seed/prompt";
import type { BlastRadius } from "@/seed/blast-radius";
import type { PublishedCount } from "@/seed/completeness";
import type { SeedCard, SeedFile } from "@/seed/seed-schema";

/**
 * The seed CLI's dispatcher (A2) against fakes. These pin the ordering
 * invariants that only ever lived in `main()`: the prune decision and the FR9
 * refusal happen before any write, and provenance is recorded only for cards
 * this run `inserted`.
 */

const THEME = "Birds";
const PROVIDER = providerById("cloudflare-sdxl")!;

function card(name: string): SeedCard {
  return {
    name,
    rarity: "common",
    eduText: `${name} facts`,
    imagePrompt: `a ${name}`,
    sourceUrl: `https://example.org/${name}`,
  };
}

const SEED: SeedFile = {
  themes: [{ name: THEME, provider: PROVIDER.id, cards: [card("Robin"), card("Wren")] }],
};

const NONE: BlastRadius = {
  themes: 0,
  cards: 0,
  collectionRows: 0,
  perChild: [],
  themeNames: [],
  cardNames: [],
};

const PRUNE: BlastRadius = {
  themes: 1,
  cards: 30,
  collectionRows: 7,
  perChild: [{ name: "Ada", rows: 7 }],
  themeNames: ["Dropped"],
  cardNames: [],
};

/** Operations that change the pool, Blob or the working tree. */
const WRITES = new Set([
  "upsertTheme",
  "insertCardIfNew",
  "updateCardMeta",
  "deleteCardsNotIn",
  "deleteThemesNotIn",
  "uploadImage",
  "uploadAnimation",
  "fs.write",
  "fs.mkdir",
]);

interface Harness {
  deps: SeedDeps;
  calls: string[];
  written: Map<string, string | Uint8Array>;
  published: Set<string>;
  insertedAnimatedUrls: Map<string, string | null | undefined>;
  themesTouched: string[];
  themeSortOrders: Map<string, number>;
  themesKept: string[][];
}

/** A review candidate plus its sidecar, as `--review` would leave them. */
function reviewed(...names: string[]): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  for (const name of names) {
    const c = card(name);
    files.set(reviewFileName(THEME, c, PROVIDER), new Uint8Array([1, 2, 3]));
    const sidecar = buildSidecar(PROVIDER, { bytes: new Uint8Array(), format: "png" });
    files.set(
      sidecarFileName(THEME, c, PROVIDER),
      new TextEncoder().encode(JSON.stringify(sidecar)),
    );
  }
  return files;
}

function harness(
  opts: {
    published?: string[];
    files?: Map<string, Uint8Array>;
    prune?: BlastRadius;
    inserted?: (name: string) => "inserted" | "skipped";
    confirm?: () => Promise<void>;
    shape?: PublishedCount[];
    seed?: SeedFile;
    drop?: Map<string, Uint8Array>;
  } = {},
): Harness {
  const calls: string[] = [];
  const written = new Map<string, string | Uint8Array>();
  const published = new Set((opts.published ?? []).map((n) => cardKey(THEME, n)));
  const files = opts.files ?? new Map<string, Uint8Array>();
  const noop = () => {};
  const insertedAnimatedUrls = new Map<string, string | null | undefined>();
  const themesTouched: string[] = [];
  const themeSortOrders = new Map<string, number>();
  const themesKept: string[][] = [];

  const deps: SeedDeps = {
    env: { databaseUrl: "postgres://postgres@localhost:5499/fake", blobToken: "fake" },
    loadSeed: () => opts.seed ?? SEED,
    listPublishedCardKeys: () => {
      calls.push("listPublishedCardKeys");
      return Promise.resolve(new Set(published));
    },
    readPublishedImages: () => Promise.resolve([]),
    readPublishedShape: () => Promise.resolve(opts.shape ?? []),
    upsertTheme: (name, sortOrder) => {
      calls.push("upsertTheme");
      themesTouched.push(name);
      themeSortOrders.set(name, sortOrder);
      return Promise.resolve(`id-${name}`);
    },
    insertCardIfNew: (input) => {
      calls.push("insertCardIfNew");
      insertedAnimatedUrls.set(input.name, input.animatedUrl);
      return Promise.resolve(opts.inserted?.(input.name) ?? "inserted");
    },
    updateCardMeta: () => {
      calls.push("updateCardMeta");
      return Promise.resolve("updated");
    },
    deleteCardsNotIn: () => {
      calls.push("deleteCardsNotIn");
      return Promise.resolve(0);
    },
    deleteThemesNotIn: (keep) => {
      calls.push("deleteThemesNotIn");
      themesKept.push([...keep]);
      return Promise.resolve(0);
    },
    previewPrune: () => {
      calls.push("previewPrune");
      return Promise.resolve(opts.prune ?? NONE);
    },
    confirmDestructive: async () => {
      calls.push("confirmDestructive");
      await opts.confirm?.();
    },
    uploadImage: (key) => {
      calls.push("uploadImage");
      return Promise.resolve(`https://blob.example/${key}`);
    },
    uploadAnimation: (key) => {
      calls.push("uploadAnimation");
      return Promise.resolve(`https://blob.example/${key}-anim.webp`);
    },
    readApprovedAnimation: (prompt, providerId) => {
      const drop = opts.drop ?? new Map<string, Uint8Array>();
      const found = findAnimatedDropFile(prompt, providerId, [...drop.keys()]);
      return found.kind === "one" ? drop.get(found.fileName) : undefined;
    },
    fs: {
      exists: (path) => files.has(basename(path)),
      read: (path) => {
        const bytes = files.get(basename(path));
        if (!bytes) throw new Error(`ENOENT ${path}`);
        return bytes;
      },
      write: (path, data) => {
        calls.push("fs.write");
        written.set(basename(path), data);
      },
      mkdir: () => {
        calls.push("fs.mkdir");
      },
    },
    log: noop,
    warn: noop,
    error: noop,
  };
  return { deps, calls, written, published, insertedAnimatedUrls, themesTouched, themeSortOrders, themesKept };
}

function writes(calls: string[]): string[] {
  return calls.filter((c) => WRITES.has(c));
}

describe("runSeed --sync: the prune decision comes before any write", () => {
  it("aborts with nothing written when prunes are pending and --allow-prune is absent", async () => {
    const h = harness({ prune: PRUNE, files: reviewed("Robin", "Wren") });

    const code = await runSeed({ kind: "sync", allowPrune: false }, h.deps);

    expect(code).toBe(1);
    expect(h.calls).toContain("previewPrune");
    expect(h.calls).not.toContain("confirmDestructive");
    expect(writes(h.calls)).toEqual([]);
  });

  it("with --allow-prune, confirms before the first write", async () => {
    const h = harness({ prune: PRUNE, published: ["Robin", "Wren"] });

    await runSeed({ kind: "sync", allowPrune: true }, h.deps);

    const confirmAt = h.calls.indexOf("confirmDestructive");
    const firstWrite = h.calls.findIndex((c) => WRITES.has(c));
    expect(confirmAt).toBeGreaterThanOrEqual(0);
    expect(firstWrite).toBeGreaterThan(confirmAt);
    expect(h.calls).toContain("deleteThemesNotIn");
  });

  it("writes nothing when the operator declines the prune", async () => {
    const h = harness({
      prune: PRUNE,
      published: ["Robin", "Wren"],
      confirm: () => Promise.reject(new Error("declined")),
    });

    await expect(runSeed({ kind: "sync", allowPrune: true }, h.deps)).rejects.toThrow("declined");
    expect(writes(h.calls)).toEqual([]);
  });
});

describe("runSeed: the FR9 refusal comes before any write, with no bypass", () => {
  it("refuses a planned card with no reviewed image, writing nothing", async () => {
    // Robin is reviewed, Wren is not: a partial review still writes nothing.
    const h = harness({ files: reviewed("Robin") });

    const code = await runSeed({ kind: "sync", allowPrune: false }, h.deps);

    expect(code).toBe(1);
    expect(h.calls).toContain("listPublishedCardKeys");
    expect(writes(h.calls)).toEqual([]);
  });

  it("publishes once every planned card has a reviewed image", async () => {
    // FR12's completeness check runs at the end of every --sync, so the shape
    // fed back has to match what this run just inserted — both cards, both
    // common — or it reads as a shortfall rather than success.
    const h = harness({
      files: reviewed("Robin", "Wren"),
      shape: [{ theme: THEME, rarity: "common", n: 2 }],
    });

    const code = await runSeed({ kind: "sync", allowPrune: false }, h.deps);

    expect(code).toBe(0);
    expect(h.calls.filter((c) => c === "insertCardIfNew")).toHaveLength(2);
  });
});

describe("runSeed: provenance is recorded only for cards this run inserted", () => {
  it("records the inserted card and not the one insertCardIfNew skipped", async () => {
    const h = harness({
      files: reviewed("Robin", "Wren"),
      inserted: (name) => (name === "Robin" ? "inserted" : "skipped"),
    });

    await runSeed({ kind: "sync", allowPrune: false }, h.deps);

    const raw = h.written.get("provenance.json");
    expect(raw).toBeTypeOf("string");
    const file = parseProvenance(JSON.parse(raw as string));
    expect(Object.keys(file.themes[THEME] ?? {})).toEqual(["Robin"]);
  });

  it("writes no provenance file when nothing was inserted", async () => {
    const h = harness({ files: reviewed("Robin", "Wren"), inserted: () => "skipped" });

    await runSeed({ kind: "sync", allowPrune: false }, h.deps);

    expect(h.written.has("provenance.json")).toBe(false);
  });
});

describe("runSeed --sync: a legendary card publishes its reviewed animation", () => {
  const legendary: SeedCard = { ...card("Phoenix"), rarity: "legendary" };
  const seed: SeedFile = {
    themes: [{ name: THEME, provider: PROVIDER.id, cards: [card("Robin"), legendary] }],
  };
  const shape: PublishedCount[] = [
    { theme: THEME, rarity: "common", n: 1 },
    { theme: THEME, rarity: "legendary", n: 1 },
  ];

  it("uploads the legendary card's animation and passes its URL to the insert", async () => {
    const files = reviewed("Robin", "Phoenix");
    files.set(
      animatedReviewFileName(THEME, legendary.name, buildPrompt(legendary), PROVIDER.id),
      new Uint8Array([9]),
    );
    const h = harness({ seed, files, shape });

    const code = await runSeed({ kind: "sync", allowPrune: false }, h.deps);

    expect(code).toBe(0);
    expect(h.calls.filter((c) => c === "uploadAnimation")).toHaveLength(1);
    expect(h.insertedAnimatedUrls.get("Phoenix")).toMatch(/-anim\.webp$/);
    expect(h.insertedAnimatedUrls.get("Robin")).toBeUndefined();
  });

  it("ignores an animation file for a non-legendary card", async () => {
    const robin = card("Robin");
    const files = reviewed("Robin", "Phoenix");
    files.set(
      animatedReviewFileName(THEME, robin.name, buildPrompt(robin), PROVIDER.id),
      new Uint8Array([9]),
    );
    const h = harness({ seed, files, shape });

    await runSeed({ kind: "sync", allowPrune: false }, h.deps);

    expect(h.calls).not.toContain("uploadAnimation");
    expect(h.insertedAnimatedUrls.get("Robin")).toBeUndefined();
  });

  it("publishes a legendary card with no reviewed animation as a still only", async () => {
    const h = harness({ seed, files: reviewed("Robin", "Phoenix"), shape });

    const code = await runSeed({ kind: "sync", allowPrune: false }, h.deps);

    expect(code).toBe(0);
    expect(h.calls).not.toContain("uploadAnimation");
    expect(h.insertedAnimatedUrls.get("Phoenix")).toBeUndefined();
  });

  it("does not publish an animation imported for a different still provider", async () => {
    const files = reviewed("Robin", "Phoenix");
    files.set(
      animatedReviewFileName(THEME, legendary.name, buildPrompt(legendary), "supergrok-manual"),
      new Uint8Array([9]),
    );
    const h = harness({ seed, files, shape });

    const code = await runSeed({ kind: "sync", allowPrune: false }, h.deps);

    expect(code).toBe(0);
    expect(h.calls).not.toContain("uploadAnimation");
    expect(h.insertedAnimatedUrls.get("Phoenix")).toBeUndefined();
  });

  it("does not upload an animation for a card that is already published", async () => {
    const files = reviewed("Robin", "Phoenix");
    files.set(
      animatedReviewFileName(THEME, legendary.name, buildPrompt(legendary), PROVIDER.id),
      new Uint8Array([9]),
    );
    const h = harness({ seed, files, shape, published: ["Phoenix"] });

    await runSeed({ kind: "sync", allowPrune: false }, h.deps);

    expect(h.calls).not.toContain("uploadAnimation");
    expect(h.insertedAnimatedUrls.has("Phoenix")).toBe(false);
  });
});

describe("runSeed --review: a legendary card's dropped animation is imported for its pick", () => {
  const legendary: SeedCard = { ...card("Phoenix"), rarity: "legendary" };
  const seedFor = (provider: string): SeedFile => ({
    themes: [{ name: THEME, provider, cards: [card("Robin"), legendary] }],
  });
  const dropFor = (providerId: string) =>
    new Map([
      [
        `${animatedStem(THEME, legendary.name, buildPrompt(legendary), providerId)}.webp`,
        new Uint8Array([7]),
      ],
    ]);
  const reviewKey = (providerId: string) =>
    animatedReviewFileName(THEME, legendary.name, buildPrompt(legendary), providerId);
  const MANUAL = providerById("supergrok-manual")!;
  const reviewedBoth = () => {
    const files = reviewed("Robin", "Phoenix");
    for (const c of [card("Robin"), legendary]) {
      files.set(reviewFileName(THEME, c, MANUAL), new Uint8Array([1]));
    }
    return files;
  };

  it("writes the animation into the review folder under the key --sync reads", async () => {
    const h = harness({
      seed: seedFor(PROVIDER.id),
      files: reviewedBoth(),
      drop: dropFor(PROVIDER.id),
    });

    const code = await runSeed({ kind: "review", providers: [MANUAL.id] }, h.deps);

    expect(code).toBe(0);
    expect(h.written.get(reviewKey(PROVIDER.id))).toEqual(new Uint8Array([7]));
  });

  it("imports nothing once the pick changes away from the animated still's provider", async () => {
    const h = harness({
      seed: seedFor("supergrok-manual"),
      files: reviewedBoth(),
      drop: dropFor(PROVIDER.id),
    });

    const code = await runSeed({ kind: "review", providers: [MANUAL.id] }, h.deps);

    expect(code).toBe(0);
    expect([...h.written.keys()].some((k) => k.endsWith(".anim.webp"))).toBe(false);
  });
});

describe("runSeed --sync: a non-legendary Pokémon card publishes its reviewed animation", () => {
  const POKEAPI = providerById("pokeapi-official-artwork")!;
  const POKEMON_THEME = "Kanto Pokémon";
  const commonPokemon: SeedCard = { ...card("Pikachu"), rarity: "common" };
  const seed: SeedFile = {
    themes: [{ name: POKEMON_THEME, provider: POKEAPI.id, cards: [commonPokemon] }],
  };
  const shape: PublishedCount[] = [{ theme: POKEMON_THEME, rarity: "common", n: 1 }];

  function reviewedWith(provider = POKEAPI) {
    const files = new Map<string, Uint8Array>();
    files.set(reviewFileName(POKEMON_THEME, commonPokemon, provider), new Uint8Array([1, 2, 3]));
    const sidecar = buildSidecar(provider, { bytes: new Uint8Array(), format: "png" });
    files.set(
      sidecarFileName(POKEMON_THEME, commonPokemon, provider),
      new TextEncoder().encode(JSON.stringify(sidecar)),
    );
    return files;
  }

  it("uploads a non-legendary Pokémon card's animation and passes its URL to the insert", async () => {
    const files = reviewedWith();
    files.set(
      animatedReviewFileName(POKEMON_THEME, commonPokemon.name, buildPrompt(commonPokemon), POKEAPI.id),
      new Uint8Array([9]),
    );
    const h = harness({ seed, files, shape });

    const code = await runSeed({ kind: "sync", allowPrune: false }, h.deps);

    expect(code).toBe(0);
    expect(h.calls.filter((c) => c === "uploadAnimation")).toHaveLength(1);
    expect(h.insertedAnimatedUrls.get("Pikachu")).toMatch(/-anim\.webp$/);
  });

  it("still ignores a non-legendary card in an unrelated theme/provider (regression guard)", async () => {
    const files = reviewed("Robin", "Wren");
    const unrelated: SeedFile = {
      themes: [{ name: THEME, provider: PROVIDER.id, cards: [card("Robin"), card("Wren")] }],
    };
    files.set(
      animatedReviewFileName(THEME, "Robin", buildPrompt(card("Robin")), PROVIDER.id),
      new Uint8Array([9]),
    );
    const h = harness({ seed: unrelated, files, shape: [{ theme: THEME, rarity: "common", n: 2 }] });

    await runSeed({ kind: "sync", allowPrune: false }, h.deps);

    expect(h.calls).not.toContain("uploadAnimation");
    expect(h.insertedAnimatedUrls.get("Robin")).toBeUndefined();
  });
});

describe("runSeed --review: a non-legendary Pokémon card's dropped animation is imported", () => {
  const POKEAPI = providerById("pokeapi-official-artwork")!;
  const POKEMON_THEME = "Kanto Pokémon";
  const commonPokemon: SeedCard = { ...card("Pikachu"), rarity: "common" };
  const seedWith = (provider: string): SeedFile => ({
    themes: [{ name: POKEMON_THEME, provider, cards: [commonPokemon] }],
  });
  const dropFor = (providerId: string) =>
    new Map([
      [
        `${animatedStem(POKEMON_THEME, commonPokemon.name, buildPrompt(commonPokemon), providerId)}.webp`,
        new Uint8Array([7]),
      ],
    ]);
  const reviewedPokemon = () => {
    const files = new Map<string, Uint8Array>();
    files.set(reviewFileName(POKEMON_THEME, commonPokemon, POKEAPI), new Uint8Array([1]));
    return files;
  };

  it("writes a non-legendary Pokémon card's animation into the review folder", async () => {
    const h = harness({
      seed: seedWith(POKEAPI.id),
      files: reviewedPokemon(),
      drop: dropFor(POKEAPI.id),
    });

    const code = await runSeed({ kind: "review", providers: [POKEAPI.id] }, h.deps);

    expect(code).toBe(0);
    expect(
      h.written.get(
        animatedReviewFileName(POKEMON_THEME, commonPokemon.name, buildPrompt(commonPokemon), POKEAPI.id),
      ),
    ).toEqual(new Uint8Array([7]));
  });
});

describe("runSeed --sync: --themes scopes the run to named theme(s)", () => {
  const MAMMALS = "Mammals";
  // Mammals carries no `provider` on the theme or either card — an unjudged
  // bake-off, same as a theme freshly appended to cards.json before its
  // contact sheet has been picked over.
  const twoThemes: SeedFile = {
    themes: [
      { name: THEME, provider: PROVIDER.id, cards: [card("Robin"), card("Wren")] },
      { name: MAMMALS, cards: [card("Otter"), card("Badger")] },
    ],
  };

  it("ignores an unjudged out-of-scope theme and still publishes the in-scope one", async () => {
    const h = harness({
      seed: twoThemes,
      files: reviewed("Robin", "Wren"),
      shape: [{ theme: THEME, rarity: "common", n: 2 }],
    });

    const code = await runSeed({ kind: "sync", allowPrune: false, themes: [THEME] }, h.deps);

    expect(code).toBe(0);
    expect(h.themesTouched).toEqual([THEME]);
    expect(h.calls.filter((c) => c === "insertCardIfNew")).toHaveLength(2);
  });

  it("keeps every seed theme from pruning and upserts at its cards.json position", async () => {
    const h = harness({
      seed: { themes: [...twoThemes.themes].reverse() },
      files: reviewed("Robin", "Wren"),
      shape: [{ theme: THEME, rarity: "common", n: 2 }],
    });

    const code = await runSeed({ kind: "sync", allowPrune: false, themes: [THEME] }, h.deps);

    expect(code).toBe(0);
    expect(h.themeSortOrders).toEqual(new Map([[THEME, 1]]));
    expect(h.themesKept).toEqual([[MAMMALS, THEME]]);
  });

  it("still refuses an unjudged theme that IS in scope, writing nothing", async () => {
    const h = harness({ seed: twoThemes, files: reviewed("Robin", "Wren") });

    const code = await runSeed(
      { kind: "sync", allowPrune: false, themes: [MAMMALS] },
      h.deps,
    );

    expect(code).toBe(1);
    expect(writes(h.calls)).toEqual([]);
  });

  it("with no --themes, an unjudged theme anywhere in the seed still aborts the whole run", async () => {
    const h = harness({ seed: twoThemes, files: reviewed("Robin", "Wren") });

    const code = await runSeed({ kind: "sync", allowPrune: false }, h.deps);

    expect(code).toBe(1);
    expect(writes(h.calls)).toEqual([]);
  });

  it("rejects a theme name that is not in the seed file, writing nothing", async () => {
    const h = harness({ seed: twoThemes, files: reviewed("Robin", "Wren") });

    const code = await runSeed(
      { kind: "sync", allowPrune: false, themes: ["Not A Theme"] },
      h.deps,
    );

    expect(code).toBe(1);
    expect(writes(h.calls)).toEqual([]);
  });
});
