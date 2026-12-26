import { describe, expect, it } from "vitest";
import { guessPitch, parseTileset } from "./tileset.js";

describe("the pitch of a tile nobody has read yet", () => {
  it("is bounded by the tile, not by the error an empty root declares", () => {
    // Cesium's PropertyAttributesPointCloud, reduced: an empty root declaring
    // 512 over a 15 m scene. The renderer's near plane follows the pitch.
    const box = (c: number, h: number) => ({ box: [c, 0, 4, h, 0, 0, 0, 0, 0, 0, 0, 4] });
    const { tiles } = parseTileset(
      {
        asset: { version: "1.1" },
        geometricError: 1024,
        root: {
          boundingVolume: box(7.4, 7.4),
          geometricError: 512,
          refine: "ADD",
          children: [{ boundingVolume: box(4.8, 4.8), geometricError: 0, content: { uri: "a.gltf" } }],
        },
      },
      { baseUrl: "https://example.test/tileset.json" },
    );
    for (const t of tiles) {
      expect(t.pitch).toBeGreaterThan(0);
      expect(t.pitch).toBeLessThan(t.bounds.radius / 16);
    }
    // The score is a different number and keeps the declared error.
    expect(tiles[0]!.geometricError).toBe(512);
  });

  it("keeps a plausible error, and survives having nothing to go on", () => {
    expect(guessPitch(0.05, 100)).toBe(0.05);
    expect(guessPitch(Infinity, 0)).toBe(1);
    expect(guessPitch(0, 0)).toBe(1);
  });
});
