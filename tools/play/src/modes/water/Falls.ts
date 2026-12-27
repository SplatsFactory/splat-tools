/// <reference types="@webgpu/types" />
import * as THREE from 'three';
import { StorageTexture, type Node, type WebGPURenderer } from 'three/webgpu';
import {
  If,
  clamp,
  cos,
  exp,
  float,
  fract,
  hash,
  ivec2,
  log,
  max,
  min,
  mix,
  sin,
  sqrt,
  texture,
  textureLoad,
  uniform,
  vec2,
  vec3
} from 'three/tsl';
import { OVERFLOW as USUAL_OVERFLOW, columnAt, dropHeight, faceAt, type Spill, type SpillWall } from '@splat-tools/io';
import { uploadStorageBuffer } from '../../runtime/gpuSplatPipeline';
import type { PlacedSplat } from '../../splat/WebGPUSplatMesh';
import type { GaussianSplatScene } from '../../splat/types';
import { appendSplats, type MovingWater } from './movingWater';
import type { WaterSim } from './WaterSim';

/** Splats that fall, and splats of spray at the foot. */
const DROPS = 46_000;
const SPRAY = 1_600;
/** Samples along the edge, and moments remembered. */
const COLUMNS = 512;
const MOMENTS = 512;
const MOMENTS_PER_SECOND = 60;
/** The falls the numbers below were tuned on: how far they drop, and gravity there. */
const TUNED_DROP = 2.155;
const TUNED_GRAVITY = 0.5886;
/** Distance the falling sheet stands off the wall. */
const STANDOFF = 0.03;
/** Seconds one splat travels before it fades out and starts over near where it was. */
const TRAVEL = 0.55;
const SPRAY_LIFE = 2.6;
/** Texels per splat in the table of where each one falls. */
const PLACES_WIDTH = 512;

const FLOW_WGSL = /* wgsl */ `
struct Params {
  grid: vec4<f32>,    // min x, min z, cell size, cells x
  flow: vec4<f32>,    // usual overflow, how heavily it runs, cells z, unused
  rows: vec4<u32>,    // first row to write, how many, unused, unused
}
@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read> seen: array<vec2<f32>>;
@group(0) @binding(2) var<storage, read> lip: array<vec4<f32>>;  // x and z behind the lip, its height
@group(0) @binding(3) var flow: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(64)
fn read_flow(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= ${COLUMNS}u) { return; }
  let at = lip[id.x];
  let g = clamp((at.xy - P.grid.xy) / P.grid.z - 0.5, vec2<f32>(0.0), vec2<f32>(P.grid.w, P.flow.z) - 1.001);
  let i = vec2<u32>(g);
  let f = fract(g);
  let w = u32(P.grid.w);
  let c = i.y * w + i.x;
  let level = mix(mix(seen[c].x, seen[c + 1u].x, f.x), mix(seen[c + w].x, seen[c + w + 1u].x, f.x), f.y);
  // A weir passes water by the depth over it to the power of 1.5.
  let over = pow(max(0.0, level - at.z) / P.flow.x, 1.5) * P.flow.y;
  for (var k = 0u; k < P.rows.y; k++) {
    textureStore(flow, vec2<u32>(id.x, (P.rows.x + k) % ${MOMENTS}u), vec4<f32>(over, 0.0, 0.0, 1.0));
  }
}
`;

/** Every length and time in a waterfall, set by how far it drops. */
interface Fall {
  readonly gravity: number;
  /** A sheet sliding down a rough wall is fast at first, then held by drag at this speed. */
  readonly fastest: number;
  readonly size: number;
  readonly pace: number;
  readonly drop: number;
}

/**
 * Water going over an edge, drawn with splats so it blends with the scan.
 *
 * What flows over each part of the edge is read from the simulation every frame and remembered. A
 * splat halfway down shows what went over the edge when its water left, so a wave that spills over
 * runs down the wall as a thicker band.
 */
