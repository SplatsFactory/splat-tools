import * as THREE from 'three';
import { wgsl, wgslFn } from 'three/tsl';
import { randomFrom } from './springRun';

const NOISE_SIZE = 256;

/**
 * Smooth random hills that repeat at the edges, and their slopes.
 *
 * In `heights` red is broad, green finer, blue finest and alpha lumpy. `slopes` holds how green and
 * blue together change across and along, how the lumps change along, and those green and blue hills.
 * Worked out here because slopes taken from a texture in a shader come out in steps.
 */
export function flowNoise(): { heights: THREE.DataTexture; slopes: THREE.DataTexture } {
  const random = randomFrom(23);
  const n = NOISE_SIZE;
  const layer = (cells: number): Float32Array => {
    const knots = Float32Array.from({ length: cells * cells }, random);
    const out = new Float32Array(n * n);
    const ease = (t: number) => t * t * t * (t * (t * 6 - 15) + 10);
    for (let y = 0; y < n; y++) {
      const v = (y / n) * cells;
      const [j, fy] = [Math.floor(v), ease(v % 1)];
      for (let x = 0; x < n; x++) {
        const u = (x / n) * cells;
        const [i, fx] = [Math.floor(u), ease(u % 1)];
        const at = (a: number, b: number) => knots[((j + b) % cells) * cells + ((i + a) % cells)];
        out[y * n + x] = (at(0, 0) * (1 - fx) + at(1, 0) * fx) * (1 - fy) + (at(0, 1) * (1 - fx) + at(1, 1) * fx) * fy;
      }
    }
    return out;
  };
  const mix = (parts: readonly (readonly [number, number])[]): Float32Array => {
    const out = new Float32Array(n * n);
    for (const [cells, weight] of parts) layer(cells).forEach((v, k) => (out[k] += v * weight));
    // Stretched to fill 0 to 1 evenly, so a threshold always cuts the same share.
    const order = Array.from(out.keys()).sort((a, b) => out[a] - out[b]);
    order.forEach((k, rank) => (out[k] = rank / (n * n - 1)));
    return out;
  };
  /** Slope along one direction, scaled so that most of it lies within -1 to 1. */
  const slope = (list: Float32Array, dx: number, dy: number): Float32Array => {
    const at = (x: number, y: number) => list[((y + n) % n) * n + ((x + n) % n)];
    const out = list.map((_, k) => at((k % n) + dx, Math.floor(k / n) + dy) - at((k % n) - dx, Math.floor(k / n) - dy));
    const usual = Math.sqrt(out.reduce((sum, v) => sum + v * v, 0) / out.length);
    return out.map((v) => v / (2 * usual));
  };
  const map = (channels: readonly Float32Array[]): THREE.DataTexture => {
    // Half floats, because not every device can blend between full ones.
    const data = new Uint16Array(n * n * 4);
    channels.forEach((list, k) => list.forEach((v, i) => (data[i * 4 + k] = THREE.DataUtils.toHalfFloat(v))));
    const out = new THREE.DataTexture(data, n, n, THREE.RGBAFormat, THREE.HalfFloatType);
    out.name = 'spring-noise';
    out.wrapS = out.wrapT = THREE.RepeatWrapping;
    out.minFilter = THREE.LinearMipmapLinearFilter;
    out.magFilter = THREE.LinearFilter;
    out.generateMipmaps = true;
    out.needsUpdate = true;
    return out;
  };
  const broad = mix([[8, 0.6], [16, 0.3], [32, 0.1]]);
  const finer = mix([[16, 0.5], [32, 0.35], [64, 0.15]]);
  const finest = mix([[32, 0.55], [64, 0.45]]);
  const lumps = mix([[64, 0.55], [32, 0.45]]);
  const hills = finer.map((v, k) => v * 0.6 + finest[k] * 0.4);
  return { heights: map([broad, finer, finest, lumps]), slopes: map([slope(hills, 1, 0), slope(hills, 0, 1), slope(lumps, 0, 1), hills]) };
}

/**
 * What water mirrors here: the stone around it behind and below, and in front and above leaves in daylight
 * with gaps of bright sky. The gaps make the glints.
 */
