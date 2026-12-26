/// <reference types="@webgpu/types" />
import * as THREE from 'three';
import { StorageTexture, type Node, type WebGPURenderer } from 'three/webgpu';
import {
  If,
  atan,
  clamp,
  cos,
  exp,
  float,
  fract,
  hash,
  length,
  log,
  max,
  min,
  mix,
  sin,
  sqrt,
  texture,
  uniform,
  vec2,
  vec3
} from 'three/tsl';
import { uploadStorageBuffer } from '../../runtime/gpuSplatPipeline';
import type { PlacedSplat } from '../../splat/WebGPUSplatMesh';
import type { GaussianSplatScene } from '../../splat/types';
import { crestAt, faceRadius, footAt, type Crest } from './shoreBed';
import type { WaterSim } from './WaterSim';

/** Splats that fall, and splats of spray at the foot. */
const DROPS = 46_000;
const SPRAY = 1_600;
/** Samples along the crest, and moments remembered. */
const COLUMNS = 512;
const MOMENTS = 512;
const MOMENTS_PER_SECOND = 60;
/** Distance the falling sheet stands off the wall. */
const STANDOFF = 0.03;
/** Seconds one splat travels before it fades out and starts over near where it was. */
const TRAVEL = 0.55;
const SPRAY_LIFE = 2.6;

const FLOW_WGSL = /* wgsl */ `
struct Params {
  grid: vec4<f32>,    // min x, min z, cell size, cells x
  arch: vec4<f32>,    // center x, z, radius to read at, cells z
  span: vec4<f32>,    // first angle, last angle, usual overflow, unused
  rows: vec4<u32>,    // first row to write, how many, unused, unused
}
@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read> seen: array<vec2<f32>>;
@group(0) @binding(2) var<storage, read> lip: array<f32>;
@group(0) @binding(3) var flow: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(64)
fn read_flow(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= ${COLUMNS}u) { return; }
  let angle = mix(P.span.x, P.span.y, (f32(id.x) + 0.5) / ${COLUMNS}.0);
  let p = P.arch.xy + vec2<f32>(sin(angle), -cos(angle)) * P.arch.z;
  let g = clamp((p - P.grid.xy) / P.grid.z - 0.5, vec2<f32>(0.0), vec2<f32>(P.grid.w, P.arch.w) - 1.001);
  let i = vec2<u32>(g);
  let f = fract(g);
  let w = u32(P.grid.w);
  let c = i.y * w + i.x;
  let level = mix(mix(seen[c].x, seen[c + 1u].x, f.x), mix(seen[c + w].x, seen[c + w + 1u].x, f.x), f.y);
  // A weir passes water by the depth over it to the power of 1.5.
  let over = pow(max(0.0, level - lip[id.x]) / P.span.z, 1.5);
  for (var k = 0u; k < P.rows.y; k++) {
    textureStore(flow, vec2<u32>(id.x, (P.rows.x + k) % ${MOMENTS}u), vec4<f32>(over, 0.0, 0.0, 1.0));
  }
}
`;

/** Speed of a sheet of water sliding down a rough wall: fast at first, then held by drag. */
interface Fall {
  readonly gravity: number;
  readonly fastest: number;
}

/**
 * Water going over a dam, drawn with splats so it blends with the scan.
 *
 * What flows over each part of the crest is read from the simulation every frame and remembered. A
 * splat halfway down shows what went over the crest when its water left, so a wave that spills over
 * runs down the wall as a thicker band.
 */
export class Falls {
  /** The scan with the falling splats added at the end. */
  readonly scene: GaussianSplatScene;
  private readonly firstDrop: number;
  private readonly firstSpray: number;
  private readonly clock = uniform(0);
  private readonly history: StorageTexture;
  private readonly historyNode: ReturnType<typeof texture>;
  private readonly device: GPUDevice;
  private readonly pipeline: GPUComputePipeline;
  private readonly group: GPUBindGroup;
  private readonly params: GPUBuffer;
  private readonly lip: GPUBuffer;
  private readonly crest: Crest;
  private readonly fall: Fall;
  private readonly sim: WaterSim;
  private written = 0;

