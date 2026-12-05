// Falsifiers for the spatial-lens label layout (founder 2026-12-04 23:41: "UI looks terrible in mobile",
// four phone screenshots of labels piled on labels, captions and the Home cards).
import test from "node:test";
import assert from "node:assert/strict";
import { AEI_PAGE, countOverlaps, placeLabels } from "../src/aei-page.mjs";

function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}
const VIEWPORTS = [[375, 667], [390, 844], [430, 932], [768, 1024], [1440, 900]];

function scene(rand, w, h, n) {
  const frame = { minX: 10, maxX: w - 10, minY: 150, maxY: h - 150 };
  const cands = [], discs = [];
  for (let i = 0; i < n; i++) {
    const r = 6 + rand() * 10, ax = frame.minX + rand() * (frame.maxX - frame.minX), ay = frame.minY + rand() * (frame.maxY - frame.minY);
    cands.push({ key: "n" + i, ax, ay, r, w: 60 + rand() * 170, h: 20, prio: i === 0 ? 100 : Math.floor(rand() * 40) });
    discs.push({ x: ax - r, y: ay - r, w: 2 * r, h: 2 * r });
  }
  return { frame, cands, discs };
}

test("no two labels ever overlap, none touches a node, none leaves the frame (phone to desktop, 500 scenes)", () => {
  const rand = rng(20261205);
  for (let k = 0; k < 100; k++) for (const [w, h] of VIEWPORTS) {
    const { frame, cands, discs } = scene(rand, w, h, 4 + Math.floor(rand() * 40));
    const { placed, dropped } = placeLabels(cands, { ...frame, reserved: discs });
    assert.equal(placed.length + dropped.length, cands.length);
    assert.equal(countOverlaps(placed), 0, `overlap at ${w}x${h}`);
    for (const b of placed) {
      assert.ok(b.x >= frame.minX && b.x + b.w <= frame.maxX && b.y >= frame.minY && b.y + b.h <= frame.maxY, `off frame at ${w}x${h}`);
      assert.equal(countOverlaps([b, ...discs]) - countOverlaps(discs), 0, `label over a node at ${w}x${h}`);
    }
  }
});

test("the highest-priority label is placed first and a crowded phone drops labels instead of piling them", () => {
  const rand = rng(7);
  const { frame, cands, discs } = scene(rand, 390, 844, 60);
  const { placed, dropped } = placeLabels(cands, { ...frame, reserved: discs });
  const alone = placeLabels([cands[0]], { ...frame, reserved: discs }).placed.length;
  assert.equal(placed.some((b) => b.c.key === "n0") ? 1 : 0, alone, "the apex is placed whenever it fits at all");
  assert.ok(dropped.length > 0, "60 wide labels cannot all fit a phone");
  assert.equal(countOverlaps(placed), 0);
});

test("a fixed caption is drawn where asked or not at all", () => {
  const frame = { minX: 0, maxX: 400, minY: 0, maxY: 400 };
  const cap = { key: "ring0", fixed: true, ax: 100, ay: 100, w: 80, h: 14, prio: -1 };
  assert.deepEqual(placeLabels([cap], frame).placed.map((b) => [b.x, b.y]), [[100, 100]]);
  assert.equal(placeLabels([cap], { ...frame, reserved: [{ x: 120, y: 105, w: 10, h: 10 }] }).placed.length, 0);
});

test("the page uses the layout engine, keeps Home free of the universe, and names what each count counts", () => {
  for (const marker of ["function placeLabels(", "function countOverlaps(", "window.__AEI_LAYOUT__", "if (S.lens === 'home') {", "viewFrame(w, h)", "capName(c.id)", "' seen'", "'Operational '"]) {
    assert.ok(AEI_PAGE.includes(marker), `missing ${marker}`);
  }
  assert.doesNotMatch(AEI_PAGE, /resolveLabelOverlaps/);
  assert.doesNotMatch(AEI_PAGE, /Yielding Core \(/, "the two capability counts must say what they count");
  assert.match(AEI_PAGE, /\.home-card\{background:var\(--s2\);/, "Home cards are opaque");
});
