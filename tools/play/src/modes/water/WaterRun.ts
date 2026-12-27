import * as THREE from 'three';
import type { WebGPURenderer } from 'three/webgpu';
import { outdoorBackdrop, type BackdropScene } from '../../splat/backdrop';
import type { GaussianSplatScene } from '../../splat/types';
import type { WebGPUSplatOptions } from '../../splat/WebGPUSplatMesh';
import { bedAt, buildBedMap, clearestSpot, hoseArea, levelFloorCover, volumeAtLevel, type BedMap } from './bedMap';
import { Falls } from './Falls';
import { splatsNear, type MovingWater } from './movingWater';
import { buildShoreBed, type LakeShape } from './shoreBed';
import { Spring } from './Spring';
import { buildSpringBed, runSpring } from './springRun';
import { gravityFor, type WaterSetup } from './waterScenes';
import { FULL_WATER_BUDGET, WATER_QUALITY_LEVELS, pickStepCount, type WaterQualityProfile, type WaterStartupBudget } from './waterQuality';
import { GRAVITY, WaterSim, smallestCell, type BallKind } from './WaterSim';
import { WaterView, type WaterLook } from './WaterView';
import { MAX_BALLS } from './waterWgsl';

/** Grid cells along the longer side of the water. */
const CELLS = 448;
const FEWEST_CELLS = 64;
/** Seconds it takes to pour the first fill. */
const FILL_SECONDS = 10;
const LEVEL_STEPS = 96;
/** Fastest the water may rise under the hose, in meters per second. Faster stacks up a cone. */
const POUR_SPEED = 0.32;
/** Upright scans cover their floor 0.39 to 3.2 times, ones tilted 8° or more at most 0.15. */
const MIN_FLOOR_COVER = 0.25;
const SPRING_CELLS = 320;
/** Seconds the drain stays open after the depth is lowered. */
const DRAIN_SECONDS = 4;
/** Below 30 fps the water slows down instead of taking steps too long to stay stable. */
const LONGEST_STEP = 1 / 30;
/** Steps to take at once while nobody watches. More would keep the card from drawing, fewer spend longer waiting than running. */
const STEPS_AT_ONCE = 60;
/** Seconds until water that was just let in has settled, and until a tap that was just opened fills its pool. */
const RESTS = 8;
const SPRING_RESTS = 24;

type SharedLook = Omit<WaterLook, 'sky' | 'shore' | 'moving' | 'nearby'>;

const ROOM_LOOK: SharedLook = {
  absorb: [0.55, 0.13, 0.08],
  tint: [0.016, 0.105, 0.115],
  clear: true,
  ripples: 0,
  gravity: GRAVITY,
  mirrorReach: 1.6
};
const SPRING_LOOK: SharedLook = { ...ROOM_LOOK, absorb: [0.9, 0.9, 1.7], tint: [0.034, 0.035, 0.021], mirrorReach: 1.2, mirrorSplats: 160_000, overlap: 0.2 };
const LAKE_LOOK: Omit<SharedLook, 'gravity'> = {
  absorb: [9, 4, 5],
  tint: [0.012, 0.05, 0.04],
  clear: false,
  ripples: 0.028,
  mirrorReach: 4,
  mirrorSplats: 220_000
};

/** Depth per second a source adds where it lands. */
const SOURCE_RISE = 0.3;

/** Lookup between how much water is in the scene and how high it stands. */
function levelTable(map: BedMap, top: number): { levelFor(volume: number): number; volumeFor(level: number): number } {
  const volumes = new Float64Array(LEVEL_STEPS + 1);
  for (let k = 0; k <= LEVEL_STEPS; k++) volumes[k] = volumeAtLevel(map, map.floorY + (top * k) / LEVEL_STEPS);
  return {
    volumeFor(level) {
      const t = Math.min(LEVEL_STEPS, Math.max(0, ((level - map.floorY) / top) * LEVEL_STEPS));
      const k = Math.min(LEVEL_STEPS - 1, Math.floor(t));
      return volumes[k] + (volumes[k + 1] - volumes[k]) * (t - k);
    },
    levelFor(volume) {
      let k = 0;
      while (k < LEVEL_STEPS - 1 && volumes[k + 1] < volume) k++;
      const span = Math.max(1e-9, volumes[k + 1] - volumes[k]);
      const t = Math.min(1, Math.max(0, (volume - volumes[k]) / span));
      return map.floorY + (top * (k + t)) / LEVEL_STEPS;
    }
  };
}

