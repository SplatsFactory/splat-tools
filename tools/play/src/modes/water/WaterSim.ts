/// <reference types="@webgpu/types" />
import * as THREE from 'three';
import { StorageInstancedBufferAttribute, StorageTexture, type WebGPURenderer } from 'three/webgpu';
import { getOrCreateStorageInstancedGpuBuffer, uploadStorageBuffer } from '../../runtime/gpuSplatPipeline';
import type { BedMap } from './bedMap';
import {
  BALL_FLOATS,
  MAX_BALLS,
  WATER_BALLS_WGSL,
  WATER_CAUSTICS_WGSL,
  WATER_MOVE_WGSL,
  WATER_PARAMS_BYTES,
  WATER_PUBLISH_WGSL,
  WATER_STEP_WGSL,
  WAVE_HEAP
} from './waterWgsl';

export type BallKind = 'beach' | 'buoy' | 'steel';

/** Radius in meters and density relative to water. */
export const BALL_KINDS: Record<BallKind, { index: number; radius: number; density: number }> = {
  beach: { index: 0, radius: 0.17, density: 0.08 },
  buoy: { index: 1, radius: 0.11, density: 0.45 },
  steel: { index: 2, radius: 0.09, density: 6.5 }
};

/** Only this much of the depth carries waves, which keeps ripples at a natural walking pace. */
const WAVE_LAYER = 0.16;
export const GRAVITY = 9.81;
const MAX_SUBSTEPS = 8;

/** Cells the fastest wave crosses in a second, with some room to spare. */
function pace(cell: number, heaped: boolean, gravity: number): number {
  // Water that a hose or a ball heaps up moves in a thicker, faster layer.
  const speed = Math.sqrt(gravity * (heaped ? WAVE_LAYER + WAVE_HEAP : WAVE_LAYER)) + (heaped ? 1.2 : 0.6);
  return (speed * Math.SQRT2 * 1.15) / cell;
}

/** Substeps needed so the fastest wave crosses less than a cell in each one. */
export function substepsFor(seconds: number, cell: number, heaped = false, gravity = GRAVITY): number {
  return Math.min(MAX_SUBSTEPS, Math.max(1, Math.ceil(seconds * pace(cell, heaped, gravity))));
}

/** The most time one frame can move water by. Past it waves would skip cells and shoot up. */
export const longestFrame = (cell: number, heaped = false, gravity = GRAVITY): number => MAX_SUBSTEPS / pace(cell, heaped, gravity);

/** The smallest cells that keep up with the clock at 30 frames a second. */
export const smallestCell = (gravity: number): number => pace(1, true, gravity) / (30 * MAX_SUBSTEPS);

export interface WaterSimOptions {
  /** Texels along the longer side of the caustics map. */
  causticTexels?: number;
  /** Meters per second squared. A scene drawn smaller than life needs less, or its water moves like a toy's. */
  gravity?: number;
  /** Meters along the border where waves run out instead of bouncing back, for a lake wider than the grid. */
  openBorder?: number;
  /** Strength of the breeze drawn on the surface. */
  breeze?: number;
  /** Size of the balls relative to life. */
  ballScale?: number;
}

/** Owns the water's GPU buffers and advances them once per frame. */
export class WaterSim {
  /** Surface height, wet or dry, and slope along x and z. */
  readonly surfaceMap: StorageTexture;
  /** Light reaching the bed (1 = unchanged) and bed height. */
  readonly causticMap: StorageTexture;
  readonly ballAttribute: StorageInstancedBufferAttribute;
  readonly bed: BedMap;
  /** Surface height and whether it is wet, per cell. */
  readonly seen: GPUBuffer;
  ballCount = 0;
  /** Trace sunlight onto the bed. Off where the water is too murky to see it. */
  lightsBed = true;
  /** Run caustic photon tracing every Nth frame (1 = every frame). */
  causticEvery = 1;

  // Set from outside, read each step.
  targetLevel: number;
  /** Depth added per second under the hose; 0 is off. */
  hoseRate = 0;
  hose: [number, number, number] = [0, 0, 0.4];
  /** Cubic meters per second arriving where the bed's `feed` says. */
  inflow = 0;
  pullUp = 0;
  pullDown = 0;
  touch: [number, number, number, number] = [0, 0, 0.1, 0];
  readonly sun = new THREE.Vector3(0.4, 0.8, 0.3).normalize();

