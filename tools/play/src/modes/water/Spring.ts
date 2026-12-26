import * as THREE from 'three';
import type { Node } from 'three/webgpu';
import { If, clamp, float, floor, fract, hash, int, ivec2, mix, sin, textureLoad, uniform } from 'three/tsl';
import type { PlacedSplat } from '../../splat/WebGPUSplatMesh';
import type { GaussianSplatScene } from '../../splat/types';
import { appendSplats, type MovingWater } from './movingWater';
import { PATH_STEP, pathAt, randomFrom, type RunPath } from './springRun';

/** Streaks that run and fall, drops thrown up where water lands, dark film on wet stone, and spray. */
const STREAKS = 34_000;
const DROPS = 5_000;
const FILM = 9_000;
const SPRAY = 2_200;
const EXTRA = STREAKS + DROPS + FILM + SPRAY;

/** Texels per splat in the motion texture. */
const TEXELS = 3;
const ROW = 1024;
/** How often the flow at the tap is noted, and how many notes are kept. */
const NOTES_PER_SECOND = 12;
const NOTES = 80;

/** Size of the boxes splats are counted in. */
const CROWD = 0.03;

const KIND = { streak: 0, drop: 1, film: 2, spray: 3 } as const;

/**
 * A spring's running water, drawn with splats so it blends with the scan.
 *
 * Every splat belongs to one spot on one traced path and only ever moves a short way along it, which
 * keeps the draw order right. How much shows there is what left the tap when that water did, so
 * turning the tap sends the change down the stones, over the lip and into the pool.
 */
export class Spring implements MovingWater {
  readonly scene: GaussianSplatScene;
  /** Tap opening, 0 to 1. */
  open = 0;
  /** Typical seconds from the tap to the pool. */
  readonly travel: number;

  private readonly first: number;
  private readonly motion: THREE.DataTexture;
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

  constructor(scan: GaussianSplatScene, paths: readonly RunPath[]) {
    this.first = scan.count;
    const { scene, motion } = laySplats(scan, paths);
    this.scene = scene;
    this.motion = motion;
    this.notesMap.needsUpdate = true;
    const times = paths.map((p) => p.seconds).sort((a, b) => a - b);
    this.travel = times[times.length >> 1] ?? 0;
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

  place(splat: PlacedSplat): PlacedSplat {
    const { index } = splat;
    const center = splat.center.toVar();
    const opacity = splat.opacity.toVar();
    const { clock, since } = this;
    If(index.greaterThanEqual(this.first), () => {
      const texel = index.sub(this.first).mul(TEXELS);
      const fetch = (k: number) => {
        const t = texel.add(k);
        return textureLoad(this.motion, ivec2(t.mod(ROW), t.div(ROW))).toVar();
      };
      const a = fetch(0); // speed, seconds from the tap
      const b = fetch(1); // half its change per second, seconds it travels
      const c = fetch(2); // tap opening it needs, kind
      const kind = c.y;
      const life = fract(clock.div(b.w).add(hash(index))).toVar();
      const moved = kind.lessThan(0.5).select(life.sub(0.5), life).mul(b.w).toVar();
      center.addAssign(a.xyz.mul(moved).add(b.xyz.mul(moved.mul(moved))));

      const left = a.w.add(kind.lessThan(0.5).select(moved, float(0)));
      const at = left.add(since).mul(NOTES_PER_SECOND).toVar();
      const k = clamp(floor(at), 0, NOTES - 2).toVar();
      const note = (n: Node<'float'>) => textureLoad(this.notesMap, ivec2(int(n), 0)).x;
      const open = mix(note(k), note(k.add(1)), clamp(at.sub(k), 0, 1));
      const share = clamp(open.sub(c.x).mul(7), 0, 1).toVar();

      // Water comes in pulses, and the same pulse stays together on its way down.
      const pulse = sin(clock.sub(left).mul(11).add(c.x.mul(37))).mul(sin(clock.sub(left).mul(6.3).add(c.x.mul(91)))).mul(0.28).add(0.86);
      const fade = kind.lessThan(1.5).select(sin(life.mul(Math.PI)), float(1));
      const mist = kind.greaterThan(2.5).select(sin(life.mul(Math.PI)), float(1));
      opacity.mulAssign(share.mul(kind.lessThan(1.5).select(pulse, float(1))).mul(fade).mul(mist));
    });
    return { index, center, opacity };
  }

  dispose(): void {
    this.motion.dispose();
    this.notesMap.dispose();
  }
}

/** Spreads splats over the paths and notes how each one moves. */
function laySplats(scan: GaussianSplatScene, paths: readonly RunPath[]): { scene: GaussianSplatScene; motion: THREE.DataTexture } {
  const random = randomFrom(5);
  const motion = new Float32Array(ROW * Math.ceil((EXTRA * TEXELS) / ROW) * 4);
  const basis = new THREE.Matrix4();
  const turn = new THREE.Quaternion();
  const [X, Y, Z] = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
  const UP = new THREE.Vector3(0, 1, 0);
  const pick = <T,>(list: readonly T[]) => list[Math.min(list.length - 1, Math.floor(random() * list.length))];
  // Water spends longer where it is slow, so spots are drawn from all the time spent on all paths.
  const ends: number[] = [];
  let sum = 0;
  for (const p of paths) ends.push((sum += p.seconds));
  const spot = (): [RunPath, number] => {
    const t = random() * sum;
    let lo = 0;
    let hi = ends.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (ends[mid] < t) lo = mid + 1;
      else hi = mid;
    }
    return [paths[lo], paths[lo].seconds - (ends[lo] - t)];
  };