/** Cells for a lake. A small pool gets fewer, or its waves would outrun them. */
function lakeCells({ region: { minX, maxX, minZ, maxZ } }: LakeShape, gravity: number, maxCells = CELLS): number {
  const side = Math.max(maxX - minX, maxZ - minZ);
  return Math.max(FEWEST_CELLS, Math.min(maxCells, Math.floor(side / smallestCell(gravity))));
}

/** Water running in one scene: the simulation, how it is drawn, and what is poured and dropped into it. */
export class WaterRun {
  readonly group = new THREE.Group();
  setup!: WaterSetup;
  sim!: WaterSim;
  view: WaterView | null = null;
  /** Water over the floor that is asked for. At a spring, how far the tap is open. */
  depth = 0;
  sunDeg = 58;
  caustics = true;
  paused = false;
  /** Water poured so far, in cubic meters. Drained and refilled levels settle to exactly this. */
  poured = 0;
  floorFound = true;
  /** Seconds the water has run. */
  clock = 0;
  onSort: WaterView['splats']['onSort'] = null;

  private look!: WaterLook;
  private moving: MovingWater | null = null;
  private spring: Spring | null = null;
  private scanSteps: readonly number[] | undefined;
  private staticCount = 0;
  private quality: WaterQualityProfile = WATER_QUALITY_LEVELS[0];
  private keepAllLoaded = true;
  private table!: ReturnType<typeof levelTable>;
  private touchSeconds = 0;
  private drainSeconds = 0;
  /** Open floor under the hose, in square meters. */
  private pourArea = 1;
  private dropped = 0;
  private readonly plainExposure: number;
  private readonly plainBackdrop: BackdropScene['backgroundNode'];

  constructor(
    private readonly renderer: WebGPURenderer,
    private readonly device: GPUDevice,
    private readonly scene: THREE.Scene,
    private readonly splatOptions: WebGPUSplatOptions = { depthBias: 0.00018, renderOrder: 20 },
    private readonly budget: WaterStartupBudget = FULL_WATER_BUDGET
  ) {
    this.group.name = 'WaterRun';
    scene.add(this.group);
    this.plainExposure = renderer.toneMappingExposure;
    this.plainBackdrop = (scene as BackdropScene).backgroundNode ?? null;
    this.quality = WATER_QUALITY_LEVELS[budget.initialLevel] ?? WATER_QUALITY_LEVELS[0];
  }

