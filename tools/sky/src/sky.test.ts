import { describe, expect, it } from 'vitest';
import { analyzeFixSky, bakeFixSkyBlob, byteSourceFromUint8Array, skyCloud } from '@splat-tools/io';
import { parsePlySplat } from '../../play/src/splat/loaders';
import { buildFixSkyDemoPly } from './demoScene';
import { markSplats, withoutSplats } from './dropped';

describe('the sky of a splat', () => {
  it('analyzes demo scene with 0 pruned when OFF and exact 2 isolated floaters when ON (protecting ridge)', async () => {
    const demoBytes = buildFixSkyDemoPly();
    const source = byteSourceFromUint8Array(demoBytes);

    const noPrune = await analyzeFixSky(source, {
      pruneSkyFloaters: false,
      shellSplatCount: 256
    });
    expect(noPrune.analysis.prunedCandidateCount).toBe(0);
    expect(noPrune.analysis.usedFallbackHorizonColor).toBe(false);

    const withPrune = await analyzeFixSky(source, {
      pruneSkyFloaters: true,
      shellSplatCount: 256
    });
    expect(withPrune.analysis.prunedCandidateCount).toBe(2);
  });

  it('keeps the sky apart from the place, at its full size', async () => {
    const { blob, summary } = await bakeFixSkyBlob(new Blob([buildFixSkyDemoPly() as BlobPart]), {
      shellSplatCount: 512,
      radiusMultiplier: 8,
      pruneSkyFloaters: false
    });
    const { shellSigma, shellRadius } = summary.analysis;
    expect(shellSigma).toBeGreaterThan(20);

    const place = parsePlySplat(await blob.arrayBuffer(), 'fix-sky.ply');
    expect(place.count).toBe(summary.retainedParentVertexCount);
    expect(place.bounds.radius).toBeLessThan(shellRadius / 2);
    expect(place.sky?.count).toBe(512);
    expect(place.sky?.scales[0]).toBeCloseTo(shellSigma, 2);
    expect(place.sky?.scales[2]).toBeCloseTo(shellSigma * 0.02, 2);
  });

  it('shows the sky it will bake', async () => {
    const bytes = buildFixSkyDemoPly();
    const { analysis, config } = await analyzeFixSky(byteSourceFromUint8Array(bytes), { shellSplatCount: 256 });
    const shown = skyCloud(analysis, config);
    const { blob } = await bakeFixSkyBlob(new Blob([bytes as BlobPart]), config);
    const { sky } = parsePlySplat(await blob.arrayBuffer(), 'fix-sky.ply');
    for (const key of ['positions', 'scales', 'rotations', 'colors', 'opacities'] as const)
      sky![key].forEach((v, i) => i % 7 || expect(v).toBeCloseTo(shown[key][i], 3));
  });

  it('marks the floaters, and leaves them out', () => {
    const place = parsePlySplat(buildFixSkyDemoPly().slice().buffer as ArrayBuffer, 'demo.ply');
    const dropped = new Uint8Array(place.count);
    dropped[1] = 1;
    expect([...markSplats(place, dropped).colors.slice(3, 6)].map((v) => +v.toFixed(2))).toEqual([1, 0.12, 0.2]);
    const rest = withoutSplats(place, dropped);
    expect(rest.count).toBe(place.count - 1);
    expect([...rest.positions.slice(0, 6)]).toEqual([...place.positions.slice(0, 3), ...place.positions.slice(6, 9)]);
    expect(rest.rotations.length).toBe(rest.count * 4);
  });
});
