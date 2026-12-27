import { describe, expect, it } from 'vitest';
import { FramePerf, PerfSeries } from './framePerf';
import { perfCommands, type PerfSource } from './perfCommands';

describe('PerfSeries', () => {
  it('reports avg, median, p95 and max over the window', () => {
    const s = new PerfSeries();
    for (let i = 1; i <= 100; i++) s.push(i);
    expect(s.stats()).toEqual({ n: 100, avg: 50.5, p50: 51, p95: 96, max: 100 });
  });

  it('keeps only the most recent samples and ignores invalid ones', () => {
    const s = new PerfSeries(3);
    expect(s.stats()).toBeNull();
    for (const v of [100, 1, 2, 3, NaN, -1, Infinity]) s.push(v);
    expect(s.stats()).toMatchObject({ n: 3, avg: 2, max: 3 });
  });
});

describe('FramePerf', () => {
  it('derives frame intervals, fps and per-second counters from frame timestamps', () => {
    const perf = new FramePerf();
    for (let i = 0; i <= 60; i++) {
      perf.frame(1000 + i * 20);
      perf.add('cpu', 4);
      if (i % 2 === 0) {
        perf.add('sort', 8);
        perf.count('sorts');
        perf.count('sortUploadBytes', 5200);
      }
    }
    const snap = perf.snapshot();
    expect(snap.frames).toBe(60);
    expect(snap.elapsedMs).toBe(1200);
    expect(snap.fps).toBeCloseTo(50);
    expect(snap.ms.frame).toMatchObject({ n: 60, avg: 20, p95: 20, max: 20 });
    expect(snap.ms.cpu.avg).toBe(4);
    expect(snap.counts.sorts).toBe(31);
    expect(snap.perSecond.sorts).toBeCloseTo(31 / 1.2);
    expect(snap.perSecond.sortUploadBytes).toBeCloseTo((31 * 5200) / 1.2);
    expect(perf.summary()).toEqual(['frame 20.0 ms p95 20.0', 'cpu 4.0', 'sort 8.0 ×26/s']);
  });

  it('drops gaps from a hidden tab and starts clean after reset', () => {
    const perf = new FramePerf();
    perf.frame(0);
    perf.frame(16);
    perf.frame(5016); // tab was hidden
    perf.frame(5032);
    expect(perf.snapshot()).toMatchObject({ frames: 2, elapsedMs: 32 });

    perf.reset();
    perf.frame(9000);
    expect(perf.snapshot()).toMatchObject({ frames: 0, elapsedMs: 0, fps: 0, ms: {}, counts: {} });
    expect(perf.summary()).toEqual([]);
  });

  it('lists GPU sort and draw time when a timer reports them', () => {
    const perf = new FramePerf();
    perf.add('gpuSort', 2.5);
    perf.add('gpuDraw', 120);
    expect(perf.summary()).toEqual(['gpu sort 2.5', 'gpu draw 120']);
  });
});

describe('timing commands', () => {
  it('reports the times with what they were measured on, and turns the camera', () => {
    const perf = new FramePerf();
    perf.frame(0);
    perf.frame(10);
    perf.add('gpuSort', 3);
    const orbit = { autoRotate: false, autoRotateSpeed: 2 };
    const renderer = { samples: 0, backend: { isWebGPUBackend: true, trackTimestamp: true } };
    const { getPerf, resetPerf, setAutoOrbit } = perfCommands(() => ({ perf, renderer, orbit, splatCount: 7, timesPasses: true }) as unknown as PerfSource);
    expect(getPerf.run({})).toMatchObject({
      backendKind: 'webgpu',
      splatCount: 7,
      gpuPassTimings: true,
      gpuDrawTimings: true,
      frames: 1,
      ms: { frame: { avg: 10 }, gpuSort: { avg: 3 } }
    });
    setAutoOrbit.run({ enabled: true, speed: 6 });
    setAutoOrbit.run({ enabled: false });
    expect(orbit).toEqual({ autoRotate: false, autoRotateSpeed: 6 });
    resetPerf.run({});
    expect(getPerf.run({})).toMatchObject({ frames: 0, ms: {} });
  });
});