  show(next: WaterSetup): void {
    const { renderer, device, budget } = this;
    this.setup = next;
    this.depth = next.depth;
    const { lake } = next;
    const source = next.spring;
    const gravity = gravityFor(next);
    const water = source && runSpring(source.shape, source.beds);
    const bed = lake
      ? buildShoreBed(lake, lakeCells(lake, gravity, budget.maxLakeCells))
      : source && water
        ? buildSpringBed(source.shape, source.beds, water.strikes, Math.min(SPRING_CELLS, budget.maxSpringCells))
        : buildBedMap(next.scene, { cells: Math.min(CELLS, budget.maxLakeCells) });
    const old = this.sim as WaterSim | undefined;
    const sim = (this.sim = new WaterSim(
      renderer,
      device,
      bed,
      lake
        ? { gravity, openBorder: next.openBorder ?? 0.7, breeze: next.breeze ?? 0, ballScale: next.ballScale ?? 0.45, causticTexels: budget.causticTexels }
        : source
          ? { breeze: 0.4, ballScale: 0.4, causticTexels: budget.causticTexels }
          : { causticTexels: budget.causticTexels }
    ));
    const base: Omit<WaterLook, 'sky'> = lake ? { ...LAKE_LOOK, gravity, shore: lake.shore } : source ? SPRING_LOOK : ROOM_LOOK;
    sim.lightsBed = next.look?.clear ?? !lake;
    this.spring = water ? new Spring(next.scene, water) : null;
    this.table = levelTable(bed, Math.max(1.4, next.depths[1] * 1.05));
    if (lake || source) {
      sim.hose = next.source ? [next.source[0], next.source[2], 0.18] : [...(next.dropAt ?? [0, 0]), 0.35];
      this.floorFound = true;
    } else {
      const [hx, hz] = clearestSpot(bed);
      // A bigger fill pours over a wider circle.
      const flow = this.table.volumeFor(bed.floorY + next.depth) / FILL_SECONDS;
      sim.hose = [hx, hz, Math.max(0.35, Math.sqrt(flow / (Math.PI * POUR_SPEED)))];
      this.floorFound = levelFloorCover(next.scene, bed) >= MIN_FLOOR_COVER;
    }
    this.pourArea = Math.max(0.01, hoseArea(bed, ...sim.hose));
    const pool = source?.shape.pool;
    const nearby = pool && splatsNear(next.scene, [pool.region.minX, pool.region.minZ, pool.region.maxX, pool.region.maxZ], pool.level + 0.3);
    this.look = { ...base, ...next.look, sky: next.sky, nearby };
    this.draw(next.scene);
    old?.dispose();
    this.light();
    this.setSun(this.sunDeg);
    this.startOver();
  }

  /** Gives the view the light and the backdrop that suit this water. */
  light(): void {
    const { exposure = 1, outdoors, sky } = this.setup;
    this.renderer.toneMappingExposure = this.plainExposure * exposure;
    (this.scene as BackdropScene).backgroundNode = outdoors ? outdoorBackdrop(sky) : this.plainBackdrop;
  }

  /** Draws this water in a splat. The water runs on when more of the same splat takes its place. */
  draw(splat: GaussianSplatScene): void {
    const { renderer, device, sim, setup, budget } = this;
    const old = this.moving;
    const spill = setup.lake?.spill;
    const falls = spill ? new Falls(renderer, device, sim, splat, spill, gravityFor(setup), budget.fallsDrops) : null;
    if (falls) falls.heavy = setup.heavy ?? 1;
    this.moving = this.spring ?? falls;
    this.scanSteps = splat.steps;
    this.staticCount = splat.count;
    const look: WaterLook = { ...this.look, moving: this.moving ?? undefined, staticCount: splat.count };
    const drawn = this.moving?.scene ?? splat;
    if (this.view) {
      this.view.use(sim, look, drawn);
    } else {
      // From far away the offset would put the deck behind the walls of a pool.
      this.view = new WaterView(drawn, sim, look, look.basin ? { ...this.splatOptions, depthBias: 0 } : this.splatOptions);
      this.view.splats.onSort = (...args) => this.onSort?.(...args);
      this.group.add(this.view.group);
    }
    this.applyQuality(this.quality, this.keepAllLoaded);
    old?.dispose();
  }

  /** Applies runtime quality limits without rebuilding GPU textures or shaders. */
  applyQuality(profile: WaterQualityProfile, keepAllLoaded = profile.level <= this.budget.initialLevel): void {
    this.quality = profile;
    this.keepAllLoaded = keepAllLoaded;
    if (this.sim) this.sim.causticEvery = profile.causticEvery;
    if (!this.view) return;
    const scanLimit = pickStepCount(this.scanSteps, this.staticCount, profile.splatShare, keepAllLoaded);
    const mirrorBase = Math.min(this.look.mirrorSplats ?? this.staticCount, this.staticCount);
    const mirrorLimit = Math.max(20_000, Math.min(mirrorBase, Math.round(mirrorBase * profile.mirrorSplatShare)));
    this.view.setQuality({
      belowScale: profile.belowScale,
      mirrorScale: profile.mirrorScale,
      mirrorEvery: profile.mirrorEvery,
      maxRadiusPx: profile.maxRadiusPx,
      scanLimit,
      tailStart: this.staticCount,
      mirrorLimit
    });
  }