  private readonly device: GPUDevice;
  private readonly params = new ArrayBuffer(WATER_PARAMS_BYTES);
  private readonly paramsF32 = new Float32Array(this.params);
  private readonly paramsU32 = new Uint32Array(this.params);
  private readonly paramsBuffer: GPUBuffer;
  private readonly owned: GPUBuffer[] = [];
  private readonly depth: [GPUBuffer, GPUBuffer];
  private readonly landed: GPUBuffer;
  private readonly balls: GPUBuffer;
  private readonly ballsBefore: GPUBuffer;
  private readonly causticSize: [number, number];
  private readonly photonCount: [number, number];
  private readonly photonSpacing: number;
  private readonly texel: number;
  private readonly margin = 0.5;
  /** Which of the two depth buffers is current. */
  private front = 0;
  private breezeClock = 0;
  private causticFrame = 0;
  private resolvedLevel = NaN;
  private readonly gravity: number;
  private readonly openCells: number;
  private readonly breeze: number;
  private readonly ballScale: number;
  private readonly stages: Record<string, { pipeline: GPUComputePipeline; groups: GPUBindGroup[] }>;
  private disposed = false;

  constructor(renderer: WebGPURenderer, device: GPUDevice, bed: BedMap, options: WaterSimOptions = {}) {
    this.device = device;
    this.bed = bed;
    this.targetLevel = bed.floorY;
    this.gravity = options.gravity ?? GRAVITY;
    this.openCells = (options.openBorder ?? 0) / bed.dx;
    this.breeze = options.breeze ?? 1;
    this.ballScale = options.ballScale ?? 1;
    const { nx, nz, dx } = bed;
    const cells = nx * nz;

    this.texel = (Math.max(nx, nz) * dx) / (options.causticTexels ?? 640);
    this.causticSize = [Math.ceil((nx * dx) / this.texel), Math.ceil((nz * dx) / this.texel)];
    this.photonSpacing = this.texel / 2;
    this.photonCount = [
      Math.ceil((nx * dx + this.margin * 2) / this.photonSpacing),
      Math.ceil((nz * dx + this.margin * 2) / this.photonSpacing)
    ];

    const makeMap = (w: number, h: number, name: string): { map: StorageTexture; view: GPUTextureView } => {
      const map = new StorageTexture(w, h);
      map.name = name;
      map.format = THREE.RGBAFormat;
      map.type = THREE.HalfFloatType;
      map.minFilter = THREE.LinearFilter;
      map.magFilter = THREE.LinearFilter;
      map.generateMipmaps = false;
      renderer.initTexture(map);
      const backend = renderer.backend as unknown as { get: (o: unknown) => { texture?: GPUTexture } };
      const texture = backend.get(map).texture;
      if (!texture) throw new Error(`Failed to allocate the ${name} texture.`);
      return { map, view: texture.createView() };
    };
    const surface = makeMap(nx, nz, 'water-surface');
    const caustics = makeMap(this.causticSize[0], this.causticSize[1], 'water-caustics');
    this.surfaceMap = surface.map;
    this.causticMap = caustics.map;

    const bedData = new Float32Array(cells * 4);
    for (let i = 0; i < cells; i++) {
      bedData[i * 4] = bed.bed[i];
      bedData[i * 4 + 1] = bed.sink?.[i] ? -1 : bed.solid[i];
      bedData[i * 4 + 2] = bed.rim[i];
      bedData[i * 4 + 3] = bed.feed?.[i] ?? 0;
    }
    const own = (buffer: GPUBuffer) => {
      this.owned.push(buffer);
      return buffer;
    };
    const storage = (label: string, bytes: number, usage = 0) =>
      own(device.createBuffer({ label, size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | usage }));
    const bedBuffer = own(uploadStorageBuffer(device, 'water-bed', bedData));
    // Light in a pool goes by its floor, also where the water has a wall.
    const { under } = bed;
    const litBuffer = under ? own(uploadStorageBuffer(device, 'water-bed', bedData.map((v, i) => (i % 4 === 0 ? under[i / 4] : v)))) : bedBuffer;
    this.depth = [
      storage('water-depth-a', cells * 4, GPUBufferUsage.COPY_SRC),
      storage('water-depth-b', cells * 4, GPUBufferUsage.COPY_SRC)
    ];
    const vel = storage('water-velocity', cells * 8);
    const aux = storage('water-aux', cells * 8);
    const pushed = storage('water-pushed', cells * 4);
    const seen = storage('water-seen', cells * 8);
    this.seen = seen;
    const fresh = storage('water-fresh', cells * 8);
    this.landed = storage('water-landed', this.causticSize[0] * this.causticSize[1] * 4);
    this.ballsBefore = storage('water-balls-before', MAX_BALLS * BALL_FLOATS * 4);
    this.ballAttribute = new StorageInstancedBufferAttribute(new Float32Array(MAX_BALLS * BALL_FLOATS), 4);
    this.balls = getOrCreateStorageInstancedGpuBuffer(renderer, this.ballAttribute);
    this.paramsBuffer = own(
      device.createBuffer({
        label: 'water-params',
        size: WATER_PARAMS_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      })
    );

    const module = (label: string, code: string) => device.createShaderModule({ label, code });
    const step = module('water-step', WATER_STEP_WGSL);
    const move = module('water-move', WATER_MOVE_WGSL);
    const float = module('water-balls', WATER_BALLS_WGSL);
    const publish = module('water-publish', WATER_PUBLISH_WGSL);
    const light = module('water-caustics', WATER_CAUSTICS_WGSL);
    const sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });

    const S = GPUShaderStage.COMPUTE;
    type Kind = 'ro' | 'rw' | 'tex' | 'sampler' | 'out';
    const layoutOf = (kinds: Kind[]) =>
      device.createBindGroupLayout({
        entries: [
          { binding: 0, visibility: S, buffer: { type: 'uniform' } },
          ...kinds.map((kind, i): GPUBindGroupLayoutEntry => {
            const base = { binding: i + 1, visibility: S };
            if (kind === 'tex') return { ...base, texture: { sampleType: 'float' } };
            if (kind === 'sampler') return { ...base, sampler: { type: 'filtering' } };
            if (kind === 'out') return { ...base, storageTexture: { access: 'write-only', format: 'rgba16float' } };
            return { ...base, buffer: { type: kind === 'ro' ? 'read-only-storage' : 'storage' } };
          })
        ]
      });
    type Resource = GPUBuffer | GPUTextureView | GPUSampler;
    const group = (layout: GPUBindGroupLayout, resources: Resource[]) =>
      device.createBindGroup({
        layout,
        entries: [this.paramsBuffer, ...resources].map((r, binding) => ({
          binding,
          resource: r instanceof GPUBuffer ? { buffer: r } : r
        }))
      });
    const stage = (
      shader: GPUShaderModule,
      entryPoint: string,
      layout: GPUBindGroupLayout,
      groups: GPUBindGroup[]
    ) => ({
      pipeline: device.createComputePipeline({
        label: `water-${entryPoint}`,
        layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
        compute: { module: shader, entryPoint }
      }),
      groups
    });

    // Groups come in pairs, one for each current depth buffer.
    const both = (layout: GPUBindGroupLayout, list: (now: GPUBuffer, then: GPUBuffer) => Resource[]) => [
      group(layout, list(this.depth[0], this.depth[1])),
      group(layout, list(this.depth[1], this.depth[0]))
    ];
    const stepLayout = layoutOf(['ro', 'rw', 'rw', 'rw', 'rw', 'ro', 'ro']);
    const stepGroups = both(stepLayout, (now) => [bedBuffer, now, vel, aux, pushed, seen, this.balls]);
    const moveLayout = layoutOf(['ro', 'ro', 'ro', 'rw', 'ro', 'rw']);
    const ballLayout = layoutOf(['ro', 'ro', 'ro', 'ro', 'rw']);
    const publishLayout = layoutOf(['ro', 'ro', 'ro', 'rw', 'rw', 'out']);
    const publishGroups = both(publishLayout, (now) => [bedBuffer, now, pushed, seen, fresh, surface.view]);
    const lightLayout = layoutOf(['ro', 'rw', 'ro', 'tex', 'sampler', 'out']);
    const lightGroups = [
      group(lightLayout, [litBuffer, this.landed, this.balls, surface.view, sampler, caustics.view])
    ];
    this.stages = {
      displace: stage(step, 'displace', stepLayout, stepGroups),
      accelerate: stage(step, 'accelerate', stepLayout, stepGroups),
      limit: stage(step, 'limit', stepLayout, stepGroups),
      move: stage(
        move,
        'move_water',
        moveLayout,
        both(moveLayout, (now, then) => [bedBuffer, now, vel, aux, pushed, then])
      ),
      balls: stage(float, 'float_balls', ballLayout, [
        group(ballLayout, [bedBuffer, seen, vel, this.ballsBefore, this.balls])
      ]),
      extend: stage(publish, 'extend_surface', publishLayout, publishGroups),
      publish: stage(publish, 'publish', publishLayout, publishGroups),
      photons: stage(light, 'photons', lightLayout, lightGroups),
      resolve: stage(light, 'resolve', lightLayout, lightGroups)
    };
  }

  /** Width and depth of the water area in meters. */
  get size(): [number, number] {
    return [this.bed.nx * this.bed.dx, this.bed.nz * this.bed.dx];
  }

  /** Puts a ball in slot `ballCount`, or replaces the oldest when full. */
  addBall(kind: BallKind, position: readonly [number, number, number], slot?: number): number {
    const spec = BALL_KINDS[kind];
    const at = slot ?? Math.min(this.ballCount, MAX_BALLS - 1);
    const data = new Float32Array(BALL_FLOATS);
    data.set([position[0], position[1], position[2], spec.radius * this.ballScale], 0);
    data.set([0, 0, 0, spec.density], 4);
    data.set([0.18, 0.1, 0.05, 0.977], 8);
    data[12] = spec.index;
    this.device.queue.writeBuffer(this.balls, at * BALL_FLOATS * 4, data);
    this.ballCount = Math.max(this.ballCount, at + 1);
    return at;
  }

  clear(): void {
    this.ballCount = 0;
    this.resolvedLevel = NaN;
    this.causticFrame = 0;
    const encoder = this.device.createCommandEncoder({ label: 'water-clear' });
    for (const buffer of this.owned) {
      if (buffer !== this.paramsBuffer && buffer.label !== 'water-bed') encoder.clearBuffer(buffer);
    }
    this.device.queue.submit([encoder.finish()]);
  }

  /** Starts with the water already standing at `level`, instead of dry. */
  fill(level: number): void {
    this.clear();
    const { bed, sink } = this.bed;
    const depth = bed.map((h, i) => (sink?.[i] ? 0 : Math.max(0, level - h)));
    this.device.queue.writeBuffer(this.depth[this.front], 0, depth);
  }

  /** Encodes one frame. `wanted` seconds of 0 redraws the maps without moving anything. */
  encode(encoder: GPUCommandEncoder, wanted: number, timing?: GPUComputePassTimestampWrites): void {
    if (this.disposed) return;
    const { nx, nz, x0, z0, dx, floorY } = this.bed;
    const heaped = this.hoseRate > 0 || this.ballCount > 0;
    const seconds = Math.min(wanted, longestFrame(dx, heaped, this.gravity));
    const substeps = seconds > 0 ? substepsFor(seconds, dx, heaped, this.gravity) : 0;
    const u = this.paramsU32;
    const f = this.paramsF32;
    u.set([nx, nz, this.ballCount, 0], 0);
    f.set([x0, z0, dx, substeps > 0 ? seconds / substeps : 0], 4);
    f.set([this.gravity, WAVE_LAYER, 0.12, 0.0016], 8);
    f.set([this.hose[0], this.hose[1], this.hose[2], this.hoseRate], 12);
    f.set([Math.max(floorY, this.targetLevel), this.pullUp, this.pullDown, seconds], 16);
    f.set(this.touch, 20);
    f.set([this.sun.x, this.sun.y, this.sun.z, floorY], 24);
    u.set([this.causticSize[0], this.causticSize[1], this.photonCount[0], this.photonCount[1]], 28);
    this.breezeClock += seconds;
    f.set([this.texel, this.photonSpacing, this.margin, this.breezeClock], 32);
    f.set([this.openCells, this.breeze, this.inflow, this.bed.feed || this.bed.under ? 1 : 0], 36);
    f.set([this.bed.under ? 1 : 0, this.bed.coping ?? 0], 40);
    this.device.queue.writeBuffer(this.paramsBuffer, 0, this.params);

    if (seconds > 0 && this.ballCount > 0) {
      encoder.copyBufferToBuffer(this.balls, 0, this.ballsBefore, 0, MAX_BALLS * BALL_FLOATS * 4);
    }
    const levelNow = Math.max(floorY, this.targetLevel);
    const runCaustics =
      this.lightsBed && (this.causticFrame === 0 || this.causticFrame % Math.max(1, this.causticEvery) === 0);
    const runResolve = runCaustics || !(Math.abs(levelNow - this.resolvedLevel) <= 1e-4);
    if (this.lightsBed) this.causticFrame++;
    if (runCaustics) encoder.clearBuffer(this.landed);

    const pass = encoder.beginComputePass({ label: 'water', timestampWrites: timing });
    const run = (name: string, w: number, h: number) => {
      const { pipeline, groups } = this.stages[name];
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, groups[this.front % groups.length]);
      pass.dispatchWorkgroups(w, h);
    };
    const gx = Math.ceil(nx / 8);
    const gz = Math.ceil(nz / 8);
    if (substeps > 0) {
      run('displace', gx, gz);
      for (let k = 0; k < substeps; k++) {
        run('accelerate', gx, gz);
        run('limit', gx, gz);
        run('move', gx, gz);
        this.front = 1 - this.front;
      }
      if (this.ballCount > 0) run('balls', this.ballCount, 1);
    }
    run('extend', gx, gz);
    run('publish', gx, gz);
    if (runCaustics) run('photons', Math.ceil(this.photonCount[0] / 8), Math.ceil(this.photonCount[1] / 8));
    if (runResolve) {
      run('resolve', Math.ceil(this.causticSize[0] / 8), Math.ceil(this.causticSize[1] / 8));
      this.resolvedLevel = levelNow;
    }
    pass.end();
  }

  /** Reads the water back for checks: cubic meters held, how high it stands, and where the balls are. */
  async measure(): Promise<{ volume: number; deepest: number; highest: number; finite: boolean; balls: number[][] }> {
    const { nx, nz, dx } = this.bed;
    const depthBytes = nx * nz * 4;
    const ballBytes = MAX_BALLS * BALL_FLOATS * 4;
    const readback = this.device.createBuffer({
      label: 'water-readback',
      size: depthBytes + ballBytes,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });
    const encoder = this.device.createCommandEncoder();
    encoder.copyBufferToBuffer(this.depth[this.front], 0, readback, 0, depthBytes);
    encoder.copyBufferToBuffer(this.balls, 0, readback, depthBytes, ballBytes);
    this.device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const data = new Float32Array(readback.getMappedRange().slice(0));
    readback.destroy();
    let sum = 0;
    let deepest = 0;
    let highest = -Infinity;
    let finite = true;
    for (let i = 0; i < nx * nz; i++) {
      if (!Number.isFinite(data[i])) finite = false;
      sum += data[i];
      deepest = Math.max(deepest, data[i]);
      if (data[i] > 0.002) highest = Math.max(highest, this.bed.bed[i] + data[i]);
    }
    const balls: number[][] = [];
    for (let b = 0; b < this.ballCount; b++) {
      const o = nx * nz + b * BALL_FLOATS;
      balls.push(Array.from(data.subarray(o, o + 8)));
    }
    return { volume: sum * dx * dx, deepest, highest, finite, balls };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const buffer of this.owned) buffer.destroy();
    this.surfaceMap.dispose();
    this.causticMap.dispose();
  }
}
