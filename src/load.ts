// Identify and open a tileset.
//
// One `tileset.json` gives the structure, and then there is a SECOND request
// that is not avoidable: the document says nothing about what a point carries.
// Not the attributes, not the colour, not even whether there is any — all of
// that lives in the first tile's feature table. EPT hit the same wall from the
// other side (its schema disagreed with the records Entwine wrote, so the
// driver reads the root node's header and believes it), and the answer is the
// same: pay for one small read rather than declare something that might be a
// lie.

import { VoxelkloudError } from "@voxelkloud/core";
import type {
  BoundingBox,
  LoadSourceOptions,
  PointAttribute,
  PointCloudNode,
  PointCloudTransport,
} from "@voxelkloud/core";
import { gltfColorComponents, glbJsonEnd, readGltf } from "./gltf.js";
import { createTileTable, createTilesetTree } from "./hierarchy.js";
import type { LoadSubtreeBytes, TilesetTreeOptions } from "./hierarchy.js";
import { isPnts, readPntsFeatureTable } from "./pnts.js";
import { parseTileset } from "./tileset.js";
import type { Tile, TilesetWarning } from "./tileset.js";
import type { TilesetJson, TilesetSource } from "./types.js";
import { resolveUri } from "./uri.js";

/** Enough of a `.pnts` to hold its header and feature table JSON. */
const PROBE_BYTES = 8192;

/** How many documents to open looking for the first tile with points. */
const MAX_PROBE_HOPS = 8;

/** Both accepted inputs: the directory, or `tileset.json` itself. */
export function resolveTilesetUrls(input: string): {
  base: string;
  manifest: string;
} {
  const url = new URL(input);
  if (url.pathname.endsWith(".json")) {
    return { base: new URL(".", url).href, manifest: url.href };
  }
  // On the PATH, never on the string: a signed URL has a query after it.
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return { base: url.href, manifest: resolveUri(url.href, "tileset.json") };
}

/** The two ways a tree fetches what is below a tile. */
export function tileLoaders(
  transport: PointCloudTransport,
): Pick<TilesetTreeOptions, "loadDocument"> & { loadSubtree: LoadSubtreeBytes } {
  const get = async (url: string, signal?: AbortSignal): Promise<Response> => {
    const res = await transport.fetch(url, {
      ...transport.requestInit,
      ...(signal !== undefined ? { signal } : {}),
    });
    if (!res.ok) {
      throw new VoxelkloudError(
        "http-error",
        `GET ${url} failed: HTTP ${res.status} ${res.statusText}.`,
        { url, status: res.status },
      );
    }
    return res;
  };
  return {
    loadDocument: async (url, signal) =>
      (await (await get(url, signal)).json()) as TilesetJson,
    loadSubtree: async (url, signal) =>
      new Uint8Array(await (await get(url, signal)).arrayBuffer()),
  };
}

async function fetchJson(
  transport: PointCloudTransport,
  url: string,
  signal: AbortSignal | undefined,
): Promise<TilesetJson> {
  let res: Response;
  try {
    res = await transport.fetch(url, {
      ...transport.requestInit,
      ...(signal !== undefined ? { signal } : {}),
    });
  } catch (cause) {
    if (
      cause instanceof Error &&
      (cause.name === "AbortError" || cause.name === "TimeoutError")
    ) {
      throw cause;
    }
    throw new VoxelkloudError("network-error", `Network error fetching ${url}.`, {
      url,
      cause,
    });
  }
  if (!res.ok) {
    throw new VoxelkloudError(
      "http-error",
      `GET ${url} failed: HTTP ${res.status} ${res.statusText}.`,
      { url, status: res.status },
    );
  }
  const text = await res.text();
  try {
    return JSON.parse(text) as TilesetJson;
  } catch (cause) {
    throw new VoxelkloudError(
      "invalid-metadata",
      `${url} is not JSON, so it is not a tileset.`,
      { url, cause },
    );
  }
}

