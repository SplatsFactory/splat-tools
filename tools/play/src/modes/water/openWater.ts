import type * as THREE from 'three';
import type { ColliderDocumentV1 } from '@splat-tools/contracts';
import { insideOutline } from '@splat-tools/io';
import type { OpenSplat } from '@splat-tools/ui';
import { loadFlat } from '../../splat/openSplat';
import type { PackedSplatCap } from '../../splat/packed';
import type { Guest, SplatView } from '../../splat/SplatView';
import type { GaussianSplatScene } from '../../splat/types';
import { isItself, showOpen, skyColor } from '../../splat/work';
import { bedAt } from './bedMap';
import { fileWaterSetup } from './fileWater';
import {
  FULL_WATER_BUDGET,
  levelFor,
  WATER_QUALITY_LEVELS,
  WaterQualityGovernor,
  readDeviceHints,
  selectWaterBudget,
  type Quality,
  type WaterQualityProfile,
  type WaterStartupBudget
} from './waterQuality';
import { exampleWater, type WaterSetup } from './waterScenes';
import { WaterRun } from './WaterRun';

/** Water that is ready to run, and how much bigger than the splat it runs. */
export interface OpenWater {
  readonly setup: WaterSetup;
  readonly scale: number;
}

/** Holds on every page until the site is loaded again, so a choice that is too much for a device does not come back. */
let quality: Quality = 'auto';

/** Chooses initial memory, grid, and splat prefix limits for the current browser and GPU. */
export const waterBudgetFor = (device?: GPUDevice | null): WaterStartupBudget => selectWaterBudget(readDeviceHints(device));

/**
 * The water that was marked in the open splat, else the water the example is known for, else null.
 * `onPart` gets it early, with what there is of a splat that is still loading.
 */
export async function openWater(
  splat: OpenSplat,
  which = splat.work.water?.which,
  onPart?: (part: OpenWater) => void,
  maxSplats: PackedSplatCap = Infinity
): Promise<OpenWater | null> {
  const water = await readWater(splat, which, onPart, maxSplats);
  return water && { ...water, setup: await underItsSky(splat, water.setup) };
}

/** What a camera meets first over a lake or a pool: the water, or the steps and the floor of a pool where they stand out of it. */
export function topOfLake({ shore, basin }: NonNullable<WaterSetup['lake']>, level: number, x: number, z: number): number | null {
  if (!insideOutline(shore, x, z)) return null;
  return basin ? Math.max(level, basin.floor.heightAt(x, z)) : level;
}

/** A splat that was given a sky has water of that color. */
export async function underItsSky(splat: OpenSplat, setup: WaterSetup): Promise<WaterSetup> {
  const sky = splat.file && skyColor(await loadFlat(splat));
  return sky ? { ...setup, sky, outdoors: true } : setup;
}

async function readWater(
  splat: OpenSplat,
  which: string | null | undefined,
  onPart?: (part: OpenWater) => void,
  maxSplats: PackedSplatCap = Infinity
): Promise<OpenWater | null> {
  const { water: own = [], metersPerUnit = 1 } = splat.work.solids?.current ?? {};
  if (!own.length) {
    const setup = isItself(splat)
      ? await exampleWater(splat, onPart && !splat.file ? (part) => onPart({ setup: part, scale: 1 }) : undefined, maxSplats)
      : null;
    return setup && { setup, scale: 1 };
  }
  const { cloud } = await showOpen(splat);
  // Lets the page show that it is busy before a slow part.
  await new Promise((done) => setTimeout(done, 30));
  // Without its shell, which takes a second to build.
  const document: ColliderDocumentV1 = { version: 1, scene: { metersPerUnit }, colliders: [], water: [...own] };
  const setup = fileWaterSetup(splat.name, cloud, document, Math.max(0, own.findIndex((w) => w.id === which)))!;
  return { setup, scale: metersPerUnit / setup.metersPerUnit };
}

/** Running water in the view of a page, in place of the splat. Everything it is told and tells is in the splat's own size. */
export class SplatWater implements Guest {
  readonly setup: WaterSetup;
  readonly scale: number;
  protected readonly run: WaterRun;
  private readonly governor: WaterQualityGovernor;
  private readonly initialLevel: number;
  private lastTickMs = 0;
  private wasFilming = false;