  get activeSplatCount(): number | null {
    return this.view?.splats.activeCount ?? null;
  }

  startOver(depth?: number): void {
    const { setup, sim, table } = this;
    if (setup.lake) {
      this.depth = depth ?? setup.depth;
      sim.fill(sim.bed.floorY + this.depth);
      this.poured = table.volumeFor(sim.bed.floorY + this.depth);
    } else if (setup.spring) {
      // The hollow holds a little water already. The tap opens on a dry ledge.
      this.depth = depth ?? setup.depth;
      sim.fill(setup.spring.shape.pool.start);
      this.spring?.clear();
      this.poured = 0;
    } else {
      this.depth = depth ?? this.depth;
      sim.clear();
      this.poured = 0;
    }
    this.dropped = 0;
    this.touchSeconds = 0;
    this.drainSeconds = 0;
  }

  /** Runs on without drawing until the water has come to rest: nothing is left to pour, and what falls has landed. False if it was disposed of before. */
  async settle(): Promise<boolean> {
    const { setup, sim, table } = this;
    const level = sim.bed.floorY + this.depth;
    if (!setup.lake && !setup.spring && this.floorFound) {
      sim.fill(level);
      this.poured = table.volumeFor(level);
    }
    for (let left = Math.ceil((setup.spring ? SPRING_RESTS : RESTS) / LONGEST_STEP); left > 0; left -= STEPS_AT_ONCE) {
      for (let k = 0; k < STEPS_AT_ONCE; k++) this.step(LONGEST_STEP);
      await this.device.queue.onSubmittedWorkDone();
      if (!this.view) return false;
    }
    return true;
  }

  setSun(degrees: number): void {
    this.sunDeg = degrees;
    const el = THREE.MathUtils.degToRad(degrees);
    const az = THREE.MathUtils.degToRad(this.setup.sunAzimuthDeg);
    this.sim.sun.set(Math.cos(el) * Math.cos(az), Math.sin(el), Math.cos(el) * Math.sin(az));
    this.view?.shading.setSun(this.sim.sun);
  }

  /** Height the water comes to rest at. */
  stillLevel(): number {
    return this.setup.spring ? this.setup.spring.shape.pool.level : this.table.levelFor(this.poured);
  }

  setDepth(value: number): void {
    if (this.setup.spring) {
      this.depth = Math.min(1, Math.max(0, value));
      return;
    }
    const { table, sim } = this;
    const before = table.volumeFor(sim.bed.floorY + this.depth);
    this.depth = Math.min(Math.max(1.2, this.setup.depths[1]), Math.max(0, value));
    const wanted = table.volumeFor(sim.bed.floorY + this.depth);
    // Lowering drains everywhere at once; raising turns the hose back on.
    if (wanted < before && wanted < this.poured) {
      this.poured = wanted;
      this.drainSeconds = DRAIN_SECONDS;
    }
  }

  dropBall(kind: BallKind, center?: readonly number[]): number {
    const { sim, setup } = this;
    const slot = this.dropped++ % MAX_BALLS;
    // Spread drops around the hose on a golden-angle spiral, skipping anything solid.
    const [hx, hz] = setup.dropAt ?? sim.hose;
    let x = center?.[0] ?? hx;
    let z = center?.[2] ?? hz;
    if (!center) {
      for (let k = 0; k < 24; k++) {
        const turn = (slot + k * 5) * 2.39996;
        const away = 0.25 + 0.16 * Math.sqrt(slot + k);
        const tx = hx + Math.cos(turn) * away;
        const tz = hz + Math.sin(turn) * away;
        if (bedAt(sim.bed, tx, tz) < (setup.spring ? this.stillLevel() : sim.bed.floorY + 0.1)) {
          x = tx;
          z = tz;
          break;
        }
      }
    }
    sim.addBall(kind, [x, center?.[1] ?? this.stillLevel() + 0.75, z], slot);
    return slot;
  }

  splash(x: number, z: number, strength = 1): void {
    this.sim.touch = [x, z, 0.13, 0.07 * strength];
    this.touchSeconds = 0.09;
  }

