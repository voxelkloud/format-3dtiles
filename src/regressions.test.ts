// What used to go wrong without an error: tiles that never drew, colour that
// was there and got ignored, a subtree lost to somebody else's abort.

import { describe, expect, it } from "vitest";
import { tilesetFormat } from "./format.js";
import { createTileTable, createTilesetTree } from "./hierarchy.js";
import { resolveTilesetUrls } from "./load.js";
import { decodePnts } from "./pnts.js";
import { parseTileset } from "./tileset.js";
import type { TilesetSource, TilesetJson } from "./types.js";

const UNIT = { box: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1] };
const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function chunks(magic: string, parts: readonly Uint8Array[], lengths: readonly number[]) {
  const head = new Uint8Array(8 + 4 * lengths.length);
  head.set(new TextEncoder().encode(magic));
  const dv = new DataView(head.buffer);
  dv.setUint32(4, magic === "glTF" ? 2 : 1, true);
  lengths.forEach((n, i) => dv.setUint32(8 + 4 * i, n, true));
  return new Uint8Array([head, ...parts].flatMap((p) => [...p]));
}

const text = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

/** `count` points, RGB, and a batch table that lies past any 8 KiB probe. */
function pnts(count: number): Uint8Array {
  const ft = text({
    POINTS_LENGTH: count,
    POSITION: { byteOffset: 0 },
    RGB: { byteOffset: 12 * count },
  });
  const bin = new Uint8Array(15 * count);
  const bt = text({ classification: { byteOffset: 0 } });
  return chunks("pnts", [ft, bin, bt], [0, ft.length, bin.length, bt.length, 0]);
}

/** A subtree of one level in which the root tile, and only it, has content. */
function subtree(content = 1): Uint8Array {
  const json = text({
    tileAvailability: { constant: 1 },
    contentAvailability: [{ constant: content }],
    childSubtreeAvailability: { constant: 0 },
  });
  return chunks("subt", [json], [json.length, 0, 0, 0]);
}

function serve(files: Record<string, unknown>) {
  const requested: string[] = [];
  const fetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    init?.signal?.throwIfAborted();
    const url = new URL(String(input));
    requested.push(url.pathname + url.search);
    const file = files[url.pathname];
    if (file === undefined) return new Response(null, { status: 404 });
    if (!(file instanceof Uint8Array)) return new Response(JSON.stringify(file));
    const range = /bytes=0-(\d+)/.exec(new Headers(init?.headers).get("Range") ?? "");
    return range === null
      ? new Response(file.slice())
      : new Response(file.slice(0, Number(range[1]) + 1), { status: 206 });
  };
  return { fetch: fetch as never, requested };
}

const tileset = (root: object): TilesetJson =>
  ({ asset: { version: "1.1" }, geometricError: 64, root: {
    boundingVolume: UNIT, geometricError: 16, refine: "ADD", ...root,
  } }) as TilesetJson;

const implicitRoot = {
  content: { uri: "c/{level}/{x}/{y}.pnts" },
  implicitTiling: {
    subdivisionScheme: "QUADTREE",
    subtreeLevels: 1,
    availableLevels: 1,
    subtrees: { uri: "s/{level}.{x}.{y}.subtree" },
  },
};

async function load(files: Record<string, unknown>, url = "https://h.test/t/tileset.json") {
  const { fetch, requested } = serve(files);
  const source = (await tilesetFormat.load(url, { fetch })) as TilesetSource;
  const tree = await tilesetFormat.openTree(source);
  return { source, tree, requested };
}

const hasColor = (s: TilesetSource) => s.attributes.some((a) => a.role === "color");

describe("implicit tiling", () => {
  it("draws the content of the tile that declares the rule", async () => {
    const { source, tree } = await load({
      "/t/tileset.json": tileset(implicitRoot),
      "/t/s/0.0.0.subtree": subtree(),
      "/t/c/0/0/0.pnts": pnts(10),
    });
    await tree.expandAll();
    const reader = tilesetFormat.openPoints(source);
    expect(reader.hasPayload!(tree.root)).toBe(true);
    expect(tree.root.numPoints).toBeGreaterThan(0);
    expect((await reader.read(tree.root)).numPoints).toBe(10);
    // Found through the subtree, since the document names no content itself.
    expect(hasColor(source)).toBe(true);
  });

  it("leaves it alone when its content bit is 0", async () => {
    const { source, tree } = await load({
      "/t/tileset.json": tileset(implicitRoot),
      "/t/s/0.0.0.subtree": subtree(0),
    });
    await tree.expandAll();
    expect(tilesetFormat.openPoints(source).hasPayload!(tree.root)).toBe(false);
  });

  it("reads the 1.0 extension spelling", () => {
    const { subtreeLevels, subtrees } = implicitRoot.implicitTiling;
    const { tiles, warnings } = parseTileset(
      {
        ...tileset({
          content: implicitRoot.content,
          extensions: {
            "3DTILES_implicit_tiling": { subtreeLevels, subtrees, maximumLevel: 0 },
          },
        }),
        extensionsRequired: ["3DTILES_implicit_tiling"],
      },
      { baseUrl: "https://h.test/tileset.json" },
    );
    expect(tiles[0]!.implicitTiling?.maximumLevel).toBe(0);
    expect(tiles[0]!.contentTemplate).toBe(implicitRoot.content.uri);
    expect(warnings).toEqual([]);
  });
});