  /** Starts the way it was left, if it ran before. */
  constructor(
    protected readonly view: SplatView,
    device: GPUDevice,
    { setup, scale }: OpenWater,
    left?: OpenSplat['work']['water'],
    budget: WaterStartupBudget = FULL_WATER_BUDGET
  ) {
    this.setup = setup;
    this.scale = scale;
    this.initialLevel = budget.initialLevel;
    this.governor = new WaterQualityGovernor({ initialLevel: budget.initialLevel });
    view.lend(this);
    this.run = new WaterRun(view.renderer, device, view.scene, undefined, budget);
    this.run.onSort = (ms, bytes, thread) => {
      view.perf.add(thread === 'worker' ? 'sortWorker' : 'sort', ms);
      view.perf.count('sorts');
      view.perf.count('sortUploadBytes', bytes);
    };
    try {
      this.run.show(setup);
      if (left) {
        this.run.setSun(left.sun);
        if (left.depth !== null) this.run.startOver(left.depth * this.lengths);
      }
      this.wasFilming = view.filming;
      this.applyProfile(this.wasFilming ? WATER_QUALITY_LEVELS[0] : this.profile);
      this.governor.warmup(performance.now());
      view.splatCountOverride = () => this.run.activeSplatCount;
      view.extraPerf = () => ({
        quality,
        qualityLevel: this.view.filming ? 0 : this.profile.level,
        qualityFloor: this.governor.floorLevel
      });
    } catch (error) {
      this.stop();
      throw error;
    }
  }

  /** Switches immediately to full quality while recording, and restores adaptive quality afterward. */
  setFilming(on: boolean): void {
    if (on === this.wasFilming) return;
    this.wasFilming = on;
    if (on) this.applyProfile(WATER_QUALITY_LEVELS[0]);
    else this.useProfile();
  }

  get quality(): Quality {
    return quality;
  }

  /** Films stay at full quality. */
  set quality(next: Quality) {
    quality = next;
    if (!this.wasFilming) this.useProfile();
  }

  private get profile(): WaterQualityProfile {
    return WATER_QUALITY_LEVELS[levelFor(quality, this.governor.currentLevel)];
  }

  private useProfile(): void {
    this.applyProfile(this.profile);
    this.governor.warmup(performance.now());
    this.lastTickMs = 0;
  }

  private applyProfile(profile: WaterQualityProfile): void {
    this.view.setQualityScale(profile.pixelScale, profile.maxPixelRatio, profile.maxPixels);
    this.run.applyQuality(profile, profile.level <= this.initialLevel);
  }

  frame(dt: number, camera: THREE.PerspectiveCamera, width: number, height: number): void {
    const filming = this.view.filming;
    if (filming !== this.wasFilming) this.setFilming(filming);
    const now = performance.now();
    if (this.lastTickMs > 0 && !this.run.paused && !document.hidden && !filming && quality !== 'full') {
      if (this.governor.sample(now - this.lastTickMs, now)) this.applyProfile(this.profile);
    }
    this.lastTickMs = now;
    this.run.frame(dt, camera, width, height);
  }

  /** Lets the water come to rest before anyone sees it. The view draws the splat until then. False if it was stopped before. */
  async settle(): Promise<boolean> {
    const { run, view } = this;
    run.group.visible = false;
    view.takeBack();
    if (!(await run.settle())) return false;
    view.lend(this);
    run.group.visible = true;
    run.light();
    this.governor.warmup(performance.now());
    this.lastTickMs = 0;
    return true;
  }

  /** Runs on in more of the same splat. */
  grow(splat: GaussianSplatScene): void {
    this.run.draw(splat);
    this.governor.warmup(performance.now());
  }

  /** How much bigger the depth is than in the splat. A tap has none: there it says how far the tap is open. */
  private get lengths(): number {
    return this.setup.spring ? 1 : this.scale;
  }

  get sun(): number {
    return this.run.sunDeg;
  }

  set sun(degrees: number) {
    this.run.setSun(degrees);
  }

  /** Water over the floor. At a spring, how far the tap is open. */
  get depth(): number {
    return this.run.depth / this.lengths;
  }

  set depth(value: number) {
    this.run.setDepth(value * this.lengths);
  }

  get depths(): readonly [number, number] {
    const [low, high] = this.setup.depths;
    return [low / this.lengths, high / this.lengths];
  }

  /** How high the water stands at a spot seen from above, or null where there is none. */
  readonly levelAt = (x: number, z: number): number | null => {
    const { run, scale, setup } = this;
    const [wx, wz, level] = [x * scale, z * scale, run.stillLevel()];
    if (setup.lake) {
      const top = topOfLake(setup.lake, level, wx, wz);
      return top === null ? null : top / scale;
    }
    const { bed, size: [w, d] } = run.sim;
    const over = wx > bed.x0 && wz > bed.z0 && wx < bed.x0 + w && wz < bed.z0 + d;
    return over && run.floorFound && bedAt(bed, wx, wz) < level ? level / scale : null;
  };

  stop(): void {
    const { view } = this;
    view.splatCountOverride = null;
    view.extraPerf = null;
    view.setQualityScale(1, 2, Infinity);
    this.run.dispose();
    view.takeBack();
  }
}
