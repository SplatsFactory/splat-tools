import { describe, expect, it } from 'vitest';
import {
  FULL_WATER_BUDGET,
  WATER_QUALITY_LEVELS,
  WaterQualityGovernor,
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

  it('starts phones at level 1 with capped splats, grid and caustics', () => {
    const budget = selectWaterBudget({
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
      coarsePointer: true,
      maxTouchPoints: 5,
      screenShortSide: 390
    });
    expect(budget.initialLevel).toBe(1);
    expect(budget.maxPackedSplats).toBeLessThan(450_000);
    expect(budget.maxLakeCells).toBeLessThan(FULL_WATER_BUDGET.maxLakeCells);
    expect(budget.maxSpringCells).toBeLessThan(FULL_WATER_BUDGET.maxSpringCells);
    expect(budget.causticTexels).toBeLessThan(FULL_WATER_BUDGET.causticTexels);
  });

  it('starts fallback/software GPUs and <=2 GB devices at level 2', () => {
    expect(selectWaterBudget({ isFallbackAdapter: true }).initialLevel).toBe(2);
    expect(selectWaterBudget({ deviceMemoryGB: 2 }).initialLevel).toBe(2);
  });
});

describe('pickStepCount', () => {
  const damSteps = [19_886, 43_355, 92_493, 193_668, 399_019, 656_064];

  it('keeps all loaded splats at full share or initial tier', () => {
    expect(pickStepCount(damSteps, 656_064, 1, false)).toBe(656_064);
    expect(pickStepCount(damSteps.slice(0, 5), 399_019, 0.65, true)).toBe(399_019);
  });

  it('snaps trimmed counts to complete PackedSplat step boundaries', () => {
    expect(pickStepCount(damSteps, 656_064, 0.65, false)).toBe(399_019);
    expect(pickStepCount(damSteps, 656_064, 0.4, false)).toBe(193_668);
    expect(pickStepCount(damSteps, 656_064, 0.25, false)).toBe(92_493);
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

  it('does not flip back and forth on a boundary device (latches after repeated bounce)', () => {
    const gov = new WaterQualityGovernor({ initialLevel: 0 });
    gov.warmup(0, 500);
    // Simulate a device that runs at 50 ms at level 0, but 14 ms at level 1.
    const transitions: number[] = [];
    let t = 0;
    for (let i = 0; i < 4000 && t < 90_000; i++) {
      const frameMs = gov.currentLevel === 0 ? 50 : 14;
      t += frameMs;
      const next = gov.sample(frameMs, t);
      if (next) transitions.push(next.level);
    }
    // At most one recovery attempt: 0 -> 1 -> 0 -> 1, then latched at floorLevel 1 forever.
    expect(transitions).toEqual([1, 0, 1]);
    expect(gov.currentLevel).toBe(1);
    expect(gov.floorLevel).toBe(1);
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