const around = wgsl(/* wgsl */ `
fn spring_around(d: vec3<f32>, tint: vec3<f32>, tex: texture_2d<f32>, smp: sampler) -> vec3<f32> {
  let open = smoothstep(-0.3, 0.75, d.y * 0.8 + d.z * 0.45);
  let g = textureSampleLevel(tex, smp, d.xy * vec2<f32>(0.2, 0.16) + d.z * 0.09, 1.0);
  let gap = smoothstep(0.5, 0.72, g.g) * open;
  return mix(tint * 0.6, vec3<f32>(0.34, 0.42, 0.3), open) * (0.4 + g.r * 1.2) + vec3<f32>(0.92, 0.98, 1.0) * gap * 4.0;
}
`);

/** Patches along a strand are this many times their own width apart. */
export const CHAIN_STEP = 1.7;
/** Width of the patches over a strand that starts out `half` to each side. `ribbonWater` works out the same. */
export const chainWidth = (half: number): number => Math.max(0.026, half * 0.62 + 0.012);

/**
 * Water in the air. A strand leaves an edge as a sheet, thins as it speeds up, is drawn together by
 * surface tension, and comes apart into beads once it is thin. Each pixel finds where its line of
 * sight passes the strand, and draws the water that left the edge that long ago, so every bump falls
 * as fast as water does.
 *
 * Falling water crosses several centimeters between two frames. Anything shorter would flicker
 * instead of fall, so bumps are at least two frames long, as they are to the eye.
 *
 * `a` is the edge, `b` the speeds (sideways, down, front, thrown by the tap), and `c` half the width,
 * the age at the edge, the height it ends at and a random number. Returns the color, and how much of
 * what is behind this one patch hides.
 */
