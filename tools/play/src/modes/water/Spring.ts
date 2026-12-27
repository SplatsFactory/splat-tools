import * as THREE from 'three';
import type { Node } from 'three/webgpu';
import { Discard, Fn, If, cameraPosition, cameraProjectionMatrix, clamp, float, floor, fract, int, ivec2, length, mix, property, sampler, screenSize, select, sqrt, step, textureLoad, texture, uniform, varying, vec3, vec4 } from 'three/tsl';
import type { PlacedSplat } from '../../splat/WebGPUSplatMesh';
import type { GaussianSplatScene } from '../../splat/types';
import { appendSplats, type AddedSplat, type MovingWater } from './movingWater';
import { OPENINGS, fallTime, randomFrom, type Ribbon, type SpringWater, type Strike } from './springRun';
import { CHAIN_STEP, chainWidth, dropWater, filmWater, flowNoise, ribbonWater } from './springShading';

type FloatNode = Node<'float'>;
type Vec3Node = Node<'vec3'>;
type Vec4Node = Node<'vec4'>;

/** Drops thrown up by a wide open tap. */
const DROPS = 1800;

/** Texels per splat in the texture that says what water each one shows. */
const TEXELS = 4;
const ROW = 1024;
/** Kinds of water. A ribbon's splats hold the seconds since it left its edge instead, plus this. */
const RIBBON = 10;
const FILM = -1;
const DROP = -2;

/** How often the flow at the tap is noted, and how many notes are kept. */
const NOTES_PER_SECOND = 12;
const NOTES = 80;

/** A film splat is this far off the stone in the draw order, so the stone never covers it. Strands get as much. */
const LIFT = [0, 0.02, 0.03] as const;
/** Size of the boxes the splat's own colors are averaged in. */
const BOX = 0.16;

/**
 * A spring's running water, drawn as splats so that it sorts and blends with the splat around it.
 *
 * The splats it adds stand still and are only windows: each is a soft round patch over a strand of
 * falling water or over a wet stone, and the pixels in it work out what the water there looks like.
 * Neighboring patches add up to exactly one layer of water, so none of them can be made out.
 *
 * Every pixel knows when its water left the pipe. Turning the tap sends the change over the stones,
 * down the strands and into the pool, and each ripple and drop moves as fast as the water does.
 */
export class Spring implements MovingWater {
  readonly scene: GaussianSplatScene;
  /** Tap opening, 0 to 1. */
  open = 0;
  /** Typical seconds from the tap to the pool. */
  readonly travel: number;

  private readonly first: number;
  private readonly motion: THREE.DataTexture;
  private readonly noise = flowNoise();
  private readonly clock = uniform(0);
  /** Seconds since the newest note. */
  private readonly since = uniform(0);
  /** Tap opening over the last seconds, newest first. */
  private readonly notes = new Float32Array(NOTES);
  /**
   * The notes for the shader, one texel each. As a uniform array they took Safari from 60 fps to 4 as
   * soon as the splats were drawn in three passes.
   */
  private readonly notesMap = new THREE.DataTexture(new Float32Array(NOTES * 4), NOTES, 1, THREE.RGBAFormat, THREE.FloatType);

  /** Which splat this is, from 1, its liters a second, its seconds since the edge, and the tap back then. */
  private readonly vWater = varying(vec4(0), 'vSpringWater');
  private readonly hides = property('float', 'springHides');

  constructor(scan: GaussianSplatScene, water: SpringWater) {
    this.first = scan.count;
    const { scene, motion } = laySplats(scan, water);
    this.scene = scene;
    this.motion = motion;
    this.notesMap.needsUpdate = true;
    this.travel = water.travel;
  }

  /** Tap opening `ago` seconds back. */
  openedAt(ago: number): number {
    const at = (ago + this.since.value) * NOTES_PER_SECOND;
    const k = Math.min(NOTES - 2, Math.floor(at));
    return this.notes[k] + (this.notes[k + 1] - this.notes[k]) * Math.min(1, at - k);
  }

  encode(_encoder: GPUCommandEncoder, seconds: number): void {
    this.clock.value += seconds;
    this.since.value += seconds;
    while (this.since.value >= 1 / NOTES_PER_SECOND) {
      this.since.value -= 1 / NOTES_PER_SECOND;
      this.notes.copyWithin(1, 0);
    }
    this.notes[0] = this.open;
    this.writeNotes();
  }