  // Where many paths meet, a few splats are enough: more would turn clear water into white rope.
  const crowd = new Map<number, number>();
  const roomAt = (p: readonly number[], limit: number): boolean => {
    const key = Math.round(p[0] / CROWD) * 1_000_003 + Math.round(p[1] / CROWD) * 1_009 + Math.round(p[2] / CROWD);
    const n = crowd.get(key) ?? 0;
    if (n >= limit) return false;
    crowd.set(key, n + 1);
    return true;
  };

  const scene = appendSplats(scan, EXTRA, (n) => {
    const kind = n < STREAKS ? KIND.streak : n < STREAKS + DROPS ? KIND.drop : n < STREAKS + DROPS + FILM ? KIND.film : KIND.spray;
    const o = n * TEXELS * 4;
    if (paths.length === 0) return { position: [0, 0, 0], scale: [0.001, 0.001, 0.001], rotation: [0, 0, 0, 1], color: [1, 1, 1], opacity: 0 };

    if (kind === KIND.drop || kind === KIND.spray) {
      // Two thirds where water meets the pool, the rest where the pipe's stream meets the ledge.
      const path = pick(paths);
      const [px, py, pz] = path.points.length > 6 ? path.points.slice(-3) : [0, 0, 0];
      const hit = path.hits[0];
      const low = kind === KIND.spray || random() < 0.66 || hit === undefined;
      const at = low ? [px, py, pz] : pathAt(path, hit * PATH_STEP);
      const since = low ? path.seconds : hit * PATH_STEP;
      const way = random() * Math.PI * 2;
      if (kind === KIND.spray) {
        // A third is mist that rises. The rest is foam that spreads out flat on the pool.
        const mist = random() < 0.33;
        const size = mist ? 0.03 + random() * 0.05 : 0.004 + random() * 0.012;
        const out = mist ? 0.05 : 0.08 + random() * 0.22;
        motion.set([Math.cos(way) * out, mist ? 0.05 + random() * 0.06 : 0, Math.sin(way) * out, since, 0, 0, 0, 0.9 + random(), path.needs, kind, 0, 0], o);
        return {
          position: [at[0], at[1] + 0.022, at[2]],
          scale: [size, mist ? size : 0.0015, size],
          rotation: [0, 0, 0, 1],
          color: [0.88, 0.92, 0.93],
          opacity: mist ? 0.022 : 0.25 + random() * 0.3
        };
      }
      const up = (low ? 0.75 : 0.45) + random() * (low ? 1.1 : 0.7);
      const out = random() * (low ? 0.6 : 0.45);
      motion.set([Math.cos(way) * out, up, Math.sin(way) * out, since, 0, -4.9, 0, (2 * up) / 9.81, path.needs, kind, 0, 0], o);
      const size = 0.0018 + random() * 0.0032;
      return { position: at, scale: [size, size * 1.6, size], rotation: [0, 0, 0, 1], color: [0.9, 0.94, 0.95], opacity: 0.35 + random() * 0.45 };
    }

    let path = paths[0];
    let t = 0;
    let step = 0;
    let room = false;
    for (let tries = 0; tries < 40 && !room; tries++) {
      [path, t] = spot();
      step = Math.min(path.touching.length - 1, Math.round(t / PATH_STEP));
      // Only stone gets wet.
      if (kind === KIND.film) room = path.touching[step] === 1;
      else room = roomAt(pathAt(path, t), 4);
    }
    const near = 0.02;
    const [ax, ay, az] = pathAt(path, t - near);
    const [bx, by, bz] = pathAt(path, t + near);
    const speed = Math.max(0.02, Math.hypot(bx - ax, by - ay, bz - az) / (Math.min(path.seconds, t + near) - Math.max(0, t - near)));
    Y.set(bx - ax, by - ay, bz - az).normalize();
    X.crossVectors(Y, Math.abs(Y.y) > 0.9 ? Z.set(0, 0, 1) : UP).normalize();
    Z.crossVectors(X, Y);
    turn.setFromRotationMatrix(basis.makeBasis(X, Y, Z));
    const here = pathAt(path, t);

    if (kind === KIND.film) {
      motion.set([0, 0, 0, t, 0, 0, 0, 1, path.needs, kind, 0, 0], o);
      return {
        position: [here[0], here[1] - 0.006, here[2]],
        scale: [0.022 + random() * 0.026, 0.026 + random() * 0.03, 0.002],
        rotation: [turn.x, turn.y, turn.z, turn.w],
        color: [0.09, 0.08, 0.055],
        opacity: 0.05 + random() * 0.06
      };
    }
    // Through where the path is half a window before and after, so the splat follows its bend.
    const window = Math.min(0.3, Math.max(0.09, 0.3 / speed));
    const h = Math.min(window / 2, Math.max(0.01, Math.min(t, path.seconds - t)));
    const before = pathAt(path, t - h);
    const after = pathAt(path, t + h);
    const v = [0, 1, 2].map((k) => (after[k] - before[k]) / (2 * h));
    const half = [0, 1, 2].map((k) => (after[k] - 2 * here[k] + before[k]) / (2 * h * h));
    motion.set([...v, t, ...half, h * 2, path.needs, kind, 0, 0], o);
    const sliding = path.touching[step] === 1;
    const fallen = Math.min(1, speed / 4);
    const white = 0.6 + random() * 0.4;
    // Mostly clear, with a bright strand here and there.
    const bright = random() ** 5;
    return {
      position: here,
      scale: sliding
        ? [0.004 + random() * 0.009, 0.01 + Math.min(speed, 1.2) * 0.016, 0.0016]
        : [0.0016 + random() * 0.0034, 0.014 + speed * 0.017 * (0.6 + random()), 0.0016 + random() * 0.002],
      rotation: [turn.x, turn.y, turn.z, turn.w],
      color: [white * 0.93, white * 0.975, white],
      opacity: !room ? 0 : sliding ? 0.025 + bright * 0.32 : 0.05 + fallen * 0.05 + bright * 0.75
    };
  });
  const map = new THREE.DataTexture(motion, ROW, motion.length / 4 / ROW, THREE.RGBAFormat, THREE.FloatType);
  map.needsUpdate = true;
  return { scene, motion: map };
}