function attribute(
  name: string,
  role: PointAttribute["role"],
  type: PointAttribute["type"],
  numElements: number,
  elementSize: number,
  byteOffset: number,
  min: number[],
  max: number[],
): PointAttribute {
  return {
    name,
    role,
    description: "",
    type,
    numElements,
    elementSize,
    byteSize: numElements * elementSize,
    byteOffset,
    min,
    max,
    scale: new Array<number>(numElements).fill(1),
    offset: new Array<number>(numElements).fill(0),
    // A tileset publishes neither: there is no manifest field for a histogram
    // and nothing here is normalised — a `.pnts` position is already float in
    // source units and its colour is already 8-bit.
    histogram: undefined,
    normalization: undefined,
  };
}

/** The first tile whose content is points, however far down it is declared. */
async function firstContentTile(
  transport: PointCloudTransport,
  tiles: readonly Tile[],
  signal: AbortSignal | undefined,
): Promise<Tile | undefined> {
  const find = (list: readonly Tile[]): Tile | undefined =>
    list.find(
      (t) =>
        t.contentUri !== undefined &&
        (t.contentKind === "pnts" || t.contentKind === "gltf"),
    );
  const direct = find(tiles);
  if (direct !== undefined) return direct;

  // The document declares none itself: its tiles are in another document, or
  // are generated by an implicit rule. Follow the first reference down, on a
  // throwaway tree, until one turns up. A few small requests, which the real
  // tree then repeats out of the browser's cache.
  const table = createTileTable(tiles);
  const tree = createTilesetTree(table, tileLoaders(transport));
  try {
    for (let hop = 0; hop < MAX_PROBE_HOPS; hop++) {
      let next: PointCloudNode | undefined;
      for (let i = 0; i < tree.nodeCount && next === undefined; i++) {
        const node = tree.node(i);
        if (node !== undefined && node.childMask === undefined) next = node;
      }
      if (next === undefined) return undefined;
      await tree.expand(next, signal !== undefined ? { signal } : {});
      const found = find(table.tiles);
      if (found !== undefined) return found;
    }
    return undefined;
  } finally {
    tree.dispose();
  }
}