  private writeNotes(): void {
    const data = this.notesMap.image.data as Float32Array;
    let changed = false;
    for (let k = 0; k < NOTES; k++) {
      if (data[k * 4] === this.notes[k]) continue;
      data[k * 4] = this.notes[k];
      changed = true;
    }
    if (changed) this.notesMap.needsUpdate = true;
  }

  /** Shuts off everything that is still on its way. */
  clear(): void {
    this.notes.fill(0);
  }

  private fetch(splat: Node<'int'>, k: number): Vec4Node {
    const t = splat.mul(TEXELS).add(k);
    return textureLoad(this.motion, ivec2(t.mod(ROW), t.div(ROW))).toVar() as unknown as Vec4Node;
  }

  place(splat: PlacedSplat): PlacedSplat {
    const { index } = splat;
    const center = splat.center.toVar();
    const opacity = splat.opacity.toVar();
    const { clock, since } = this;
    const shown = vec4(0).toVar();
    If(index.greaterThanEqual(this.first), () => {
      const own = index.sub(this.first);
      const [a, b, c, d] = [0, 1, 2, 3].map((k) => this.fetch(own, k));
      const isRibbon = a.w.greaterThan(0);
      const isDrop = a.w.lessThan(-1.5);
      const flying = fract(clock.div(b.w).add(c.w)).mul(b.w);
      const tau = select(isRibbon, a.w.sub(RIBBON), select(isDrop, flying, float(0))).toVar();

      const left = select(isRibbon.or(isDrop), c.y, b.x).add(tau);
      const at = left.add(since).mul(NOTES_PER_SECOND).max(0).toVar();
      const k = clamp(floor(at), 0, NOTES - 2).toVar();
      const note = (n: FloatNode) => textureLoad(this.notesMap, ivec2(int(n), 0)).x;
      const open = mix(note(k), note(k.add(1)), clamp(at.sub(k), 0, 1)).toVar();

      const between = (from: number, to: number) => clamp(open.sub(from).div(to - from), 0, 1);
      const flow = d.x
        .mul(between(0, OPENINGS[0]))
        .add(d.y.sub(d.x).mul(between(OPENINGS[0], OPENINGS[1])))
        .add(d.z.sub(d.y).mul(between(OPENINGS[1], OPENINGS[2])))
        .add(d.w.sub(d.z).mul(between(OPENINGS[2], OPENINGS[3])))
        .toVar();

      const thrown = select(isRibbon, b.w.mul(sqrt(open)), float(0));
      const moved = select(isRibbon.or(isDrop), vec3(b.x, b.y.negate(), b.z.add(thrown)).mul(tau).sub(vec3(0, 4.905, 0).mul(tau.mul(tau))), vec3(0));
      center.assign(a.xyz.add(moved));
      // A drop needs a certain flow to be thrown up at all.
      opacity.assign(select(isDrop, step(c.z, open), step(0.0005, flow)));
      shown.assign(vec4(float(own).add(1), flow, tau, open));
    });
    this.vWater.assign(shown);
    return { index, center, opacity };
  }

  /** The color of water at `world`, or `color` where the splat is not water. */
  paint(world: Vec3Node, color: Vec3Node): Vec3Node {
    const out = color.toVar();
    const { hides, clock, vWater } = this;
    hides.assign(-1);
    If(vWater.x.greaterThan(0.5), () => {
      const own = int(vWater.x.add(0.5)).sub(1).toVar();
      const [a, b, c, d] = [0, 1, 2, 3].map((k) => this.fetch(own, k));
      const eye = cameraPosition;
      const pixel = length(world.sub(eye)).mul(2).div(cameraProjectionMatrix.mul(vec4(0, 1, 0, 0)).y.mul(screenSize.y)).toVar();
      const map = texture(this.noise.heights);
      const shared = { p: world, eye, px: pixel, t: clock, a, b, c, tint: color, tex: map, slopes: texture(this.noise.slopes), smp: sampler(map) };
      const water = vec4(0).toVar();
      If(a.w.greaterThan(0), () => {
        water.assign(ribbonWater({ ...shared, flow: vWater.y, tau0: vWater.z, open: vWater.w, most: d.w }));
      })
        .ElseIf(a.w.greaterThan(-1.5), () => {
          water.assign(filmWater({ ...shared, depth: vWater.y }));
        })
        .Else(() => {
          water.assign(dropWater({ p: world, eye, px: pixel, a, b, c, tau: vWater.z, tint: color }));
        });
      If(water.w.lessThan(0.003), () => {
        Discard();
      });
      out.assign(water.xyz);
      hides.assign(water.w);
    });
    return out;
  }