export const ribbonWater = wgslFn(
  /* wgsl */ `
fn spring_ribbon(p: vec3<f32>, eye: vec3<f32>, px: f32, t: f32, flow: f32, tau0: f32, open: f32, a: vec4<f32>, b: vec4<f32>, c: vec4<f32>, most: f32, tint: vec3<f32>, tex: texture_2d<f32>, slopes: texture_2d<f32>, smp: sampler) -> vec4<f32> {
  let v0 = vec3<f32>(b.x, -b.y, b.z + b.w * sqrt(open));
  let g = vec3<f32>(0.0, -9.81, 0.0);
  let patchAt = a.xyz + v0 * tau0 + 0.5 * g * tau0 * tau0;
  let look = normalize(p - eye);
  var tau = tau0;
  var pace = v0;
  var away = vec3<f32>(0.0);
  var seen = 1.0;
  for (var k = 0; k < 3; k++) {
    pace = v0 + g * tau;
    away = a.xyz + v0 * tau + 0.5 * g * tau * tau - eye;
    let flat = pace - look * dot(pace, look);
    seen = sqrt(max(dot(flat, flat) / dot(pace, pace), 0.02));
    if (k < 2) { tau -= clamp(dot(away - look * dot(away, look), flat) / (seen * seen * dot(pace, pace)), -0.12, 0.12); }
  }
  let y = a.y + v0.y * tau - 4.905 * tau * tau;
  if (tau < 0.0 || y < c.z) { return vec4<f32>(0.0); }
  let v = length(pace);
  let across0 = normalize(cross(pace, look));
  let s0 = -dot(away, across0);
  let off = p - patchAt;
  let sigma = max(0.026, c.x * 0.62 + 0.012);
  let share = exp(-0.5 * (dot(off, off) - s0 * s0) / (sigma * sigma)) * ${CHAIN_STEP} * seen / 2.5066;

  let left = t - tau - c.y;
  let seed = c.w;
  let q = flow * 0.001;

  // It never lets go of the edge in quite the same place or direction.
  let slow = textureSampleLevel(tex, smp, vec2<f32>(seed + left * 0.013, left * 0.19), 0.0);
  let quick = textureSampleLevel(tex, smp, vec2<f32>(seed + 0.3 + left * 0.027, left * 0.7), 0.0);
  let s = s0 - across0.x * (((slow.r - 0.5) * 0.1 + (quick.g - 0.5) * 0.06) * tau + (quick.a - 0.5) * 0.004);

  let half = c.x * clamp(pow(flow / max(most, 1e-4), 0.4), 0.2, 1.0);
  let per = q / (2.0 * half);
  let pull = sqrt(1.44e-4 / max(per / max(b.y + 0.8, 0.5), 2.0e-4));
  // A heavy flow is ragged and full of air, so it takes up more room than its water.
  let heavy = smoothstep(0.12, 1.1, flow) * smoothstep(0.02 - 0.06 * flow, 0.45 - 0.04 * flow, tau);
  // It starts no wider than the edge it leaves.
  let rope = min(1.3 * sqrt(q / (3.1416 * v)) * (1.0 + 0.7 * heavy), c.x * 1.1 + 0.06 * tau);
  let narrow = (half - pull * tau) * smoothstep(0.0004, 0.0016, per);
  let wide = max(rope, 0.5 * (narrow + rope + sqrt((narrow - rope) * (narrow - rope) + 0.0001)));
  let sheet = smoothstep(1.5, 3.5, wide / rope);

  let to = -look;
  let flat = normalize(vec2<f32>(to.x, to.z) + vec2<f32>(0.0, 1e-4));
  // Seen from the side a sheet is no wider than it is thick.
  let w = sqrt(wide * wide * flat.y * flat.y + rope * rope * flat.x * flat.x);

  // Lumps: a rope thins between them until it parts. A thick one holds together longer.
  let along = vec2<f32>(seed * 3.7 + left * 0.023, left * 0.5);
  let beads = textureSampleLevel(tex, smp, along, 0.0);
  let swelling = textureSampleLevel(slopes, smp, along, 0.0).b;
  let lump = beads.a;
  let holds = clamp(7.0 * sqrt(rope * rope * rope / 7.2e-5), 0.04, 0.5);
  let apart = smoothstep(holds, holds + 0.25, tau);
  let bulge = mix(0.75 + 0.5 * lump, clamp(lump * 2.9 - 0.75, 0.0, 1.6), apart);

  // Ridges that run down with the water. On a rope they wind around it, so its edge is never even.
  let m = s / w;
  let on = vec2<f32>(seed * 1.9 + m * max(wide, 0.012) * 2.4 + left * 0.05, left * 0.75);
  // Ridges finer than a pixel are smoothed away.
  let fine = max(0.0, log2(px * 2.4 * 256.0));
  let ridge = textureSampleLevel(tex, smp, on, fine);
  let tilt = textureSampleLevel(slopes, smp, on, fine);
  let r = rope * bulge * (0.8 + 0.4 * ridge.g);
  let wavy = w * (0.82 + 0.3 * beads.r);
  let film = per / v;
  let torn = smoothstep(0.0, 0.16, ridge.g + 0.2 * ridge.r - clamp((0.0012 - film) * 1100.0, 0.0, 1.0) * smoothstep(0.1, 0.4, tau));
  let rim = smoothstep(0.009, 0.0, wavy - abs(s)) + smoothstep(0.8, 0.4, torn) * 0.6;

  let coverRope = clamp((r - abs(s)) / px + 0.5, 0.0, 1.0) * clamp(2.0 * r / px, 0.0, 1.0);
  let coverSheet = clamp((wavy - abs(s)) / px + 0.5, 0.0, 1.0) * torn;
  // It breaks up where it lands rather than ending in a straight line.
  let ends = smoothstep(0.0, 0.05, y - c.z - 0.05 * ridge.g);
  let cover = mix(coverRope, coverSheet, sheet) * ends;

  // Which way the surface faces: around the rope, and up or down where a lump swells or thins.
  let round = clamp(s / max(r, 1e-4), -0.97, 0.97);
  let across = clamp(mix(round + tilt.r * 0.35, tilt.r * 0.6 + sign(m) * rim * 0.6, sheet), -0.97, 0.97);
  let upward = mix(swelling * mix(0.35, 0.9, apart) + tilt.g * 0.5, tilt.g * 0.6, sheet);
  let side = vec3<f32>(flat.y, 0.0, -flat.x);
  let front = vec3<f32>(flat.x, 0.0, flat.y);
  let n = normalize(side * across + front * sqrt(1.0 - across * across) + vec3<f32>(0.0, upward, 0.0));

  let facing = clamp(dot(n, to), 0.02, 1.0);
  let fresnel = 0.04 + 0.96 * pow(1.0 - facing, 4.0);
  let mirrored = spring_around(reflect(-to, n), tint, tex, smp);
  // Water is a lens. Straight on it shows what is behind it, and the more it leans the further
  // around and up it looks, until it finds the sky.
  let lean = n - to * dot(n, to);
  let bend = dot(lean, lean);
  let bent = spring_around(normalize(look - lean * (0.6 + 1.1 * bend) + vec3<f32>(0.0, 0.25, 0.25) * bend), tint, tex, smp);
  let lens = smoothstep(0.02, 0.5, bend) * mix(0.9, 0.7, sheet);
  var color = mirrored * fresnel + mix(tint * 0.75, bent, 0.85) * lens * (1.0 - fresnel);
  // Dark water lets more of the wall through than bright water does.
  let glow = dot(color, vec3<f32>(0.3, 0.6, 0.1));
  var hides = (1.0 - (1.0 - fresnel) * (1.0 - lens)) * smoothstep(-0.1, 0.35, glow);
  color = color * smoothstep(-0.1, 0.35, glow);

  // Water with air in it is white: a heavy flow far down, and in threads before that.
  let light = dot(tint, vec3<f32>(0.3, 0.6, 0.1));
  let air = smoothstep(1.0 - 0.8 * heavy, 1.4 - 0.55 * heavy, ridge.b * 0.65 + beads.g * 0.35) * 0.85;
  let white = vec3<f32>(0.80, 0.86, 0.88) * (0.42 + 1.2 * light) * (0.75 + 0.4 * n.y + 0.25 * ridge.g);
  color = mix(color, white, air);
  hides = mix(hides, 1.0, air);

  // Drops that came loose and fall beside it, drawn as long as they move in half a frame.
  let grid = vec2<f32>(s0 / 0.013 + seed * 91.0, left / 0.045);
  let cell = floor(grid);
  let luck = fract(sin(vec3<f32>(dot(cell, vec2<f32>(127.1, 311.7)), dot(cell, vec2<f32>(269.5, 183.3)), dot(cell, vec2<f32>(419.2, 371.9))) + seed * 17.0) * 43758.5453);
  let size = 0.0007 + 0.0014 * luck.z * luck.z;
  let run = v * 0.0055;
  let spot = (fract(grid) - 0.2 - 0.6 * luck.xy) * vec2<f32>(0.013, 0.045 * v);
  let taper = clamp(1.0 - abs(spot.y) / (run + size), 0.0, 1.0);
  let chance = 0.2 * smoothstep(0.08, 0.5, tau) * smoothstep(0.02, 0.8, flow) * exp(-pow(max(abs(s0) - w, 0.0) / 0.022, 2.0));
  let drop = select(0.0, clamp((size * sqrt(taper) - abs(spot.x)) / px + 0.5, 0.0, 1.0) * min(1.0, 2.0 * size / px) * sqrt(taper), fract(luck.z * 7.3) < chance) * (0.25 + 0.5 * luck.x);

  let main = min(hides * cover, 0.995);
  let all = 1.0 - (1.0 - main) * (1.0 - drop);
  if (all <= 0.003) { return vec4<f32>(0.0); }
  let mixed = (color / max(hides, 1e-3) * main * (1.0 - drop) + white * 1.1 * drop) / all;
  return vec4<f32>(mixed, 1.0 - pow(1.0 - all, share));
}
`,
  [around]
);