describe("finding out whether a tile has colour", () => {
  it("does not need the batch table, which the probe cannot reach", async () => {
    const { source } = await load({
      "/t/tileset.json": tileset({ content: { uri: "r.pnts" } }),
      "/t/r.pnts": pnts(2000),
    });
    expect(hasColor(source)).toBe(true);
    expect(source.warnings.map((w) => w.code)).toEqual(["point-count-estimated"]);
  });

  it("looks inside an external tileset", async () => {
    const { source } = await load({
      "/t/tileset.json": tileset({ content: { uri: "deep/tileset.json" } }),
      "/t/deep/tileset.json": tileset({ content: { uri: "r.pnts" } }),
      "/t/deep/r.pnts": pnts(5),
    });
    expect(hasColor(source)).toBe(true);
  });

  it.each([
    ["VEC3", "rgb"],
    ["VEC4", "rgba"],
  ])("reads COLOR_0 %s out of a glb", async (type, name) => {
    const json = text({
      meshes: [{ primitives: [{ mode: 0, attributes: { POSITION: 0, COLOR_0: 1 } }] }],
      accessors: [{ type: "VEC3" }, { type }],
      // Pushes the JSON chunk past the first probe.
      extras: "x".repeat(9000),
    });
    const glb = chunks("glTF", [json], [0, json.length, 0x4e4f534a]);
    const { source } = await load({
      "/t/tileset.json": tileset({ content: { uri: "r.glb" } }),
      "/t/r.glb": glb,
    });
    expect(source.attributes.map((a) => a.name)).toEqual(["position", name]);
  });
});

describe("a signed URL", () => {
  it("keeps its signature on every request to the same host", async () => {
    const { tree, requested } = await load(
      {
        "/t/tileset.json": tileset(implicitRoot),
        "/t/s/0.0.0.subtree": subtree(),
        "/t/c/0/0/0.pnts": pnts(10),
      },
      "https://h.test/t/tileset.json?sig=abc",
    );
    await tree.expandAll();
    expect(requested.length).toBeGreaterThan(2);
    for (const r of requested) expect(r).toMatch(/\?sig=abc$/);
  });

  it("is not handed to another host, nor over a query of the tile's own", () => {
    const uris = ["https://other.test/a.pnts", "b.pnts?v=2"].map(
      (uri) =>
        parseTileset(tileset({ content: { uri } }), {
          baseUrl: "https://h.test/tileset.json?sig=abc",
        }).tiles[0]!.contentUri,
    );
    expect(uris).toEqual(["https://other.test/a.pnts", "https://h.test/b.pnts?v=2"]);
  });

  it("resolves a directory with a query to the manifest inside it", () => {
    expect(resolveTilesetUrls("https://h.test/t?sig=abc").manifest).toBe(
      "https://h.test/t/tileset.json?sig=abc",
    );
  });
});

describe("expanding", () => {
  const external = () => {
    const { tiles } = parseTileset(tileset({ content: { uri: "deep.json" } }), {
      baseUrl: "https://h.test/tileset.json",
    });
    let land!: (json: TilesetJson) => void;
    let refuse!: (error: unknown) => void;
    const tree = createTilesetTree(createTileTable(tiles), {
      loadDocument: (_url, signal) =>
        new Promise((resolve, reject) => {
          land = resolve;
          refuse = reject;
          signal?.addEventListener("abort", () => { reject(signal.reason); });
        }),
    });
    return { tree, land: (j: TilesetJson) => land(j), refuse: (e: unknown) => refuse(e) };
  };

  it("survives one caller giving up while another still waits", async () => {
    const { tree, land } = external();
    const ac = new AbortController();
    const gone = tree.expand(tree.root, { signal: ac.signal });
    const stays = tree.expand(tree.root);
    ac.abort();
    await expect(gone).rejects.toMatchObject({ name: "AbortError" });
    land(tileset({ content: { uri: "r.pnts" } }));
    await stays;
    expect(tree.root.children).toHaveLength(1);
  });

  it("settles everyone on dispose", async () => {
    const { tree } = external();
    const waiting = tree.expand(tree.root);
    tree.dispose();
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    await expect(tree.expand(tree.root)).rejects.toMatchObject({ name: "AbortError" });
  });

  it("says so when a document cannot be read", async () => {
    const { tree, refuse } = external();
    const waiting = tree.expand(tree.root);
    refuse(new Error("boom"));
    await expect(waiting).rejects.toMatchObject({ code: "hierarchy-error" });
    expect(tree.warnings.map((w) => w.code)).toContain("expansion-failed");
  });
});

describe("a file that lies about its size", () => {
  it.each([4e8, 1.5])("refuses POINTS_LENGTH %s before allocating", (POINTS_LENGTH) => {
    const ft = text({ POINTS_LENGTH, POSITION: { byteOffset: 0 } });
    const bytes = chunks("pnts", [ft], [0, ft.length, 0, 0, 0]);
    expect(() =>
      decodePnts(bytes, { transform: IDENTITY, origin: [0, 0, 0] }),
    ).toThrow(expect.objectContaining({ code: "invalid-format" }));
  });
});