  constructor(renderer: WebGPURenderer, device: GPUDevice, sim: WaterSim, scan: GaussianSplatScene, crest: Crest, gravity: number) {
    this.device = device;
    this.crest = crest;
    this.sim = sim;
    this.fall = { gravity, fastest: Math.sqrt(gravity * 1.25) };
    this.firstDrop = scan.count;
    this.firstSpray = scan.count + DROPS;
    this.scene = withFallingSplats(scan, crest);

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

    const lip = new Float32Array(COLUMNS);
    for (let k = 0; k < COLUMNS; k++) lip[k] = crestAt(crest, crest.from + ((k + 0.5) / COLUMNS) * (crest.to - crest.from));
    this.lip = uploadStorageBuffer(device, 'falls-lip', lip);
    this.params = device.createBuffer({
      label: 'falls-params',
      size: 64,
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

  /** Records what is going over the crest now. */
  encode(encoder: GPUCommandEncoder, seconds: number): void {
    this.clock.value += seconds;
    const now = Math.floor(this.clock.value * MOMENTS_PER_SECOND);
    const rows = this.written === 0 ? MOMENTS : Math.min(MOMENTS, now - this.written + 1);
    const { bed } = this.sim;
    const { crest } = this;
    const data = new ArrayBuffer(64);
    const rad = Math.PI / 180;
    new Float32Array(data).set([
      bed.x0, bed.z0, bed.dx, bed.nx,
      crest.center[0], crest.center[1], crest.radius + bed.dx * 5, bed.nz,
      crest.from * rad, crest.to * rad, 0.045, 0
    ]);
    new Uint32Array(data).set([(now - rows + 1 + MOMENTS * 2) % MOMENTS, rows, 0, 0], 12);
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
    const { crest, fall } = this;
    const { index } = splat;
    const center = splat.center.toVar();
    const opacity = splat.opacity.toVar();
    const clock = this.clock;
    const rad = Math.PI / 180;
    If(index.greaterThanEqual(this.firstDrop), () => {
      const seed = hash(index);
      const from = vec2(crest.center[0], crest.center[1]);
      const flat = center.xz.sub(from).toVar();
      const out = flat.div(max(length(flat), float(1e-4))).toVar();
      const angle = atan(out.x, out.y.negate());
      const along = angle.sub(crest.from * rad).div((crest.to - crest.from) * rad).toVar();
      const flowAt = (ago: Node<'float'>) => {
        const row = clock.sub(ago).mul(MOMENTS_PER_SECOND).add(0.5).div(MOMENTS);
        return (this.historyNode.sample(vec2(along, row)).level(float(0)) as unknown as Node<'vec4'>).x;
      };
      const g = fall.gravity;
      const vt = fall.fastest;
      // Seconds since this water left the crest, from how far down it is: h = vt²/g · ln cosh(g t / vt).
      const secondsTo = (h: Node<'float'>) => {
        const c = exp(max(h, float(0)).mul(g / (vt * vt))).toVar();
        return log(c.add(sqrt(max(c.mul(c).sub(1), float(0))))).mul(vt / g);
      };
      const dropAt = (t: Node<'float'>) => {
        const e = exp(t.mul(g / vt)).toVar();
        return log(e.add(float(1).div(e)).mul(0.5)).mul((vt * vt) / g);
      };
      If(index.lessThan(this.firstSpray), () => {
        const life = fract(clock.div(TRAVEL).add(seed)).toVar();
        const age = secondsTo(float(crest.y).sub(center.y)).add(life.sub(0.5).mul(TRAVEL)).toVar();
        const h = dropAt(max(age, float(0))).toVar();
        const flow = flowAt(age).toVar();
        // More water stands further off the wall.
        const off = min(h.mul(1.4), float(STANDOFF)).add(min(flow, float(3)).mul(min(h.mul(0.1), float(0.008))));
        const r = float(crest.radius).sub(h.mul(crest.batter)).sub(off);
        center.assign(vec3(from.x.add(out.x.mul(r)), float(crest.y).sub(h), from.y.add(out.y.mul(r))));
        // A thin overflow leaves gaps: each splat needs its own share of water before it shows.
        const share = clamp(flow.mul(1.5).sub(hash(index.add(77)).mul(1.1)), 0, 1);
        // Bunched water: the same strand stays bunched all the way down.
        const strand = sin(along.mul(210)).mul(sin(along.mul(83).add(2))).mul(0.5).add(0.5);
        // Clear and stringy where it leaves the crest, white once it has air in it.
        const white = clamp(h.mul(1.1).add(0.12), 0, 1).toVar();
        const pulse = sin(clock.sub(age).mul(7).add(along.mul(140))).mul(0.18).add(0.85);
        opacity.mulAssign(share.mul(mix(strand.mul(0.75), strand.mul(0.45).add(0.62), white)).mul(pulse).mul(sin(life.mul(Math.PI))).mul(age.greaterThan(0).select(float(1), float(0))));
      }).Else(() => {
        const life = fract(clock.div(SPRAY_LIFE).add(seed)).toVar();
        const flow = flowAt(secondsTo(float(crest.y).sub(center.y)));
        const drift = hash(index.add(31)).sub(0.5);
        center.addAssign(
          vec3(
            out.x.mul(life).mul(-0.32).add(cos(seed.mul(40)).mul(life).mul(0.08)),
            life.mul(float(0.16).add(drift.mul(0.2))),
            out.y.mul(life).mul(-0.32).add(sin(seed.mul(40)).mul(life).mul(0.08))
          )
        );
        opacity.mulAssign(clamp(flow, 0, 1.6).mul(sin(life.mul(Math.PI))));
      });
    });
    return { index, center, opacity };
  }

  dispose(): void {
    this.history.dispose();
    this.params.destroy();
    this.lip.destroy();
  }
}

/** Adds splats spread over the dam's face, streaked along the way water runs, and spray at its foot. */
function withFallingSplats(scan: GaussianSplatScene, crest: Crest): GaussianSplatScene {
  const extra = DROPS + SPRAY;
  const count = scan.count + extra;
  const grow = (from: Float32Array, size: number) => {
    const to = new Float32Array(count * size);
    to.set(from.subarray(0, scan.count * size));
    return to;
  };
  const positions = grow(scan.positions, 3);
  const scales = grow(scan.scales, 3);
  const rotations = grow(scan.rotations, 4);
  const colors = grow(scan.colors, 3);
  const opacities = grow(scan.opacities, 1);
  let seed = 7;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const lean = new THREE.Quaternion();
  const turn = new THREE.Quaternion();
  const X = new THREE.Vector3(1, 0, 0);
  const Y = new THREE.Vector3(0, 1, 0);
  for (let k = 0; k < extra; k++) {
    const at = scan.count + k;
    const spray = k >= DROPS;
    let degrees = 0;
    let foot = 0;
    let drop = 0;
    // Even cover per area of wall, not per angle: short stretches get fewer.
    do {
      degrees = crest.from + random() * (crest.to - crest.from);
      foot = footAt(crest, degrees);
      drop = random() * 2.25;
    } while (drop > crest.y - foot);
    if (spray) drop = crest.y - foot - 0.02;
    const y = crest.y - drop;
    const angle = (degrees * Math.PI) / 180;
    const r = faceRadius(crest, y) - STANDOFF;
    positions.set([crest.center[0] + Math.sin(angle) * r, y, crest.center[1] - Math.cos(angle) * r], at * 3);
    lean.setFromAxisAngle(X, Math.atan(crest.batter));
    turn.setFromAxisAngle(Y, -angle).multiply(lean);
    rotations.set([turn.x, turn.y, turn.z, turn.w], at * 4);
    if (spray) {
      const size = 0.05 + random() * 0.07;
      scales.set([size, size, size], at * 3);
      colors.set([0.93, 0.96, 0.98], at * 3);
      opacities[at] = 0.07;
    } else {
      // Streaks stretch as the water speeds up.
      const run = Math.min(1, drop / 0.7);
      scales.set([0.0035 + random() * 0.009, 0.03 + run * (0.04 + random() * 0.07), 0.004], at * 3);
      const white = 0.74 + random() * 0.26;
      colors.set([white * 0.96, white * 0.985, white], at * 3);
      opacities[at] = 0.3 + random() * 0.4;
    }
  }
  return { ...scan, count, positions, scales, rotations, colors, opacities };
}