/**
 * A film on stone: it darkens the stone, and ripples that run with it catch the light. `a` is the
 * middle of the patch, `b` the water's age there, how that changes along x and z, and the stone's
 * slope along x, and `c` the slope along z, the distance between patches, how stirred up it is and 1 on the pool.
 */
export const filmWater = wgslFn(
  /* wgsl */ `
fn spring_film(p: vec3<f32>, eye: vec3<f32>, px: f32, t: f32, depth: f32, a: vec4<f32>, b: vec4<f32>, c: vec4<f32>, tint: vec3<f32>, tex: texture_2d<f32>, slopes: texture_2d<f32>, smp: sampler) -> vec4<f32> {
  let away = p - a.xyz;
  let sigma = c.y * 0.5;
  let share = exp(-0.5 * dot(away, away) / (sigma * sigma)) / 1.5708;
  let since = b.x + dot(away.xz, b.yz);
  let at = vec2<f32>(p.x * 0.8 + p.z * 0.2, (t - since) * 0.27);
  let to = normalize(eye - p);
  // Ripples finer than a pixel are smoothed away, sooner where the stone is seen at a slant.
  let quick = length(b.yz);
  let fine = max(0.0, log2(px * 256.0 * max(0.8, quick * 0.27) / sqrt(max(abs(to.y), 0.04))) + 0.6);
  let run = textureSampleLevel(tex, smp, at, fine);
  let tilt = textureSampleLevel(slopes, smp, at, fine);
  let still = textureSampleLevel(tex, smp, p.xz * 2.3, 0.0);
  // Where water lands it boils: froth that comes and goes too fast to follow.
  let boil = textureSampleLevel(tex, smp, p.xz * 2.6 + vec2<f32>(t * 0.61, t * -0.83), fine + 0.7).b
    + textureSampleLevel(tex, smp, p.xz * 2.2 - vec2<f32>(t * 0.77, t * -0.52), fine + 0.7).b;
  let froth = smoothstep(1.3 - 0.9 * c.z * smoothstep(0.5, 6.0, depth), 2.2 - 0.5 * c.z, boil) * smoothstep(0.03, 0.4, c.z) * 0.7;
  let cover = smoothstep(0.15, 0.75, depth + (still.g - 0.5) * 0.5 + (run.r - 0.5) * 0.35);
  let light = dot(tint, vec3<f32>(0.3, 0.6, 0.1));
  let foam = vec3<f32>(0.80, 0.86, 0.88) * (0.4 + 1.2 * light);
  if (c.w > 0.5) {
    // On the pool there is only froth: rings of bubbles that drift out and burst.
    let out = textureSampleLevel(tex, smp, p.xz * 4.2 + vec2<f32>(t * 0.05, t * 0.21), max(0.0, fine + 1.5)).a;
    let bubbly = smoothstep(1.72 - 0.95 * c.z * smoothstep(0.02, 0.5, depth), 2.45 - 0.75 * c.z, boil * 0.8 + out * 0.8);
    return vec4<f32>(foam, 1.0 - pow(1.0 - bubbly * 0.7, share));
  }
  if (cover <= 0.003) { return vec4<f32>(0.0); }
  // Ripples lean across and along the way the water runs.
  let way = b.yz / max(quick, 1e-3);
  let high = 0.3 * clamp(depth, 0.25, 1.6) * smoothstep(12.0, 1.0, quick);
  let slope = (way * tilt.g + vec2<f32>(way.y, -way.x) * tilt.r) * high;
  let ground = vec2<f32>(b.w, c.x) * 0.7;
  let n = normalize(vec3<f32>(-ground.x - slope.x, 1.0, -ground.y - slope.y));
  let facing = clamp(dot(n, to), 0.02, 1.0);
  let fresnel = 0.02 + 0.98 * pow(1.0 - facing, 5.0);
  let mirrored = spring_around(reflect(-to, n), tint, tex, smp);
  let wet = 0.4;
  var color = mirrored * fresnel + tint * 0.3 * wet * (1.0 - fresnel);
  var hides = 1.0 - (1.0 - fresnel) * (1.0 - wet);
  color = mix(color, foam, froth);
  hides = mix(hides, 1.0, froth);
  return vec4<f32>(color / hides, 1.0 - pow(1.0 - min(hides * cover, 0.995), share));
}
`,
  [around]
);

