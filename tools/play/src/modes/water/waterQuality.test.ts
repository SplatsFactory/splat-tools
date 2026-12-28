import { describe, expect, it } from 'vitest';
import { resolvePackedCap } from '../../splat/packed';
import {
  FULL_WATER_BUDGET,
  WATER_QUALITY_LEVELS,
  WaterQualityGovernor,
  levelFor,
  pickStepCount,
  selectWaterBudget
} from './waterQuality';

describe('selectWaterBudget', () => {
  it('keeps strong desktop devices at full quality level 0', () => {
    const budget = selectWaterBudget({
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/145.0.0.0 Safari/537.36',
      coarsePointer: false,
      maxTouchPoints: 0,
      screenShortSide: 900,
      deviceMemoryGB: 8,
      // Default WebGPU limit on desktop GPUs is exactly 256 MiB.
      maxBufferSize: 256 * 1024 * 1024
    });
    expect(budget).toEqual(FULL_WATER_BUDGET);
  });

  it('starts phones at level 1 with share-based splat cap and smaller grid/caustics', () => {
    const budget = selectWaterBudget({
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
      coarsePointer: true,
      maxTouchPoints: 5,
      screenShortSide: 390
    });
    expect(budget.initialLevel).toBe(1);
    // Dam (656k) -> 399k, Spring (650k) -> 438k, 1.5M scene -> 876k, 3M scene -> capped at 900k.
    expect(resolvePackedCap(budget.maxPackedSplats, 656_064)).toBe(450_000);
    expect(resolvePackedCap(budget.maxPackedSplats, 650_000)).toBe(450_000);
    expect(resolvePackedCap(budget.maxPackedSplats, 1_497_362)).toBe(900_000);
    expect(resolvePackedCap(budget.maxPackedSplats, 3_000_000)).toBe(900_000);
    expect(budget.maxLakeCells).toBeLessThan(FULL_WATER_BUDGET.maxLakeCells);
    expect(budget.maxSpringCells).toBeLessThan(FULL_WATER_BUDGET.maxSpringCells);
    expect(budget.causticTexels).toBeLessThan(FULL_WATER_BUDGET.causticTexels);
  });

  it('starts fallback/software GPUs and <=2 GB devices at level 2', () => {
    expect(selectWaterBudget({ isFallbackAdapter: true }).initialLevel).toBe(2);
    expect(selectWaterBudget({ deviceMemoryGB: 2 }).initialLevel).toBe(2);
  });
});

describe('WATER_QUALITY_LEVELS', () => {
  it('makes desktop first step down trim sharpness gently while keeping every splat', () => {
    const [q0, q1, q2] = WATER_QUALITY_LEVELS;
    expect(q0.splatShare).toBe(1);
    expect(q1.splatShare).toBe(1);
    expect(q1.maxPixels).toBe(Infinity);
    expect(q1.pixelScale).toBeGreaterThanOrEqual(0.75);
    expect(q1.pixelScale).toBeLessThan(q0.pixelScale);
    expect(q2.splatShare).toBeLessThan(1);
  });
});

describe('pickStepCount', () => {
  const damSteps = [19_886, 43_355, 92_493, 193_668, 399_019, 656_064];
  const springSteps = [27_392, 54_784, 109_568, 219_136, 438_272, 650_000];

  it('keeps all loaded splats at full share or initial tier', () => {
    expect(pickStepCount(damSteps, 656_064, 1, false)).toBe(656_064);
    expect(pickStepCount(springSteps, 650_000, 1, false)).toBe(650_000);
    expect(pickStepCount(damSteps.slice(0, 5), 399_019, 0.7, true)).toBe(399_019);
  });

  it('snaps trimmed counts to complete PackedSplat step boundaries', () => {
    expect(pickStepCount(damSteps, 656_064, 0.7, false)).toBe(399_019);
    expect(pickStepCount(springSteps, 650_000, 0.7, false)).toBe(438_272);
    expect(pickStepCount(damSteps, 656_064, 0.45, false)).toBe(193_668);
    expect(pickStepCount(damSteps, 656_064, 0.28, false)).toBe(92_493);
    expect(pickStepCount(damSteps, 656_064, 0.01, false)).toBe(19_886);
  });
});