/** The first `length` bytes of a file, or more where the host ignores Range. */
async function fetchPrefix(
  transport: PointCloudTransport,
  url: string,
  length: number | undefined,
  signal: AbortSignal | undefined,
): Promise<Uint8Array> {
  const headers = new Headers(transport.requestInit?.headers);
  if (length !== undefined) headers.set("Range", `bytes=0-${length - 1}`);
  const res = await transport.fetch(url, {
    ...transport.requestInit,
    headers,
    ...(signal !== undefined ? { signal } : {}),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

/** How many colour components a tile's points carry: 0, 3 or 4. */
async function probeColor(
  transport: PointCloudTransport,
  url: string,
  signal: AbortSignal | undefined,
): Promise<0 | 3 | 4> {
  let bytes = await fetchPrefix(transport, url, PROBE_BYTES, signal);
  if (isPnts(bytes)) {
    const ft = readPntsFeatureTable(bytes, url);
    if (ft.RGBA !== undefined || ft.CONSTANT_RGBA !== undefined) return 4;
    return ft.RGB !== undefined || ft.RGB565 !== undefined ? 3 : 0;
  }
  // A `.glb` puts its JSON first and says how long it is; a plain `.gltf` is
  // all JSON, so a cut prefix of one is good for nothing.
  const end = glbJsonEnd(bytes);
  if (end !== undefined ? end > bytes.byteLength : bytes.byteLength === PROBE_BYTES) {
    bytes = await fetchPrefix(transport, url, end, signal);
  }
  return gltfColorComponents(readGltf(bytes, url).json);
}

/**
 * What one point carries, learned from the first tile that has any.
 *
 * A tile spells colour five ways and may carry none at all, and NOTHING in the
 * tileset document says which. Declaring colour that is not there gives the
 * renderer an attribute it will bind and never fill; declaring none when it is
 * there renders a colour cloud as an elevation ramp. So the first content tile
 * is read — a ranged 8 KiB where the host allows it, the whole tile where it
 * does not, which for static hosting is a normal answer rather than a
 * misconfiguration.
 */
async function probeAttributes(
  transport: PointCloudTransport,
  tiles: readonly Tile[],
  bounds: BoundingBox,
  warnings: TilesetWarning[],
  signal: AbortSignal | undefined,
): Promise<PointAttribute[]> {
  const position = attribute(
    "position",
    "position",
    "float",
    3,
    4,
    0,
    [bounds.min[0], bounds.min[1], bounds.min[2]],
    [bounds.max[0], bounds.max[1], bounds.max[2]],
  );

  try {
    const first = await firstContentTile(transport, tiles, signal);
    if (first === undefined) return [position];
    const n = await probeColor(transport, first.contentUri!, signal);
    if (n === 0) return [position];
    return [
      position,
      attribute(
        n === 4 ? "rgba" : "rgb",
        "color",
        "uint8",
        n,
        1,
        12,
        new Array<number>(n).fill(0),
        new Array<number>(n).fill(255),
      ),
    ];
  } catch (cause) {
    signal?.throwIfAborted();
    // NOT fatal. A tileset whose first tile cannot be probed still has a
    // structure worth showing, and the elevation ramp is what a cloud with no
    // declared colour gets anyway.
    warnings.push({
      code: "content-unsupported",
      message:
        `Could not read a first tile to find out what a point carries ` +
        `(${String(cause)}). Assuming position only, so the cloud will draw ` +
        `with an elevation ramp even if the tiles have colour.`,
      path: "tileset.json",
    });
    return [position];
  }
}

/**
 * Load a tileset and build its source.
 *
 * @throws {VoxelkloudError} `"invalid-metadata"` when the document is not a
 *   tileset, `"hierarchy-error"` when it has no root tile.
 */
export async function loadTilesetSource(
  input: string | URL,
  options: LoadSourceOptions = {},
): Promise<TilesetSource> {
  const { base, manifest } = resolveTilesetUrls(String(input));
  const transport: PointCloudTransport = {
    fetch: options.fetch ?? ((url, init) => globalThis.fetch(url, init)),
    requestInit: options.requestInit,
  };

  const json =
    options.probe?.url === manifest && options.probe.json !== undefined
      ? (options.probe.json as TilesetJson)
      : await fetchJson(transport, manifest, options.signal);

  const parsed = parseTileset(json, { baseUrl: manifest });
  const root = parsed.tiles[0];
  if (root === undefined) {
    throw new VoxelkloudError(
      "hierarchy-error",
      `${manifest} has no root tile, so there is nothing to draw.`,
      { url: manifest },
    );
  }

  const warnings: TilesetWarning[] = [...parsed.warnings];
  const bounds: BoundingBox = {
    min: [root.bounds.minX, root.bounds.minY, root.bounds.minZ],
    max: [root.bounds.maxX, root.bounds.maxY, root.bounds.maxZ],
  };

  const attributes = await probeAttributes(
    transport,
    parsed.tiles,
    bounds,
    warnings,
    options.signal,
  );

  // NOT knowable without reading every tile, and saying so beats a number that
  // looks authoritative. The estimate is the nominal per content tile, which is
  // what the scheduler is charging against until the decodes correct it.
  const contentTiles = parsed.tiles.filter(
    (t) => t.contentKind === "pnts" || t.contentKind === "gltf",
  ).length;
  warnings.push({
    code: "point-count-estimated",
    message:
      `A tileset declares no point counts, so \`pointCount\` is an estimate ` +
      `over ${contentTiles} content tiles and will not match the file. Every ` +
      `tile's count is corrected the moment its content is decoded.`,
    path: "tileset.json",
  });

  return {
    attributes,
    attributesByName: new Map(attributes.map((a) => [a.name, a])),
    bounds,
    // A tileset's root bounding volume IS its declared extent — there is no
    // second, looser indexing cube of the kind an octree carries, so these are
    // the same box rather than one being a lie about the other.
    tightBoundingBox: bounds,
    pointCount: contentTiles * 65_536,
    ...(parsed.georeferenced
      ? { crs: { epsg: 4978, source: "declared" as const } }
      : {}),
    warnings,
    transport,
    url: manifest,
    baseUrl: base,
    version: parsed.version,
    georeferenced: parsed.georeferenced,
    tiles: createTileTable(parsed.tiles),
  } as TilesetSource;
}
