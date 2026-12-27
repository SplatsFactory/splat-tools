import type * as THREE from 'three';
import type { ColliderDocumentV1 } from '@splat-tools/contracts';
import { insideOutline } from '@splat-tools/io';
import type { OpenSplat } from '@splat-tools/ui';
import { loadFlat } from '../../splat/openSplat';
import type { Guest, SplatView } from '../../splat/SplatView';
import type { GaussianSplatScene } from '../../splat/types';
import { isItself, showOpen, skyColor } from '../../splat/work';
import { bedAt } from './bedMap';
import { fileWaterSetup } from './fileWater';
import { exampleWater, type WaterSetup } from './waterScenes';
import { WaterRun } from './WaterRun';

/** Water that is ready to run, and how much bigger than the splat it runs. */
export interface OpenWater {
  readonly setup: WaterSetup;
  readonly scale: number;
}

/**
 * The water that was marked in the open splat, else the water the example is known for, else null.
 * `onPart` gets it early, with what there is of a splat that is still loading.
 */
export async function openWater(splat: OpenSplat, which = splat.work.water?.which, onPart?: (part: OpenWater) => void): Promise<OpenWater | null> {
  const water = await readWater(splat, which, onPart);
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

async function readWater(splat: OpenSplat, which: string | null | undefined, onPart?: (part: OpenWater) => void): Promise<OpenWater | null> {
  const { water: own = [], metersPerUnit = 1 } = splat.work.solids?.current ?? {};
  if (!own.length) {
    const setup = isItself(splat) ? await exampleWater(splat, onPart && !splat.file ? (part) => onPart({ setup: part, scale: 1 }) : undefined) : null;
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

  /** Starts the way it was left, if it ran before. */
  constructor(protected readonly view: SplatView, device: GPUDevice, { setup, scale }: OpenWater, left?: OpenSplat['work']['water']) {
    this.setup = setup;
    this.scale = scale;
    view.lend(this);
    this.run = new WaterRun(view.renderer, device, view.scene);
    try {
      this.run.show(setup);
      if (!left) return;
      this.run.setSun(left.sun);
      if (left.depth !== null) this.run.startOver(left.depth * this.lengths);
    } catch (error) {
      this.stop();
      throw error;
    }
  }

  frame(dt: number, camera: THREE.PerspectiveCamera, width: number, height: number): void {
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
    return true;
  }

  /** Runs on in more of the same splat. */
  grow(splat: GaussianSplatScene): void {
    this.run.draw(splat);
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
    this.run.dispose();
    this.view.takeBack();
  }
}