  /** How much a splat covers. Water has worked that out along with its color. */
  cover(plain: FloatNode): FloatNode {
    return Fn(() => {
      const alpha = plain.toVar();
      return select(this.hides.greaterThanEqual(0), clamp(this.hides, 0, 0.995), alpha);
    })();
  }

  dispose(): void {
    this.motion.dispose();
    this.notesMap.dispose();
    this.noise.heights.dispose();
    this.noise.slopes.dispose();
  }
}

/** Average color of the splat's own splats around a spot, brighter ones where nothing is near. */
function colorsNear(scan: GaussianSplatScene): (x: number, y: number, z: number) => [number, number, number] {
  const boxes = new Map<number, [number, number, number, number]>();
  const key = (x: number, y: number, z: number) => Math.round(x / BOX) * 1_000_003 + Math.round(y / BOX) * 1_009 + Math.round(z / BOX);
  const { positions: p, colors, opacities, scales, count } = scan;
  for (let i = 0; i < count; i++) {
    const [x, y, z] = [p[i * 3], p[i * 3 + 1], p[i * 3 + 2]];
    if (Math.abs(x) > 3 || Math.abs(y) > 5 || Math.abs(z) > 5) continue;
    const k = key(x, y, z);
    let box = boxes.get(k);
    if (!box) boxes.set(k, (box = [0, 0, 0, 0]));
    const size = Math.max(scales[i * 3] * scales[i * 3 + 1], scales[i * 3 + 1] * scales[i * 3 + 2], scales[i * 3] * scales[i * 3 + 2]);
    const w = opacities[i] * Math.min(size, 0.001);
    for (let c = 0; c < 3; c++) box[c] += colors[i * 3 + c] * w;
    box[3] += w;
  }
  return (x, y, z) => {
    const sum = [0, 0, 0, 0];
    for (let reach = 1; reach < 4 && sum[3] < 1e-5; reach++) {
      for (let a = -reach; a <= reach; a++) {
        for (let b = -reach; b <= reach; b++) {
          for (let c = -reach; c <= reach; c++) boxes.get(key(x + a * BOX, y + b * BOX, z + c * BOX))?.forEach((v, k) => (sum[k] += v));
        }
      }
    }
    return sum[3] > 0 ? [sum[0] / sum[3], sum[1] / sum[3], sum[2] / sum[3]] : [0.3, 0.27, 0.22];
  };
}

