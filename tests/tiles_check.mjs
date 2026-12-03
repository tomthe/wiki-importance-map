// TileManager against a pack that can be made to fail, with no browser.
//
//   node tests/tiles_check.mjs
//
// Two properties that nothing on screen shows until they are broken:
//
//  * visibleItems() hands back the *same array* until the answer changes.
//    main.js and deck.gl both use that identity as "nothing new", so a fresh
//    array per call silently puts every dot's buffers back on the per-frame
//    path - and a stale one leaves a tile that has arrived undrawn.
//  * a tile whose request failed is asked for again. A failure is remembered
//    so a dead host is not hammered on every pan, but it is not an answer.

import { TileManager } from "../src/tiles.js";

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "ok   " : "FAIL ") + name + (ok ? "" : `: ${detail}`));
  if (!ok) failures++;
};

/** One WMT2 tile at 0/0/0 holding a single item, laid out as decode.js reads it. */
function oneItemTile(title) {
  const name = new TextEncoder().encode(title);
  const bytes = new Uint8Array(48 + 4 + 3 * 8 + 12 + 14 + 2 + 4 + 4 + name.length);
  const view = new DataView(bytes.buffer);
  bytes.set([0x57, 0x4d, 0x54, 0x32]); // "WMT2"
  view.setUint16(4, 2, true);          // version
  view.setUint32(16, 1, true);         // count
  view.setUint32(20, name.length, true); // titleBytes; every other count is 0
  let o = 48;
  view.setUint32(o, 42, true); o += 4;                  // qid
  view.setUint32(o + 4, name.length, true); o += 8;     // titleOff [0, len]
  o += 8;                                               // wikiOff  [0, 0]
  o += 8;                                               // descrOff [0, 0]
  view.setFloat32(o, 12.5, true); o += 4;               // lon
  view.setFloat32(o, 54.25, true); o += 4;              // lat
  view.setUint32(o, 0xffffffff, true); o += 4;          // population: none
  o += 6;                                               // score, pr, qr
  view.setUint16(o, 0xffff, true); o += 2;              // country: none
  view.setUint16(o, 0xffff, true); o += 2;              // admin: none
  view.setInt16(o, -32768, true); o += 2;               // elevation: none
  view.setInt16(o, -32768, true); o += 2;               // year: none
  o += 2;                                               // pad to 4
  o += 4;                                               // cat, sub, flags, sitelinks
  o += 4;                                               // adminOff [0]
  bytes.set(name, o);
  return bytes;
}

/** A pack of one tile followed by its zoom index, read like src/pack.js. */
class FakePack {
  constructor() {
    const tile = oneItemTile("Rostock");
    const index = new Uint8Array(12);
    const view = new DataView(index.buffer);
    view.setUint32(0, 1, true);            // one tile
    view.setUint32(4, 0, true);            // key: x 0, y 0
    view.setUint32(8, tile.length, true);  // its length
    this.data = new Uint8Array(tile.length + index.length);
    this.data.set(tile);
    this.data.set(index, tile.length);
    this.tileLength = tile.length;
    this.indexAt = [tile.length, index.length];
    this.failTiles = false;
    this.tileReads = 0;
    this.requests = 0;
    this.bytes = 0;
  }

  partAt() {
    return 0;
  }

  async read(offset, length) {
    this.requests++;
    if (offset < this.tileLength) {
      this.tileReads++;
      if (this.failTiles) throw new Error("simulated network failure");
    }
    return this.data.slice(offset, offset + length).buffer;
  }
}

const WORLD = [-180, -85, 180, 85];
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
const quiet = async (work) => {
  // The manager logs a warning for the failures this test causes on purpose.
  const warn = console.warn;
  console.warn = () => {};
  try {
    return await work();
  } finally {
    console.warn = warn;
  }
};

function managerFor(pack) {
  let updates = 0;
  const tiles = new TileManager({
    pack,
    manifest: {
      maxZoom: 0,
      countries: [],
      zooms: { 0: { index: pack.indexAt, base: 0 } },
    },
    onUpdate: () => updates++,
  });
  return { tiles, updates: () => updates };
}

// ------------------------------------------------------------ identity
{
  const pack = new FakePack();
  const { tiles, updates } = managerFor(pack);
  const before = tiles.visibleItems();
  tiles.update(WORLD, 0);
  await settle();

  const first = tiles.visibleItems();
  check("the tile arrives and is decoded", first.length === 1 && first[0]?.title === "Rostock",
    JSON.stringify(first));
  check("its arrival is announced", updates() > 0);
  check("an arrival changes the array", first !== before);
  check("asking again returns the same array", tiles.visibleItems() === first);

  tiles.update(WORLD, 0);
  await settle();
  check("an update that changes nothing keeps the array", tiles.visibleItems() === first);
  check("...and fetches nothing", pack.tileReads === 1, `${pack.tileReads} tile reads`);
}

// ------------------------------------------------------------ failures
await quiet(async () => {
  const pack = new FakePack();
  pack.failTiles = true;
  const { tiles } = managerFor(pack);
  tiles.update(WORLD, 0);
  await settle();
  check("a failed request draws nothing", tiles.visibleItems().length === 0);
  check("...and was attempted once", pack.tileReads === 1, `${pack.tileReads} tile reads`);

  tiles.update(WORLD, 0);
  await settle();
  check("it is not retried on the very next update", pack.tileReads === 1,
    `${pack.tileReads} tile reads`);

  // The connection comes back.
  pack.failTiles = false;
  const empty = tiles.visibleItems();
  tiles.retryFailed();
  await settle();
  const items = tiles.visibleItems();
  check("it is retried when asked to", pack.tileReads === 2, `${pack.tileReads} tile reads`);
  check("...and the tile is then drawn", items.length === 1 && items[0]?.title === "Rostock",
    JSON.stringify(items));
  check("...through a new array", items !== empty);

  tiles.retryFailed();
  await settle();
  check("a tile that arrived is not fetched again", pack.tileReads === 2,
    `${pack.tileReads} tile reads`);
});

if (failures) {
  console.log(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\ntile loading behaves");