describe('WaterQualityGovernor', () => {
  const runFor = (gov: WaterQualityGovernor, startMs: number, durationMs: number, frameMs: number) => {
    const changes: number[] = [];
    let t = startMs;
    const end = startMs + durationMs;
    while (t < end) {
      t += frameMs;
      const next = gov.sample(frameMs, t);
      if (next) changes.push(next.level);
    }
    return { t, changes };
  };

  it('never steps down on a fast desktop device', () => {
    const gov = new WaterQualityGovernor({ initialLevel: 0 });
    gov.warmup(0, 1000);
    const { changes } = runFor(gov, 0, 20_000, 16.6);
    expect(changes).toEqual([]);
    expect(gov.currentLevel).toBe(0);
  });

  it('steps down smoothly when a device gets hot or slow halfway through', () => {
    const gov = new WaterQualityGovernor({ initialLevel: 1 });
    gov.warmup(0, 1000);
    // Smooth for the first 6 seconds
    let { t, changes } = runFor(gov, 0, 6_000, 20);
    expect(changes).toEqual([]);
    expect(gov.currentLevel).toBe(1);

    // Thermal throttling hits halfway: 52 ms/frame (~19 fps)
    ({ t, changes } = runFor(gov, t, 3_000, 52));
    expect(changes).toEqual([2]);
    expect(gov.currentLevel).toBe(2);

    // Still hot at 50 ms -> steps down again after cooldown
    ({ t, changes } = runFor(gov, t, 5_000, 50));
    expect(changes).toEqual([3]);
    expect(gov.currentLevel).toBe(3);

    // Now smooth at 28 ms -> holds steady at level 3
    ({ t, changes } = runFor(gov, t, 10_000, 28));
    expect(changes).toEqual([]);
    expect(gov.currentLevel).toBe(3);
  });

  it('steps down promptly even when a slow device runs below 12 fps (100 ms/frame)', () => {
    const gov = new WaterQualityGovernor({ initialLevel: 0 });
    gov.warmup(0, 500);
    const { changes } = runFor(gov, 0, 3_500, 100);
    expect(changes).toEqual([1]);
    expect(gov.currentLevel).toBe(1);
  });

  it('recovers back to level 0 after repeated separate busy moments', () => {
    const gov = new WaterQualityGovernor({ initialLevel: 0 });
    gov.warmup(0, 500);
    let t = 0;

    // Three separate busy moments with smooth periods between them: never permanently locks out level 0.
    for (let burst = 0; burst < 3; burst++) {
      // Smooth at level 0 for 35 s (clears any rapid-bounce backoff)
      let res = runFor(gov, t, 35_000, 14);
      t = res.t;
      expect(gov.currentLevel).toBe(0);

      // 3-second GPU contention from another app -> steps down to 1
      res = runFor(gov, t, 3_000, 55);
      t = res.t;
      expect(res.changes).toEqual([1]);
      expect(gov.currentLevel).toBe(1);

      // Contention ends -> recovers back to 0 within ~14 s (cooldown + window + 8 s hold)
      res = runFor(gov, t, 15_000, 14);
      t = res.t;
      expect(res.changes).toEqual([0]);
      expect(gov.currentLevel).toBe(0);
    }
  });

  it('backs off exponentially on a boundary device instead of oscillating, yet still recovers later', () => {
    const gov = new WaterQualityGovernor({ initialLevel: 0 });
    gov.warmup(0, 500);
    // Simulate a device that runs at 50 ms at level 0, but 14 ms at level 1.
    const transitions: number[] = [];
    let t = 0;
    for (let i = 0; i < 6000 && t < 120_000; i++) {
      const frameMs = gov.currentLevel === 0 ? 50 : 14;
      t += frameMs;
      const next = gov.sample(frameMs, t);
      if (next) transitions.push(next.level);
    }
    // Steps down quickly, tries once after 8 s, backs off to 32 s, then backs off to 128 s (no thrashing).
    expect(transitions).toEqual([1, 0, 1, 0, 1]);
    expect(gov.currentLevel).toBe(1);
    expect(gov.recoveryHoldMs(0)).toBe(128_000);
    // If the load finally clears, level 0 is still reachable after the backoff wait.
    const res = runFor(gov, t, 140_000, 14);
    expect(res.changes).toEqual([0]);
    expect(gov.currentLevel).toBe(0);
  });

  it('ignores single GC stalls and tab-switch gaps', () => {
    const gov = new WaterQualityGovernor({ initialLevel: 0 });
    gov.warmup(0, 500);
    let t = 500;
    const changes: number[] = [];
    for (let i = 0; i < 300; i++) {
      // Occasional 900 ms tab-switch gap and rare 80 ms GC spike
      const gap = i === 100 ? 900 : i % 40 === 0 ? 80 : 18;
      t += gap;
      const next = gov.sample(gap, t);
      if (next) changes.push(next.level);
    }
    expect(changes).toEqual([]);
    expect(gov.currentLevel).toBe(0);
  });

  it('never exceeds the highest quality level or drops below initialLevel', () => {
    const gov = new WaterQualityGovernor({ initialLevel: 1 });
    gov.warmup(0, 100);
    // Sustained 10 ms cannot upgrade a phone above its initialLevel 1
    let { t, changes } = runFor(gov, 0, 20_000, 10);
    expect(changes).toEqual([]);
    expect(gov.currentLevel).toBe(1);

    // Sustained 80 ms caps cleanly at the bottom rung
    ({ t, changes } = runFor(gov, t, 30_000, 80));
    expect(gov.currentLevel).toBe(WATER_QUALITY_LEVELS.length - 1);
  });
});

describe('levelFor', () => {
  it('follows the governor on Auto, stays sharp on Full, and is never heavier than Auto on Light', () => {
    expect([0, 2, 4].map((level) => levelFor('auto', level))).toEqual([0, 2, 4]);
    expect([0, 2, 4].map((level) => levelFor('full', level))).toEqual([0, 0, 0]);
    expect([0, 2, 4].map((level) => levelFor('light', level))).toEqual([3, 3, 4]);
  });
});
