#!/usr/bin/env node
// Packs two versions of one splat into one file of half the size, which draws while it arrives.
//
//   node scripts/pack-splat.mjs <with-water.splat> <without-water.splat> <out.ply>
//
// The file is a compressed PLY (16 bytes per splat), which SuperSplat and splat-transform read too.
// - The splats come in steps, those you see the most of first. Each step doubles what is there.
// - Splats that both versions have are in it once. Every step has a line in the header that says how many of
//   its splats are in both, only in the first and only in the second file: `comment step both 26000 wet 800 dry 592`.
// `tools/play/src/splat/packed.ts` reads it.

import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const ROW = 32;
const CHUNK = 256;
/** Rows in the first step. */
const FIRST = 27_392;
const KINDS = ['both', 'wet', 'dry'];
/** The page draws nothing thinner than this. */
const THINNEST = 1e-4;

/** Rows of a .splat file by what is in them. The first ones of each file are seen the most. */
function merge(wet, dry) {
  const rows = new Map();
  for (const [file, kind] of [[wet, 'wet'], [dry, 'dry']]) {
    if (!file.length || file.length % ROW) throw new Error('Not a .splat file');
    for (let at = 0; at < file.length; at += ROW) {
      const row = file.subarray(at, at + ROW);
      const key = Buffer.from(row).toString('latin1');
      const old = rows.get(key);
      if (old && old.kind !== kind) old.kind = 'both';
      else if (!old) rows.set(key, { row, kind });
    }
  }
  return [...rows.values()].map(({ row, kind }) => {
    const view = new DataView(row.buffer, row.byteOffset, ROW);
    const float = (k) => view.getFloat32(k * 4, true);
    const size = [3, 4, 5].map((k) => Math.max(THINNEST, float(k)));
    const [, middle, big] = [...size].sort((a, b) => a - b);
    // How much of the picture it covers, but not all the credit to a few huge ones.
    const seen = (row[27] / 255) * Math.min(big, 0.4) * Math.min(middle, 0.4);
    return { kind, seen, at: [0, 1, 2].map(float), size: size.map(Math.log), color: row.subarray(24, 28), turn: row.subarray(28, 32) };
  });
}

/** Neighbors in space end up near each other, so that 256 in a row share a small box. */
function alongCurve(splats, low, high) {
  const spread = (v) => {
    let x = v & 1023;
    x = (x | (x << 16)) & 0x030000ff;
    x = (x | (x << 8)) & 0x0300f00f;
    x = (x | (x << 4)) & 0x030c30c3;
    return (x | (x << 2)) & 0x09249249;
  };
  const place = ({ at }) =>
    at.reduce((sum, v, k) => sum + spread(Math.min(1023, Math.max(0, Math.floor(((v - low[k]) / (high[k] - low[k])) * 1024)))) * 2 ** k, 0);
  return splats.map((s) => [place(s), s]).sort((a, b) => a[0] - b[0]).map(([, s]) => s);
}

const share = (v, low, high, bits) => Math.round((high > low ? (v - low) / (high - low) : 0) * (2 ** bits - 1));
const pack3 = (v, low, high) => ((share(v[0], low[0], high[0], 11) << 21) | (share(v[1], low[1], high[1], 10) << 11) | share(v[2], low[2], high[2], 11)) >>> 0;

/** The largest of the four numbers is left out, since the others tell it. */
function packTurn(bytes) {
  let q = [...bytes].map((b) => (b - 128) / 128);
  const long = Math.hypot(...q);
  q = long > 1e-8 ? q.map((v) => v / long) : [1, 0, 0, 0];
  const top = q.reduce((best, v, k) => (Math.abs(v) > Math.abs(q[best]) ? k : best), 0);
  const sign = q[top] < 0 ? -1 : 1;
  const [a, b, c] = q.filter((_, k) => k !== top).map((v) => Math.round(Math.min(1, Math.max(0, (v * sign) / Math.SQRT2 + 0.5)) * 1023));
  return ((top << 30) | (a << 20) | (b << 10) | c) >>> 0;
}

export function pack(wet, dry) {
  const splats = merge(wet, dry).sort((a, b) => b.seen - a.seen);
  const ends = (pick) => {
    const sorted = splats.map(pick).sort((a, b) => a - b);
    return [sorted[Math.floor(sorted.length * 0.001)], sorted[Math.floor(sorted.length * 0.999)]];
  };
  const box = [0, 1, 2].map((k) => ends((s) => s.at[k]));
  let rows = [];
  const steps = [];
  for (let from = 0, to = FIRST; from < splats.length; from = to, to *= 2) {
    // A small rest is not worth a step.
    if (splats.length - to < to / 4) to = splats.length;
    const step = splats.slice(from, to);
    const kinds = KINDS.map((kind) => step.filter((s) => s.kind === kind));
    rows = rows.concat(...kinds.map((some) => alongCurve(some, box.map((b) => b[0]), box.map((b) => b[1]))));
    steps.push(`comment step ${KINDS.map((kind, k) => `${kind} ${kinds[k].length}`).join(' ')}`);
  }
  const chunks = Math.ceil(rows.length / CHUNK);
  const xyz = (name) => ['x', 'y', 'z'].map((axis) => `property float ${name}_${axis}`);
  const header = [
    'ply',
    'format binary_little_endian 1.0',
    ...steps,
    `element chunk ${chunks}`,
    ...['min', 'max', 'min_scale', 'max_scale'].flatMap(xyz),
    `element vertex ${rows.length}`,
    ...['position', 'rotation', 'scale', 'color'].map((name) => `property uint packed_${name}`),
    'end_header\n'
  ].join('\n');
  const out = Buffer.alloc(header.length + chunks * 48 + rows.length * 16);
  out.write(header, 'latin1');
  const [boxes, table] = [header.length, header.length + chunks * 48];
  for (let c = 0; c < chunks; c++) {
    const some = rows.slice(c * CHUNK, (c + 1) * CHUNK);
    const edge = (key, pick) => [0, 1, 2].map((k) => Math.fround(pick(...some.map((s) => s[key][k]))));
    const [low, high, small, large] = [edge('at', Math.min), edge('at', Math.max), edge('size', Math.min), edge('size', Math.max)];
    [...low, ...high, ...small, ...large].forEach((v, k) => out.writeFloatLE(v, boxes + c * 48 + k * 4));
    some.forEach((s, i) => {
      const at = table + (c * CHUNK + i) * 16;
      out.writeUInt32LE(pack3(s.at, low, high), at);
      out.writeUInt32LE(packTurn(s.turn), at + 4);
      out.writeUInt32LE(pack3(s.size, small, large), at + 8);
      // Red is the highest byte.
      out.writeUInt32LE(Buffer.from(s.color).readUInt32BE(), at + 12);
    });
  }
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [wet, dry, to] = process.argv.slice(2);
  if (!to) {
    console.error('usage: node scripts/pack-splat.mjs <with-water.splat> <without-water.splat> <out.ply>');
    process.exit(2);
  }
  const out = pack(await readFile(wet), await readFile(dry));
  await writeFile(to, out);
  console.log(out.subarray(0, out.indexOf('element chunk')).toString('latin1') + `${(out.length / 1e6).toFixed(2)} MB`);
}
