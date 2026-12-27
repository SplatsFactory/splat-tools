/**
 * Automatic water quality selection and thermal/slowdown adaptation.
 *
 * Pure TypeScript (no DOM or Three.js dependencies) so every threshold and anti-oscillation rule
 * is unit-tested deterministically. Strong desktop devices stay at level 0 with full resolution,
 * full splat counts, and full simulation grids; phones and slow/throttled devices step down
 * smoothly without user settings or flip-flopping.
 */

export interface WaterQualityProfile {
  /** 0 = Full (desktop default), 1 = Balanced (phone default), 2 = Medium, 3 = Low, 4 = Minimal. */
  readonly level: number;
  /** Multiplier on SplatView's sharp pixel ratio (1.0 on level 0). */
  readonly pixelScale: number;
  /** Cap on device pixels per CSS pixel (2.0 on level 0, matching SplatView's default). */
  readonly maxPixelRatio: number;
  /** Cap on total rendered canvas pixels (width * height). Infinity on level 0. */
  readonly maxPixels: number;
  /** Render target scale for the underwater (`below`) pass. 1.0 on level 0. */
  readonly belowScale: number;
  /** Render target scale for the reflection (`mirror`) pass. 0.5 on level 0. */
  readonly mirrorScale: number;
  /** Update moving reflections every Nth frame. 1 on level 0. */
  readonly mirrorEvery: number;
  /** Trace caustics photons every Nth frame. 1 on level 0. */
  readonly causticEvery: number;
  /** Maximum per-splat screen radius in pixels. 420 on level 0. */
  readonly maxRadiusPx: number;
  /** Target fraction of progressive packed scan splats to draw (snapped to complete step boundaries). */
  readonly splatShare: number;
  /** Fraction of mirror splats to draw. */
  readonly mirrorSplatShare: number;
}

export interface WaterStartupBudget {
  readonly initialLevel: number;
  /** Maximum splats to unpack from a progressive packed PLY (Infinity for full load). */
  readonly maxPackedSplats: number;
  readonly maxLakeCells: number;
  readonly maxSpringCells: number;
  readonly causticTexels: number;
  readonly fallsDrops: number;
}

export interface DeviceHints {
  readonly userAgent?: string;
  readonly coarsePointer?: boolean;
  readonly maxTouchPoints?: number;
  readonly screenShortSide?: number;
  readonly deviceMemoryGB?: number;
  readonly isFallbackAdapter?: boolean;
  readonly maxBufferSize?: number;
}

export const WATER_QUALITY_LEVELS: readonly WaterQualityProfile[] = [
  {
    level: 0,
    pixelScale: 1,
    maxPixelRatio: 2,
    maxPixels: Infinity,
    belowScale: 1,
    mirrorScale: 0.5,
    mirrorEvery: 1,
    causticEvery: 1,
    maxRadiusPx: 420,
    splatShare: 1,
    mirrorSplatShare: 1
  },
  {
    level: 1,
    pixelScale: 0.85,
    maxPixelRatio: 1.5,
    maxPixels: 1_500_000,
    belowScale: 0.75,
    mirrorScale: 0.4,
    mirrorEvery: 1,
    causticEvery: 1,
    maxRadiusPx: 300,
    splatShare: 0.65,
    mirrorSplatShare: 0.7
  },
  {
    level: 2,
    pixelScale: 0.7,
    maxPixelRatio: 1.25,
    maxPixels: 950_000,
    belowScale: 0.6,
    mirrorScale: 0.33,
    mirrorEvery: 2,
    causticEvery: 2,
    maxRadiusPx: 220,
    splatShare: 0.4,
    mirrorSplatShare: 0.5
  },
  {
    level: 3,
    pixelScale: 0.58,
    maxPixelRatio: 1,
    maxPixels: 600_000,
    belowScale: 0.5,
    mirrorScale: 0.25,
    mirrorEvery: 2,
    causticEvery: 2,
    maxRadiusPx: 160,
    splatShare: 0.25,
    mirrorSplatShare: 0.35
  },
  {
    level: 4,
    pixelScale: 0.46,
    maxPixelRatio: 0.85,
    maxPixels: 380_000,
    belowScale: 0.4,
    mirrorScale: 0.2,
    mirrorEvery: 3,
    causticEvery: 3,
    maxRadiusPx: 120,
    splatShare: 0.16,
    mirrorSplatShare: 0.25
  }
];

export const FULL_WATER_BUDGET: WaterStartupBudget = {
  initialLevel: 0,
  maxPackedSplats: Infinity,
  maxLakeCells: 448,
  maxSpringCells: 320,
  causticTexels: 640,
  fallsDrops: 46_000
};