/**
 * A drop thrown up where water lands, drawn as the short streak an eye sees. `a` is where it starts,
 * `b` its speeds, and `c.x` its size.
 */
export const dropWater = wgslFn(
  /* wgsl */ `
fn spring_drop(p: vec3<f32>, eye: vec3<f32>, px: f32, a: vec4<f32>, b: vec4<f32>, c: vec4<f32>, tau: f32, tint: vec3<f32>) -> vec4<f32> {
  let center = a.xyz + vec3<f32>(b.x, -b.y, b.z) * tau - vec3<f32>(0.0, 4.905, 0.0) * tau * tau;
  let speed = vec3<f32>(b.x, -b.y - 9.81 * tau, b.z);
  let size = c.x;
  let to = normalize(eye - p);
  let off = p - center;
  let flat = off - to * dot(off, to);
  let run = (speed - to * dot(speed, to)) * 0.0035;
  let along = clamp(dot(flat, run) / max(dot(run, run), 1e-9), -1.0, 1.0);
  let away = length(flat - run * along);
  let cover = clamp((size - away) / px + 0.5, 0.0, 1.0) * clamp(2.0 * size / px, 0.0, 1.0);
  let lit = smoothstep(-0.6, 0.9, (flat.y - run.y * along) / size);
  let light = dot(tint, vec3<f32>(0.3, 0.6, 0.1));
  let color = mix(tint * 0.5, vec3<f32>(0.85, 0.93, 1.0) * (0.45 + 1.2 * light), lit);
  return vec4<f32>(color, cover * mix(0.25, 0.8, lit));
}
`
);