/** Lays windows along the strands and over the wet stones, and hands out the drops. */
function laySplats(scan: GaussianSplatScene, water: SpringWater): { scene: GaussianSplatScene; motion: THREE.DataTexture } {
  const random = randomFrom(5);
  const near = colorsNear(scan);
  const splats: AddedSplat[] = [];
  const texels: number[] = [];
  /** What is behind it shows through, so water in the air takes the color of the wall. */
  const round = ([x, y, z]: readonly [number, number, number], size: number): AddedSplat => ({
    position: [x, y, z],
    scale: [size, size, size],
    rotation: [0, 0, 0, 1],
    color: near(x, y, z - 0.35),
    opacity: 1
  });

  const chain = ({ from, speed, thrown, half, age, end, flow }: Ribbon): void => {
    const width = chainWidth(half);
    const seed = random();
    const [vx, down, vz] = [speed[0], speed[1], speed[2] + thrown * 0.55];
    const last = fallTime(down, from[1] - end);
    // Two more past each end, so that the ends get their full share of patches too.
    for (let tau = (-2 * CHAIN_STEP * width) / Math.hypot(vx, down, vz), over = 0; over < 2; ) {
      const pace = Math.hypot(vx, down + 9.81 * Math.max(0, tau), vz);
      if (tau > last) over++;
      const at = [from[0] + vx * tau, from[1] - down * tau - 4.905 * tau * tau, from[2] + vz * tau] as const;
      splats.push(round([at[0], at[1], at[2] + 0.04], width));
      texels.push(...from, RIBBON + tau, speed[0], down, speed[2], thrown, half, age, end, seed, ...flow);
      tau += (CHAIN_STEP * width) / pace;
    }
  };
  water.ribbons.forEach(chain);

  const turn = new THREE.Quaternion();
  const up = new THREE.Vector3(0, 0, 1);
  const out = new THREE.Vector3();
  for (const { at, slope, age, ageSlope, stirred, depth } of water.film) {
    out.set(-slope[0], 1, -slope[1]).normalize();
    turn.setFromUnitVectors(up, out);
    splats.push({
      position: [at[0] + LIFT[0], at[1] + LIFT[1], at[2] + LIFT[2]],
      scale: [water.filmStep / 2, water.filmStep / 2, 0.0005],
      rotation: [turn.x, turn.y, turn.z, turn.w],
      color: near(...at),
      opacity: 1
    });
    // Where water stands still its age climbs without end. Past a limit the ripples only shimmer.
    const steep = Math.max(1, Math.hypot(...ageSlope) / 9);
    texels.push(at[0], at[1] + 0.004, at[2], FILM, age, ageSlope[0] / steep, ageSlope[1] / steep, slope[0], slope[1], water.filmStep, stirred, 0, ...depth);
  }

  // Froth on the pool, all the way around where water plunges in.
  const step = water.filmStep;
  const froth = new Map<string, { at: [number, number, number]; stirred: number; flow: number[]; age: number }>();
  for (const { at, age, flow, pool } of water.strikes) {
    if (!pool) continue;
    const reach = 0.05 + 0.05 * Math.sqrt(flow[3]);
    for (let a = -Math.ceil(0.16 / step); a <= Math.ceil(0.16 / step); a++) {
      for (let b = -Math.ceil(0.16 / step); b <= Math.ceil(0.16 / step); b++) {
        const [i, j] = [Math.round(at[0] / step) + a, Math.round(at[2] / step) + b];
        const stirred = Math.exp(-(((i * step - at[0]) ** 2 + (j * step - at[2]) ** 2) / reach ** 2));
        const spot = froth.get(`${i},${j}`);
        if (stirred > Math.max(0.05, spot?.stirred ?? 0)) froth.set(`${i},${j}`, { at: [i * step, at[1], j * step], stirred, flow: [...flow], age });
      }
    }
  }
  for (const { at, stirred, flow, age } of froth.values()) {
    splats.push({ position: [at[0], at[1] + 0.012, at[2]], scale: [step / 2, step / 2, 0.0005], rotation: [Math.SQRT1_2, 0, 0, Math.SQRT1_2], color: near(at[0], at[1], at[2]), opacity: 1 });
    texels.push(at[0], at[1] + 0.006, at[2], FILM, age, 0, 0, 0, 0, step, stirred, 1, ...flow);
  }

  // Heavier water throws more drops, and more of them the harder it lands.
  const weight = ({ flow, speed, pool }: Strike) => flow[3] ** 0.6 * speed * (pool ? 1.2 : 0.7);
  const all = water.strikes.reduce((sum, s) => sum + weight(s), 0);
  for (const strike of water.strikes) {
    const { at, age, flow, speed, pool } = strike;
    for (let n = Math.round((DROPS * weight(strike)) / all); n > 0; n--) {
      const way = random() * Math.PI * 2;
      const hard = random() ** 1.6;
      const rise = (0.3 + 0.2 * speed * hard) * (0.6 + 0.4 * random());
      const wide = (0.15 + 0.5 * random()) * (0.35 + 0.16 * speed * hard);
      const life = (2 * rise) / 9.81 + (pool ? 0 : 0.05);
      const from: [number, number, number] = [at[0] + (random() - 0.5) * 0.05, at[1] + 0.005, at[2] + (random() - 0.5) * 0.05];
      splats.push({ ...round(from, 0.016) });
      const size = 0.0009 + 0.0021 * random() ** 2.2;
      texels.push(...from, DROP, Math.cos(way) * wide, -rise, Math.sin(way) * wide, life * (1 + random() * 0.8), size, age, random() ** 1.4 * 0.95 + 0.03, random(), ...flow);
    }
  }

  const motion = new Float32Array(ROW * Math.ceil((splats.length * TEXELS) / ROW) * 4);
  motion.set(texels);
  const map = new THREE.DataTexture(motion, ROW, motion.length / 4 / ROW, THREE.RGBAFormat, THREE.FloatType);
  map.needsUpdate = true;
  return { scene: appendSplats(scan, splats.length, (n) => splats[n]), motion: map };
}