const MOBILE_UA = /Android|iPhone|iPad|iPod|Mobile/i;

/** Chooses initial memory and simulation limits before loading assets or allocating GPU grids. */
export function selectWaterBudget(hints: DeviceHints = {}): WaterStartupBudget {
  const {
    userAgent = '',
    coarsePointer = false,
    maxTouchPoints = 0,
    screenShortSide = 1080,
    deviceMemoryGB,
    isFallbackAdapter = false,
    maxBufferSize
  } = hints;

  const isMobile = MOBILE_UA.test(userAgent) || (coarsePointer && maxTouchPoints > 0 && screenShortSide <= 900);
  const tinyMemory = deviceMemoryGB !== undefined && deviceMemoryGB <= 2;
  const lowMemory = deviceMemoryGB !== undefined && deviceMemoryGB <= 4;
  // WebGPU defaults `device.limits.maxBufferSize` to 256 MiB on every GPU unless higher is requested,
  // so only treat limits strictly below 128 MiB as a constrained GPU.
  const tinyGpu = maxBufferSize !== undefined && maxBufferSize < 128 * 1024 * 1024;

  if (isFallbackAdapter || tinyMemory || tinyGpu) {
    return {
      initialLevel: 2,
      maxPackedSplats: 230_000,
      maxLakeCells: 224,
      maxSpringCells: 160,
      causticTexels: 256,
      fallsDrops: 18_000
    };
  }
  if (isMobile || lowMemory) {
    return {
      initialLevel: 1,
      maxPackedSplats: 410_000,
      maxLakeCells: 288,
      maxSpringCells: 208,
      causticTexels: 384,
      fallsDrops: 28_000
    };
  }
  return FULL_WATER_BUDGET;
}

/** Reads browser and GPU device hints safely in browser environments. */
export function readDeviceHints(device?: GPUDevice | null): DeviceHints {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return {};
  const nav = navigator as Navigator & { deviceMemory?: number };
  const coarsePointer = typeof window.matchMedia === 'function' ? window.matchMedia('(pointer: coarse)').matches : false;
  const screenShortSide = Math.min(window.screen?.width || window.innerWidth || 1080, window.screen?.height || window.innerHeight || 1080);
  const adapterInfo = (device as (GPUDevice & { adapterInfo?: { isFallbackAdapter?: boolean } }) | null)?.adapterInfo;
  return {
    userAgent: navigator.userAgent,
    coarsePointer,
    maxTouchPoints: navigator.maxTouchPoints ?? 0,
    screenShortSide,
    deviceMemoryGB: typeof nav.deviceMemory === 'number' ? nav.deviceMemory : undefined,
    isFallbackAdapter: adapterInfo?.isFallbackAdapter === true,
    maxBufferSize: device?.limits?.maxBufferSize
  };
}

/**
 * Picks a complete `PackedSplat` step count for a target share so runtime trimming never slices
 * mid-step along the 3D Morton curve (which would clip part of the scene spatially).
 */
export function pickStepCount(
  steps: readonly number[] | undefined,
  totalStatic: number,
  share: number,
  keepAllLoaded: boolean
): number {
  if (keepAllLoaded || share >= 1 || !steps?.length) return totalStatic;
  const target = Math.max(1, Math.round(totalStatic * share));
  let chosen = steps[0];
  for (const count of steps) {
    if (count > totalStatic) break;
    if (count <= target) chosen = count;
    else break;
  }
  return Math.min(totalStatic, chosen);
}

/** Trimmed mean (dropping top and bottom 10%) so isolated GC hiccups do not trigger a step-down. */
export function trimmedMean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const trim = Math.floor(sorted.length * 0.1);
  let sum = 0;
  let count = 0;
  for (let i = trim; i < sorted.length - trim; i++) {
    sum += sorted[i];
    count++;
  }
  return count > 0 ? sum / count : sorted[Math.floor(sorted.length / 2)];
}

export interface GovernorOptions {
  readonly initialLevel?: number;
  /** Sustained frame time above this (ms) steps quality down. Default 42 ms (~23.8 fps). */
  readonly slowMs?: number;
  /** Sustained frame time below this (ms) allows stepping quality back up. Default 20 ms (50 fps). */
  readonly fastMs?: number;
  /** Sampling window required before stepping down (ms). Default 2000 ms. */
  readonly downWindowMs?: number;
  /** Minimum frames in the window before stepping down. Default 24. */
  readonly minDownFrames?: number;
  /** Continuous fast duration required before stepping back up (ms). Default 8000 ms. */
  readonly upHoldMs?: number;
  /** Cooldown after a level change or scene load before sampling again (ms). Default 2000 ms. */
  readonly cooldownMs?: number;
  /** Frame gaps longer than this (tab switch, dialog) are ignored (ms). Default 250 ms. */
  readonly maxSampleMs?: number;
  /** Number of step-downs from a level before latching that level out permanently. Default 2. */
  readonly maxBouncesPerLevel?: number;
}