export class Falls implements MovingWater {
  /** The scan with the falling splats added at the end. */
  readonly scene: GaussianSplatScene;
  /** How heavily it runs. 1 is usual. */
  heavy = 1;
  private readonly firstDrop: number;
  private readonly firstSpray: number;
  private readonly clock = uniform(0);
  private readonly history: StorageTexture;
  private readonly historyNode: ReturnType<typeof texture>;
  private readonly places: THREE.DataTexture;
  private readonly device: GPUDevice;
  private readonly pipeline: GPUComputePipeline;
  private readonly group: GPUBindGroup;
  private readonly params: GPUBuffer;
  private readonly lip: GPUBuffer;
  private readonly fall: Fall;
  private readonly sim: WaterSim;
  private written = 0;

  constructor(
    renderer: WebGPURenderer,
    device: GPUDevice,
    sim: WaterSim,
    scan: GaussianSplatScene,
    spill: Spill,
    gravity: number,
    drops = DROPS
  ) {
    this.device = device;
    this.sim = sim;
    const { wall } = spill;
    const drop = Math.max(1e-3, dropHeight(wall));
    this.fall = {
      gravity,
      fastest: Math.sqrt(gravity * drop * (1.25 / TUNED_DROP)),
      size: drop / TUNED_DROP,
      pace: Math.sqrt((drop / gravity) * (TUNED_GRAVITY / TUNED_DROP)),
      drop
    };
    const dropCount = Math.max(4_000, Math.round(drops));
    const sprayCount = Math.max(400, Math.round((SPRAY * dropCount) / DROPS));
    this.firstDrop = scan.count;
    this.firstSpray = scan.count + dropCount;
    const { scene, places } = withFallingSplats(scan, wall, this.fall, dropCount, sprayCount);
    this.scene = scene;
    this.places = new THREE.DataTexture(places, PLACES_WIDTH, places.length / 4 / PLACES_WIDTH, THREE.RGBAFormat, THREE.FloatType);
    this.places.name = 'falls-places';
    this.places.needsUpdate = true;

    this.history = new StorageTexture(COLUMNS, MOMENTS);
    this.history.name = 'falls-history';
    this.history.format = THREE.RGBAFormat;
    this.history.type = THREE.HalfFloatType;
    this.history.minFilter = THREE.LinearFilter;
    this.history.magFilter = THREE.LinearFilter;
    this.history.wrapT = THREE.RepeatWrapping;
    this.history.generateMipmaps = false;
    renderer.initTexture(this.history);
    this.historyNode = texture(this.history);
    const backend = renderer.backend as unknown as { get: (o: unknown) => { texture?: GPUTexture } };
    const target = backend.get(this.history).texture;
    if (!target) throw new Error('Failed to allocate the falls texture.');

    const lip = new Float32Array(COLUMNS * 4);
    for (let k = 0; k < COLUMNS; k++) {
      const c = columnAt(wall, ((k + 0.5) / COLUMNS) * wall.length);
      const back = sim.bed.dx * 5;
      lip.set([wall.lip[c * 3] - wall.out[c * 2] * back, wall.lip[c * 3 + 2] - wall.out[c * 2 + 1] * back, wall.lip[c * 3 + 1]], k * 4);
    }
    this.lip = uploadStorageBuffer(device, 'falls-lip', lip);
    this.params = device.createBuffer({
      label: 'falls-params',
      size: 48,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.pipeline = device.createComputePipeline({
      label: 'falls-flow',
      layout: 'auto',
      compute: { module: device.createShaderModule({ label: 'falls-flow', code: FLOW_WGSL }), entryPoint: 'read_flow' }
    });
    this.group = device.createBindGroup({
      layout: this.pipeline.getBindGroupLayout(0),
      entries: [this.params, sim.seen, this.lip, target.createView()].map((r, binding) => ({
        binding,
        resource: r instanceof GPUBuffer ? { buffer: r } : r
      }))
    });
  }

  /** Records what is going over the edge now. */
  encode(encoder: GPUCommandEncoder, seconds: number): void {
    this.clock.value += seconds;
    const now = Math.floor(this.clock.value * MOMENTS_PER_SECOND);
    const rows = this.written === 0 ? MOMENTS : Math.min(MOMENTS, now - this.written + 1);
    const { bed } = this.sim;
    const data = new ArrayBuffer(48);
    new Float32Array(data).set([bed.x0, bed.z0, bed.dx, bed.nx, this.fall.drop * USUAL_OVERFLOW, this.heavy, bed.nz, 0]);
    new Uint32Array(data).set([(now - rows + 1 + MOMENTS * 2) % MOMENTS, rows, 0, 0], 8);
    this.device.queue.writeBuffer(this.params, 0, data);
    const pass = encoder.beginComputePass({ label: 'falls' });
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, this.group);
    pass.dispatchWorkgroups(COLUMNS / 64);
    pass.end();
    this.written = now;
  }

  /** Moves the falling splats. Every other splat stays where it is. */
  place(splat: PlacedSplat): PlacedSplat {
    const { gravity: g, fastest: vt, size, pace } = this.fall;
    const { index } = splat;
    const center = splat.center.toVar();
    const opacity = splat.opacity.toVar();
    const clock = this.clock;
    If(index.greaterThanEqual(this.firstDrop), () => {
      const seed = hash(index);
      const texel = index.sub(this.firstDrop).mul(2);
      const read = (k: number) => textureLoad(this.places, ivec2(texel.add(k).mod(PLACES_WIDTH), texel.add(k).div(PLACES_WIDTH)));
      const lip = read(0).toVar();
      const wall = read(1).toVar();
      const out = lip.zw;
      const along = wall.x;
      const usual = wall.y;
      const top = center.y.add(usual).toVar();
      const flowAt = (ago: Node<'float'>) => {
        const row = clock.sub(ago).mul(MOMENTS_PER_SECOND).add(0.5).div(MOMENTS);
        return (this.historyNode.sample(vec2(along, row)).level(float(0)) as unknown as Node<'vec4'>).x;
      };
      // Seconds since this water left the edge, from how far down it is: h = vt²/g · ln cosh(g t / vt).
      const secondsTo = (h: Node<'float'>) => {
        const c = exp(max(h, float(0)).mul(g / (vt * vt))).toVar();
        return log(c.add(sqrt(max(c.mul(c).sub(1), float(0))))).mul(vt / g);
      };
      const dropAt = (t: Node<'float'>) => {
        const e = exp(t.mul(g / vt)).toVar();
        return log(e.add(float(1).div(e)).mul(0.5)).mul((vt * vt) / g);
      };
      If(index.lessThan(this.firstSpray), () => {
        const life = fract(clock.div(TRAVEL * pace).add(seed)).toVar();
        const age = secondsTo(usual).add(life.sub(0.5).mul(TRAVEL * pace)).toVar();
        const h = dropAt(max(age, float(0))).toVar();
        const flow = flowAt(age).toVar();
        // More water stands further off the wall.
        const off = min(h.mul(1.4), float(STANDOFF * size)).add(min(flow, float(3)).mul(min(h.mul(0.1), float(0.008 * size))));
        const away = max(float(0), wall.z.add(h.sub(usual).mul(wall.w))).add(off);
        center.assign(vec3(lip.x.add(out.x.mul(away)), top.sub(h), lip.y.add(out.y.mul(away))));
        // A thin overflow leaves gaps: each splat needs its own share of water before it shows.
        const share = clamp(flow.mul(1.5).sub(hash(index.add(77)).mul(1.1)), 0, 1);
        // Bunched water: the same strand stays bunched all the way down.
        const strand = sin(along.mul(210)).mul(sin(along.mul(83).add(2))).mul(0.5).add(0.5);
        // Clear and stringy where it leaves the edge, white once it has air in it.
        const white = clamp(h.mul(1.1 / size).add(0.12), 0, 1).toVar();
        const pulse = sin(clock.sub(age).mul(7 / pace).add(along.mul(140))).mul(0.18).add(0.85);
        opacity.mulAssign(share.mul(mix(strand.mul(0.75), strand.mul(0.45).add(0.62), white)).mul(pulse).mul(sin(life.mul(Math.PI))).mul(age.greaterThan(0).select(float(1), float(0))));
      }).Else(() => {
        const life = fract(clock.div(SPRAY_LIFE * pace).add(seed)).toVar();
        const flow = flowAt(secondsTo(usual));
        const drift = hash(index.add(31)).sub(0.5);
        const sway = life.mul(0.08 * size);
        const forward = life.mul(0.32 * size);
        center.addAssign(
          vec3(
            out.x.mul(forward).add(cos(seed.mul(40)).mul(sway)),
            life.mul(float(0.16).add(drift.mul(0.2))).mul(size),
            out.y.mul(forward).add(sin(seed.mul(40)).mul(sway))
          )
        );
        opacity.mulAssign(clamp(flow, 0, 1.6).mul(sin(life.mul(Math.PI))));
      });
    });
    return { index, center, opacity };
  }

  dispose(): void {
    this.history.dispose();
    this.places.dispose();
    this.params.destroy();
    this.lip.destroy();
  }
}

/**
 * Adds splats spread over the wall, streaked along the way water runs, and spray at its foot. `places`
 * says where each one falls, in two texels: the lip and the way out, then how far along the edge, how
 * far down, how far out the wall is there and how it leans.
 */
function withFallingSplats(
  scan: GaussianSplatScene,
  wall: SpillWall,
  { size, drop: tallest }: Fall,
  drops = DROPS,
  sprayTotal = SPRAY
): { scene: GaussianSplatScene; places: Float32Array } {
  let seed = 7;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const lean = new THREE.Quaternion();
  const turn = new THREE.Quaternion();
  const X = new THREE.Vector3(1, 0, 0);
  const Y = new THREE.Vector3(0, 1, 0);
  const total = drops + sprayTotal;
  const places = new Float32Array(Math.ceil((total * 2) / PLACES_WIDTH) * PLACES_WIDTH * 4);
  const scene = appendSplats(scan, total, (k) => {
    const spray = k >= drops;
    let share = 0;
    let column = 0;
    let height = 0;
    let drop = 0;
    // Even cover per area of wall, not per length of edge: short stretches get fewer.
    do {
      share = random();
      column = columnAt(wall, share * wall.length);
      height = wall.lip[column * 3 + 1] - wall.foot[column];
      drop = random() * tallest * 1.04;
    } while (drop > height);
    if (spray) drop = Math.max(0, height - 0.02 * size);
    const [ox, oz] = [wall.out[column * 2], wall.out[column * 2 + 1]];
    const [x, y, z] = [wall.lip[column * 3], wall.lip[column * 3 + 1], wall.lip[column * 3 + 2]];
    const face = faceAt(wall, column, drop);
    const near = tallest * 0.06;
    const above = Math.max(0, drop - near);
    const slope = (faceAt(wall, column, drop + near) - faceAt(wall, column, above)) / (drop + near - above);
    places.set([x, z, ox, oz, share, drop, face, slope], k * 8);
    const away = face + STANDOFF * size;
    const position = [x + ox * away, y - drop, z + oz * away];
    lean.setFromAxisAngle(X, -Math.atan(slope));
    turn.setFromAxisAngle(Y, Math.atan2(ox, oz)).multiply(lean);
    const rotation = [turn.x, turn.y, turn.z, turn.w];
    if (spray) {
      const puff = (0.05 + random() * 0.07) * size;
      return { position, rotation, scale: [puff, puff, puff], color: [0.93, 0.96, 0.98], opacity: 0.07 };
    }
    // Streaks stretch as the water speeds up.
    const run = Math.min(1, drop / (0.7 * size));
    const scale = [0.0035 + random() * 0.009, 0.03 + run * (0.04 + random() * 0.07), 0.004].map((v) => v * size);
    const white = 0.74 + random() * 0.26;
    return { position, rotation, scale, color: [white * 0.96, white * 0.985, white], opacity: 0.3 + random() * 0.4 };
  });
  return { scene, places };
}