  /** Pushes the water down under a finger until `letGo`. */
  press(x: number, z: number): void {
    this.sim.touch = [x, z, 0.12, 0.05];
    this.touchSeconds = Infinity;
  }

  get pressed(): boolean {
    return this.touchSeconds === Infinity;
  }

  letGo(): void {
    this.touchSeconds = 0;
  }

  /** Where a ray meets the still water, if that is on the simulated part. */
  under(ray: THREE.Ray): THREE.Vector3 | null {
    const hit = ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), -this.stillLevel()), new THREE.Vector3());
    if (!hit) return null;
    const { x0, z0 } = this.sim.bed;
    const [w, d] = this.sim.size;
    return hit.x > x0 && hit.z > z0 && hit.x < x0 + w && hit.z < z0 + d ? hit : null;
  }

  /** Runs the water for one frame and draws the images its surface needs. Call right before the scene is drawn. */
  frame(dt: number, camera: THREE.PerspectiveCamera, width: number, height: number, timing?: GPUComputePassTimestampWrites): void {
    if (!this.view) return;
    this.step(this.paused ? 0 : Math.min(dt, LONGEST_STEP), timing);
    this.view.render(this.renderer, this.scene, camera, width, height, this.sim.ballCount);
  }

  private step(seconds: number, timing?: GPUComputePassTimestampWrites): void {
    const { setup, sim, view, table, spring, device } = this;
    if (!view) return;
    this.clock += seconds;
    const wanted = setup.spring ? 0 : table.volumeFor(sim.bed.floorY + this.depth);
    const pouring = this.floorFound && !setup.lake && this.poured < wanted - 1e-6;
    if (spring && setup.spring) {
      sim.hoseRate = 0;
      spring.open = this.depth;
      sim.inflow = (spring.openedAt(spring.travel) * setup.spring.shape.litersPerSecond) / 1000;
    } else if (setup.lake) {
      // The river upstream keeps a lake at its level, so it refills all over rather than from a hose.
      sim.hoseRate = setup.source ? SOURCE_RISE : 0;
      this.poured = wanted;
    } else if (pouring && seconds > 0) {
      const full = Math.max(wanted, table.volumeFor(sim.bed.floorY + setup.depth));
      const flow = Math.min((wanted - this.poured) / seconds, full / FILL_SECONDS);
      sim.hoseRate = flow / this.pourArea;
      this.poured += flow * seconds;
    } else {
      sim.hoseRate = 0;
    }
    const level = this.stillLevel();
    sim.targetLevel = level;
    // The water levels out by itself. This only cancels rounding, except while draining.
    this.drainSeconds = Math.max(0, this.drainSeconds - seconds);
    sim.pullUp = pouring || spring ? 0 : setup.lake ? 0.25 : 0.08;
    sim.pullDown = pouring || spring ? 0 : this.drainSeconds > 0 ? 1.2 : setup.source ? 0.25 : 0.08;
    if (this.touchSeconds <= 0) sim.touch[3] = 0;
    else this.touchSeconds -= seconds;

    const { shading } = view;
    shading.level.value = level;
    shading.crest.value = level + (pouring ? 0.6 : 0.3);
    shading.caustics.value = this.caustics ? 1 : 0;
    const from = setup.source?.[1] ?? level + 2.4;
    view.setStream((pouring && !this.paused) || setup.source ? [sim.hose[0], sim.hose[1]] : null, from, setup.source ? level : sim.bed.floorY);

    const encoder = device.createCommandEncoder({ label: 'water-run' });
    sim.encode(encoder, seconds, timing);
    this.moving?.encode(encoder, seconds);
    device.queue.submit([encoder.finish()]);
  }

  dispose(): void {
    this.scene.remove(this.group);
    this.renderer.toneMappingExposure = this.plainExposure;
    (this.scene as BackdropScene).backgroundNode = this.plainBackdrop;
    this.view?.dispose();
    this.view = null;
    this.moving?.dispose();
    (this.sim as WaterSim | undefined)?.dispose();
  }
}