/**
 * Monitors frame intervals and steps water quality down when a device is slow or thermally
 * throttled, with wide hysteresis and per-level bounce latching so quality never oscillates.
 */
export class WaterQualityGovernor {
  private level: number;
  private minLevel: number;
  private readonly maxLevel = WATER_QUALITY_LEVELS.length - 1;
  private readonly slowMs: number;
  private readonly fastMs: number;
  private readonly downWindowMs: number;
  private readonly minDownFrames: number;
  private readonly upHoldMs: number;
  private readonly cooldownMs: number;
  private readonly maxSampleMs: number;
  private readonly maxBouncesPerLevel: number;

  private readonly downCounts = new Map<number, number>();
  private samples: { at: number; ms: number }[] = [];
  private windowStartMs: number | null = null;
  private cooldownUntilMs = 0;
  private fastSinceMs: number | null = null;

  constructor(options: GovernorOptions = {}) {
    const start = Math.max(0, Math.min(WATER_QUALITY_LEVELS.length - 1, options.initialLevel ?? 0));
    this.level = start;
    this.minLevel = start;
    this.slowMs = options.slowMs ?? 42;
    this.fastMs = options.fastMs ?? 20;
    this.downWindowMs = options.downWindowMs ?? 2000;
    this.minDownFrames = options.minDownFrames ?? 24;
    this.upHoldMs = options.upHoldMs ?? 8000;
    this.cooldownMs = options.cooldownMs ?? 2000;
    this.maxSampleMs = options.maxSampleMs ?? 250;
    this.maxBouncesPerLevel = options.maxBouncesPerLevel ?? 2;
  }

  get currentLevel(): number {
    return this.level;
  }

  get floorLevel(): number {
    return this.minLevel;
  }

  get profile(): WaterQualityProfile {
    return WATER_QUALITY_LEVELS[this.level];
  }

  /** Pauses adaptation during initial load, scene swap, or after a level change. */
  warmup(nowMs: number, durationMs = this.cooldownMs): void {
    this.cooldownUntilMs = Math.max(this.cooldownUntilMs, nowMs + durationMs);
    this.samples = [];
    this.windowStartMs = null;
    this.fastSinceMs = null;
  }

  /**
   * Feeds one frame interval in ms at timestamp `nowMs`.
   * Returns the new `WaterQualityProfile` when the level changed, or `null` otherwise.
   */
  sample(frameMs: number, nowMs: number): WaterQualityProfile | null {
    if (!Number.isFinite(frameMs) || frameMs <= 0 || frameMs > this.maxSampleMs) return null;
    if (nowMs < this.cooldownUntilMs) return null;

    if (this.windowStartMs === null) this.windowStartMs = nowMs;
    this.samples.push({ at: nowMs, ms: frameMs });
    // Keep a true time-based sliding window over the last `downWindowMs` so fresh throttling or
    // cooling is never diluted by stale fast/slow frames from seconds earlier.
    const cutoff = nowMs - this.downWindowMs;
    while (this.samples.length > 0 && this.samples[0].at < cutoff) this.samples.shift();

    const elapsed = nowMs - this.windowStartMs;
    if (elapsed < this.downWindowMs || this.samples.length < this.minDownFrames) return null;

    const avg = trimmedMean(this.samples.map((s) => s.ms));

    // Step down promptly when frames stay slower than target.
    if (avg > this.slowMs && this.level < this.maxLevel) {
      const prev = this.level;
      const bounces = (this.downCounts.get(prev) ?? 0) + 1;
      this.downCounts.set(prev, bounces);
      if (bounces >= this.maxBouncesPerLevel) {
        this.minLevel = Math.max(this.minLevel, prev + 1);
      }
      this.level = prev + 1;
      this.warmup(nowMs, this.cooldownMs);
      return this.profile;
    }

    // Step back up only after sustained headroom below `fastMs`, and never into a latched level.
    if (avg < this.fastMs && this.level > this.minLevel) {
      if (this.fastSinceMs === null) this.fastSinceMs = nowMs;
      if (nowMs - this.fastSinceMs >= this.upHoldMs) {
        this.level--;
        this.warmup(nowMs, this.cooldownMs * 1.5);
        return this.profile;
      }
    } else {
      this.fastSinceMs = null;
    }

    return null;
  }
}
