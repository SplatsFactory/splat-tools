/** Balls the simulation has room for. */
export const MAX_BALLS = 12;
/** Floats per ball: position + radius, velocity + density, rotation, kind. */
export const BALL_FLOATS = 16;
/** Bytes of the `Params` uniform below. */
export const WATER_PARAMS_BYTES = 176;

/** Water piled up over the still level carries waves too, but no more of it than the time step allows for. */
export const WAVE_HEAP = 0.15;

const COMMON = /* wgsl */ `
struct Params {
  grid: vec4<u32>,     // cells x, cells z, balls, unused
  domain: vec4<f32>,   // min x, min z, cell size, substep seconds
  wave: vec4<f32>,     // gravity, deepest layer that carries waves, damping per second, ripple damping seconds
  hose: vec4<f32>,     // x, z, radius, meters of depth added per second
  level: vec4<f32>,    // target surface height, pull up per second, pull down per second, frame seconds
  touch: vec4<f32>,    // x, z, radius, push depth
  sun: vec4<f32>,      // unit vector toward the sun, floor height
  caustic: vec4<u32>,  // map size x, z, photons x, z
  photon: vec4<f32>,   // map texel size, photon spacing, margin, breeze clock
  open: vec4<f32>,     // cells along the border that swallow waves, breeze strength, inflow in cubic meters per second, 1 on sloping ground
  pool: vec4<f32>,     // 1 between walls, how far they stand over the water, unused, unused
}
struct Ball {
  pos: vec4<f32>,      // center, radius
  vel: vec4<f32>,      // velocity, density relative to water
  rot: vec4<f32>,      // quaternion
  kind: vec4<f32>,
}
@group(0) @binding(0) var<uniform> P: Params;
fn at(x: u32, z: u32) -> u32 { return z * P.grid.x + x; }
/** Beds hold: height, kind (1 solid, 0 open, -1 drain), rim (0 where the water area ends), feed. */
fn drains(kind: f32) -> bool { return kind < -0.5; }
/** 1 on the border of open water, 0 further in than it swallows waves. */
fn border(x: u32, z: u32) -> f32 {
  if (P.open.x <= 0.0) { return 0.0; }
  let in = f32(min(min(x, P.grid.x - 1u - x), min(z, P.grid.y - 1u - z)));
  let k = clamp(1.0 - in / P.open.x, 0.0, 1.0);
  return k * k;
}
fn cellCenter(x: u32, z: u32) -> vec2<f32> {
  return P.domain.xy + (vec2<f32>(f32(x), f32(z)) + 0.5) * P.domain.z;
}
/** Falling water lands in lumps: here and there, now and then, adding up to an even rain. */
fn drumming(cell: vec2<u32>, rate: f32) -> f32 {
  if (rate <= 0.0) { return 0.0; }
  let spot = vec2<f32>(cell / 5u);
  let beat = P.photon.w * 14.0 + fract(sin(dot(spot, vec2<f32>(12.9898, 78.233))) * 43758.5453) * 9.0;
  let roll = fract(sin(dot(spot, vec2<f32>(39.346, 11.135)) + floor(beat) * 7.13) * 24634.6345);
  let inside = (vec2<f32>(cell % 5u) - 2.0) / 2.5;
  return select(0.0, rate * exp(-dot(inside, inside) * 2.0) * (1.0 - fract(beat)), roll > 0.82);
}
/** Height of the part of a ball's column that is under water. */
fn sunkColumn(ball: vec4<f32>, p: vec2<f32>, floorY: f32, surfaceY: f32) -> f32 {
  let d = p - ball.xz;
  let r2 = ball.w * ball.w - dot(d, d);
  if (r2 <= 0.0) { return 0.0; }
  let half = sqrt(r2);
  return max(0.0, min(ball.y + half, surfaceY) - max(ball.y - half, floorY));
}
`;

/**
 * Shallow water on a staggered grid: depth at cell centers, velocity on the faces between them.
 *
 * `displace` works out how much water the balls and the pointer push aside. That height is added to
 * the pressure, so water flows out from under a floating ball until its weight is carried, and waves
 * leave it when it moves. `limit` caps outflow at what a cell holds, which keeps depth from going
 * negative and conserves water.
 */
export const WATER_STEP_WGSL = /* wgsl */ `
${COMMON}
@group(0) @binding(1) var<storage, read> bed: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read_write> depth: array<f32>;
@group(0) @binding(3) var<storage, read_write> vel: array<vec2<f32>>;
@group(0) @binding(4) var<storage, read_write> aux: array<vec2<f32>>;   // outflow limit, rise per second
@group(0) @binding(5) var<storage, read_write> pushed: array<f32>;
@group(0) @binding(6) var<storage, read> seen: array<vec2<f32>>;
@group(0) @binding(7) var<storage, read> balls: array<Ball>;

const DRY = 0.0004;

fn surface(c: u32) -> f32 { return bed[c].x + depth[c] + pushed[c]; }

@compute @workgroup_size(8, 8)
fn displace(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= P.grid.x || id.y >= P.grid.y) { return; }
  let c = at(id.x, id.y);
  let p = cellCenter(id.x, id.y);
  var sum = 0.0;
  if (seen[c].y > 0.5) {
    for (var b = 0u; b < P.grid.z; b++) { sum += sunkColumn(balls[b].pos, p, bed[c].x, seen[c].x); }
    let d = (p - P.touch.xy) / max(P.touch.z, 0.001);
    sum += P.touch.w * exp(-dot(d, d) * 2.0);
    sum += drumming(id.xy, sqrt(max(0.0, bed[c].w * P.open.z))) * 0.32;
  }
  pushed[c] = mix(pushed[c], sum, 1.0 - exp(-P.level.w * 45.0));
}

fn faceVelocity(a: u32, b: u32, before: f32) -> f32 {
  if (depth[a] < DRY && depth[b] < DRY) { return 0.0; }
  let sill = max(bed[a].x, bed[b].x);
  let sa = max(surface(a), sill);
  let sb = max(surface(b), sill);
  let through = max(sa, sb) - sill;
  if (through < DRY) { return 0.0; }
  let dt = P.domain.w;
  let slope = (sb - sa + P.wave.w * (aux[b].y - aux[a].y)) / P.domain.z;
  // Cells take turns under a floating ball's rim, so calm the water it sits on.
  let held = select(P.wave.z, 5.0, pushed[a] + pushed[b] > 0.002);
  var v = (before - dt * P.wave.x * slope) * exp(-held * dt);
  v /= 1.0 + dt * 0.02 * abs(v) / through;
  let fastest = 0.45 * P.domain.z / dt;
  return clamp(v, -fastest, fastest);
}

@compute @workgroup_size(8, 8)
fn accelerate(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= P.grid.x || id.y >= P.grid.y) { return; }
  let c = at(id.x, id.y);
  var v = vec2<f32>(0.0);
  if (id.x + 1u < P.grid.x) { v.x = faceVelocity(c, c + 1u, vel[c].x); }
  if (id.y + 1u < P.grid.y) { v.y = faceVelocity(c, c + P.grid.x, vel[c].y); }
  vel[c] = v * (1.0 - border(id.x, id.y) * min(1.0, 8.0 * P.domain.w));
}

/** Depth per second carried from \`a\` to \`b\` across one cell width. */
fn carried(a: u32, b: u32, v: f32) -> f32 {
  let giver = select(b, a, v > 0.0);
  let sill = max(bed[a].x, bed[b].x);
  let layer = clamp(surface(giver) - sill, 0.0, min(depth[giver], P.wave.y + clamp(surface(giver) - P.level.x, 0.0, ${WAVE_HEAP})));
  return v * layer / P.domain.z;
}

/** Signed flow out of a cell through its right, left, far and near faces. */
fn outflow(x: u32, z: u32, c: u32) -> vec4<f32> {
  var q = vec4<f32>(0.0);
  if (x + 1u < P.grid.x) { q.x = carried(c, c + 1u, vel[c].x); }
  if (x > 0u) { q.y = -carried(c - 1u, c, vel[c - 1u].x); }
  if (z + 1u < P.grid.y) { q.z = carried(c, c + P.grid.x, vel[c].y); }
  if (z > 0u) { q.w = -carried(c - P.grid.x, c, vel[c - P.grid.x].y); }
  return q;
}

@compute @workgroup_size(8, 8)
fn limit(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= P.grid.x || id.y >= P.grid.y) { return; }
  let c = at(id.x, id.y);
  let out = dot(max(outflow(id.x, id.y, c), vec4<f32>(0.0)), vec4<f32>(1.0)) * P.domain.w;
  aux[c].x = min(1.0, depth[c] / max(out, 1e-7));
}
`;

/** Second half of a substep. It reads flows and writes depth, so depth goes through a second buffer. */
export const WATER_MOVE_WGSL = /* wgsl */ `
${COMMON}
@group(0) @binding(1) var<storage, read> bed: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read> depth: array<f32>;
@group(0) @binding(3) var<storage, read> vel: array<vec2<f32>>;
@group(0) @binding(4) var<storage, read_write> aux: array<vec2<f32>>;
@group(0) @binding(5) var<storage, read> pushed: array<f32>;
@group(0) @binding(6) var<storage, read_write> next: array<f32>;

fn carried(a: u32, b: u32, v: f32) -> f32 {
  let giver = select(b, a, v > 0.0);
  let sill = max(bed[a].x, bed[b].x);
  let top = bed[giver].x + depth[giver] + pushed[giver];
  let layer = clamp(top - sill, 0.0, min(depth[giver], P.wave.y + clamp(top - P.level.x, 0.0, ${WAVE_HEAP})));
  return v * layer / P.domain.z * aux[giver].x;
}

@compute @workgroup_size(8, 8)
fn move_water(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= P.grid.x || id.y >= P.grid.y) { return; }
  let c = at(id.x, id.y);
  var gain = 0.0;
  if (id.x + 1u < P.grid.x) { gain -= carried(c, c + 1u, vel[c].x); }
  if (id.x > 0u) { gain += carried(c - 1u, c, vel[c - 1u].x); }
  if (id.y + 1u < P.grid.y) { gain -= carried(c, c + P.grid.x, vel[c].y); }
  if (id.y > 0u) { gain += carried(c - P.grid.x, c, vel[c - P.grid.x].y); }
  let dt = P.domain.w;
  var d = max(0.0, depth[c] + gain * dt);
  aux[c].y = gain;

  let away = length(cellCenter(id.x, id.y) - P.hose.xy) / P.hose.z;
  if (away < 1.0 && bed[c].y < 0.5 && bed[c].x < 40.0) {
    // The stream lands in the middle and churns. The churn averages out to nothing.
    let t = P.photon.w;
    let churn = sin(t * 19.0 - away * 14.0) * 0.8 + sin(t * 31.0 + away * 9.0) * 0.5;
    d += P.hose.w * dt * (1.0 - away * away) * 2.0 * (1.0 + churn * exp(-away * away * 14.0));
  }
  if (d > 0.0005) {
    let gap = P.level.x - (bed[c].x + d + pushed[c]);
    d = max(0.0, d + gap * dt * select(P.level.z, P.level.y, gap > 0.0));
  } else if (P.hose.w <= 0.0) {
    d = 0.0;
  }
  if (bed[c].x < 40.0) { d = mix(d, max(0.0, P.level.x - bed[c].x), border(id.x, id.y) * min(1.0, 8.0 * dt)); }
  let feed = bed[c].w;
  if (feed > 0.0) { d += feed * P.open.z * dt; } else { d *= exp(feed * dt); }
  next[c] = select(d, 0.0, drains(bed[c].y));
}
`;

/** Floating and sinking spheres. Lift is the weight of the water each one pushes aside. */
export const WATER_BALLS_WGSL = /* wgsl */ `
${COMMON}
@group(0) @binding(1) var<storage, read> bed: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read> seen: array<vec2<f32>>;
@group(0) @binding(3) var<storage, read> vel: array<vec2<f32>>;
@group(0) @binding(4) var<storage, read> before: array<Ball>;
@group(0) @binding(5) var<storage, read_write> balls: array<Ball>;

fn cellAt(p: vec2<f32>) -> vec2<u32> {
  let g = (p - P.domain.xy) / P.domain.z;
  return vec2<u32>(clamp(g, vec2<f32>(0.0), vec2<f32>(P.grid.xy) - 1.0));
}
fn surfaceNear(p: vec2<f32>, fallback: f32) -> f32 {
  let g = cellAt(p);
  let s = seen[at(g.x, g.y)];
  return select(fallback, s.x, s.y > 0.5);
}

@compute @workgroup_size(1)
fn float_balls(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= P.grid.z) { return; }
  var ball = before[id.x];
  let r = ball.pos.w;
  let cell = P.domain.z;
  let volume = 4.18879 * r * r * r;

  // Under-water volume and the water's speed around it, from the cells the ball covers.
  var sunk = 0.0;
  var flow = vec2<f32>(0.0);
  var wet = 0.0;
  var level = 0.0;
  let lo = cellAt(ball.pos.xz - r);
  let hi = cellAt(ball.pos.xz + r);
  let stride = max(1u, (hi.x - lo.x) / 20u);
  for (var z = lo.y; z <= hi.y; z += stride) {
    for (var x = lo.x; x <= hi.x; x += stride) {
      let c = at(x, z);
      if (seen[c].y < 0.5) { continue; }
      let s = sunkColumn(ball.pos, cellCenter(x, z), bed[c].x, seen[c].x);
      if (s <= 0.0) { continue; }
      sunk += s;
      flow += vel[c];
      level += seen[c].x;
      wet += 1.0;
    }
  }
  sunk *= cell * cell * f32(stride * stride);
  flow /= max(wet, 1.0);
  level /= max(wet, 1.0);

  let dt = P.level.w;
  let g = P.wave.x;
  let mass = ball.vel.w * volume;
  let share = clamp(sunk / volume, 0.0, 1.0);
  let heft = mass + 0.5 * sunk;
  var force = vec3<f32>(0.0, g * (sunk - mass), 0.0);
  if (wet > 0.0) {
    let e = vec2<f32>(r, 0.0);
    let tilt = vec2<f32>(
      surfaceNear(ball.pos.xz + e.xy, level) - surfaceNear(ball.pos.xz - e.xy, level),
      surfaceNear(ball.pos.xz + e.yx, level) - surfaceNear(ball.pos.xz - e.yx, level)
    ) / (2.0 * r);
    force -= vec3<f32>(tilt.x, 0.0, tilt.y) * g * sunk;
  }
  var v = ball.vel.xyz + force / heft * dt;
  let slip = v - vec3<f32>(flow.x, 0.0, flow.y);
  let drag = share * (0.9 + 0.35 * length(slip) / r) * (sunk / max(heft, 1e-5));
  v -= slip * (1.0 - exp(-drag * dt));
  var p = ball.pos.xyz + v * dt;

  // Floor, walls and furniture: nearest point of the columns around the ball.
  var spin = vec3<f32>(0.0);
  for (var k = 0u; k < 17u; k++) {
    let a = f32(k % 8u) * 0.785398;
    let ring = select(0.0, select(0.55, 1.0, k > 8u), k > 0u) * r;
    let q2 = p.xz + vec2<f32>(cos(a), sin(a)) * ring;
    let g2 = cellAt(q2);
    let q = vec3<f32>(q2.x, min(bed[at(g2.x, g2.y)].x, p.y), q2.y);
    let gap = p - q;
    let d = length(gap);
    if (d >= r) { continue; }
    var n = vec3<f32>(0.0, 1.0, 0.0);
    if (d > 1e-4) { n = gap / d; }
    p += n * (r - d);
    let into = dot(v, n);
    if (into < 0.0) { v -= n * into * select(1.0, 1.35, into < -0.4); }
    let along = v - n * dot(v, n);
    v -= along * (1.0 - exp(-0.8 * dt));
    spin = cross(n, along) / r;
  }
  for (var k = 0u; k < P.grid.z; k++) {
    if (k == id.x) { continue; }
    let gap = p - before[k].pos.xyz;
    let d = length(gap);
    let reach = r + before[k].pos.w;
    if (d >= reach || d < 1e-4) { continue; }
    let n = gap / d;
    let other = before[k].vel.w * pow(before[k].pos.w, 3.0);
    let own = ball.vel.w * r * r * r;
    let give = other / (other + own);
    p += n * (reach - d) * give;
    let into = dot(v - before[k].vel.xyz, n);
    if (into < 0.0) { v -= n * into * 1.6 * give; }
  }
  let edge = P.domain.xy + vec2<f32>(P.grid.xy) * cell;
  if (p.x < P.domain.x + r || p.x > edge.x - r) { v.x = -0.4 * v.x; }
  if (p.z < P.domain.y + r || p.z > edge.y - r) { v.z = -0.4 * v.z; }
  p.x = clamp(p.x, P.domain.x + r, edge.x - r);
  p.z = clamp(p.z, P.domain.y + r, edge.y - r);

  if (dot(spin, spin) == 0.0) { spin = vec3<f32>(v.z, 0.0, -v.x) * 0.35 / r; }
  let h = spin * dt * 0.5;
  let q = ball.rot;
  let turned = q + vec4<f32>(h * q.w + cross(h, q.xyz), -dot(h, q.xyz));
  ball.pos = vec4<f32>(p, r);
  ball.vel = vec4<f32>(v, ball.vel.w);
  ball.rot = turned / max(length(turned), 1e-6);
  balls[id.x] = ball;
}
`;

/**
 * Turns the simulation into something to draw. The surface is carried a few cells into anything
 * standing in the water, where the object hides it, so no dry ring shows around coarse obstacles.
 */
export const WATER_PUBLISH_WGSL = /* wgsl */ `
${COMMON}
@group(0) @binding(1) var<storage, read> bed: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read> depth: array<f32>;
@group(0) @binding(3) var<storage, read> pushed: array<f32>;
@group(0) @binding(4) var<storage, read_write> seen: array<vec2<f32>>;    // surface height, reach
@group(0) @binding(5) var<storage, read_write> fresh: array<vec2<f32>>;
@group(0) @binding(6) var surfaceMap: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8)
fn extend_surface(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= P.grid.x || id.y >= P.grid.y) { return; }
  let c = at(id.x, id.y);
  let d = depth[c] + pushed[c];
  // Water that runs up a wall is drawn at the height of the water beside it instead: the coarse bed
  // would make shards of it. Furniture that is under water draws its own.
  let climbs = bed[c].y > 0.5 && bed[c].x > P.level.x + 0.02;
  if (d > 0.0015 && !climbs) { fresh[c] = vec2<f32>(bed[c].x + d, 1.0); return; }
  if (bed[c].y > 0.5) {
    var sum = 0.0;
    var hits = 0.0;
    var reach = 0.0;
    for (var dz = -1; dz <= 1; dz++) {
      for (var dx = -1; dx <= 1; dx++) {
        let x = i32(id.x) + dx;
        let z = i32(id.y) + dz;
        if (x < 0 || z < 0 || x >= i32(P.grid.x) || z >= i32(P.grid.y)) { continue; }
        let s = seen[at(u32(x), u32(z))];
        if (s.y <= 0.0) { continue; }
        sum += s.x;
        hits += 1.0;
        reach = max(reach, s.y);
      }
    }
    // Reach runs from 1 at the water down to just above 0.5, which still reads as wet: about as far
    // as the coarse bed can be off. A wave against a wall stops at the wall instead of rising in it.
    if (hits > 0.0 && reach > 0.6) { fresh[c] = vec2<f32>(min(sum / hits, P.level.x + 0.05), reach - 0.07); return; }
  }
  fresh[c] = vec2<f32>(bed[c].x, 0.0);
}

/**
 * Water that stands free at the edge of a scan is drawn like a drop: a quarter ellipse from its full
 * height down to the floor.
 */
fn rounded(height: f32, rim: f32) -> f32 {
  if (rim >= 1.0) { return height; }
  let k = 1.0 - rim;
  return P.sun.w + (height - P.sun.w) * sqrt(max(0.0, 1.0 - k * k));
}

fn level_at(x: i32, z: i32, own: f32) -> f32 {
  let cx = u32(clamp(x, 0, i32(P.grid.x) - 1));
  let cz = u32(clamp(z, 0, i32(P.grid.y) - 1));
  let c = at(cx, cz);
  let s = fresh[c];
  return rounded(select(own, s.x, s.y > 0.5), bed[c].z);
}

/**
 * A light breeze: height and slope of a few small crossing waves. They only change how the water
 * looks and bends light, so a pool that has settled still has a living surface and caustics.
 */
fn breeze(p: vec2<f32>, t: f32) -> vec3<f32> {
  var sum = vec3<f32>(0.0);
  for (var k = 0u; k < 7u; k++) {
    let f = f32(k);
    let angle = 0.7 + f * 2.399963;
    let wave = 6.28318 / (0.62 / (1.0 + f * 0.33));
    let dir = vec2<f32>(cos(angle), sin(angle));
    // Deep-water ripples: short ones crawl, long ones run.
    let phase = dot(dir, p) * wave - sqrt(9.81 * wave) * 0.42 * t + f * 1.7;
    let steep = 0.021 * (0.75 + 0.25 * sin(t * 0.31 + f * 2.1 + dot(p, dir.yx) * 0.9));
    sum += vec3<f32>(sin(phase) / wave, cos(phase) * dir) * steep;
  }
  return sum;
}

/** The same in a pool under an open sky: more waves of more sizes, so the light on its floor never makes a lattice. */
fn poolBreeze(spot: vec2<f32>, t: f32) -> vec3<f32> {
  let p = spot + 0.12 * vec2<f32>(sin(spot.y * 1.7 + t * 0.21), sin(spot.x * 2.1 - t * 0.17));
  var sum = vec3<f32>(0.0);
  for (var k = 0u; k < 14u; k++) {
    let f = f32(k);
    let angle = 0.4 + f * 2.399963;
    let wave = 6.28318 / (0.95 * pow(0.885, f));
    let dir = vec2<f32>(cos(angle), sin(angle));
    let phase = dot(dir, p) * wave - sqrt(9.81 * wave) * 0.62 * t + f * 2.7;
    let steep = 0.017 * (0.62 + 0.38 * sin(t * 0.23 + f * 1.9 + dot(p, dir.yx) * 0.7));
    sum += vec3<f32>(sin(phase) / wave, cos(phase) * dir) * steep;
  }
  return sum;
}

@compute @workgroup_size(8, 8)
fn publish(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= P.grid.x || id.y >= P.grid.y) { return; }
  let c = at(id.x, id.y);
  let s = fresh[c];
  seen[c] = s;
  let x = i32(id.x);
  let z = i32(id.y);
  var slope = vec2<f32>(0.0);
  var height = s.x;
  if (s.y > 0.5) {
    // Sobel, so single-cell noise does not sparkle.
    let l = level_at(x - 1, z - 1, s.x) + 2.0 * level_at(x - 1, z, s.x) + level_at(x - 1, z + 1, s.x);
    let r = level_at(x + 1, z - 1, s.x) + 2.0 * level_at(x + 1, z, s.x) + level_at(x + 1, z + 1, s.x);
    let u = level_at(x - 1, z - 1, s.x) + 2.0 * level_at(x, z - 1, s.x) + level_at(x + 1, z - 1, s.x);
    let d = level_at(x - 1, z + 1, s.x) + 2.0 * level_at(x, z + 1, s.x) + level_at(x + 1, z + 1, s.x);
    slope = vec2<f32>(r - l, d - u) / (8.0 * P.domain.z);
    // A thin film has no room for waves.
    let blown = select(breeze(cellCenter(id.x, id.y), P.photon.w), poolBreeze(cellCenter(id.x, id.y), P.photon.w), P.pool.x > 0.5);
    let air = blown * smoothstep(0.01, 0.12, s.x - min(bed[c].x, s.x - 0.12 * bed[c].y)) * P.open.y;
    height = rounded(height + air.x, bed[c].z);
    slope += air.yz;
  }
  else if (drains(bed[c].y)) {
    // Over the lip of a dam the sheet ends level instead of following the wall down.
    height = 0.0;
    var hits = 0.0;
    for (var k = 0; k < 9; k++) {
      let near = fresh[at(u32(clamp(x + k % 3 - 1, 0, i32(P.grid.x) - 1)), u32(clamp(z + k / 3 - 1, 0, i32(P.grid.y) - 1)))];
      if (near.y > 0.5) { height += near.x; hits += 1.0; }
    }
    height = select(P.level.x, height / max(hits, 1.0), hits > 0.0);
  }
  else if (bed[c].y > 0.5 || bed[c].x > 40.0) {
    // Inside walls and past the edge of the scan the surface folds down to the floor, like the side
    // of a slab. Climbing to the height of the wall would raise a curtain instead.
    height = P.sun.w;
  }
  textureStore(surfaceMap, vec2<i32>(x, z), vec4<f32>(height, select(0.0, 1.0, s.y > 0.5), slope));
}
`;

/**
 * Caustics by tracing light down instead of gathering it up from a flat floor.
 *
 * Every photon enters the water on an even grid, bends at the surface, lands on the real bed and
 * leaves its energy there. Still water lands exactly one unit on every texel, so 1 means "as lit as
 * it was", more is a bright line and less is the shade next to it.
 */
export const WATER_CAUSTICS_WGSL = /* wgsl */ `
${COMMON}
@group(0) @binding(1) var<storage, read> bed: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read_write> landed: array<atomic<u32>>;
@group(0) @binding(3) var<storage, read> balls: array<Ball>;
@group(0) @binding(4) var surfaceMap: texture_2d<f32>;
@group(0) @binding(5) var smooth_sampler: sampler;
@group(0) @binding(6) var causticMap: texture_storage_2d<rgba16float, write>;

const UNIT = 256.0;
/** Ripples bend light this many times more than real ones, so ankle-deep water still shows a pattern. */
const BEND = 2.0;

/** Bed height, with cells past the edge of the scan read as floor. */
fn ground(c: u32) -> f32 { return select(bed[c].x, P.sun.w, bed[c].x > 40.0); }

fn bedNear(p: vec2<f32>) -> f32 {
  let g = clamp((p - P.domain.xy) / P.domain.z - 0.5, vec2<f32>(0.0), vec2<f32>(P.grid.xy) - 1.001);
  let i = vec2<u32>(g);
  let f = fract(g);
  let c = at(i.x, i.y);
  return mix(mix(ground(c), ground(c + 1u), f.x), mix(ground(c + P.grid.x), ground(c + P.grid.x + 1u), f.x), f.y);
}

fn walled(p: vec2<f32>) -> bool {
  let g = (p - P.domain.xy) / P.domain.z;
  if (any(g < vec2<f32>(0.0)) || any(g >= vec2<f32>(P.grid.xy))) { return true; }
  return bed[at(u32(g.x), u32(g.y))].y > 0.5;
}

fn deposit(x: i32, z: i32, energy: f32) {
  if (x < 0 || z < 0 || x >= i32(P.caustic.x) || z >= i32(P.caustic.y)) { return; }
  atomicAdd(&landed[u32(z) * P.caustic.x + u32(x)], u32(energy * UNIT + 0.5));
}

fn shaded(origin: vec3<f32>, dir: vec3<f32>, reach: f32) -> f32 {
  var light = 1.0;
  for (var b = 0u; b < P.grid.z; b++) {
    let to = balls[b].pos.xyz - origin;
    let s = clamp(dot(to, dir), 0.0, reach);
    let r = balls[b].pos.w;
    light *= smoothstep(r * 0.93, r * 1.04, length(to - dir * s));
  }
  return light;
}

@compute @workgroup_size(8, 8)
fn photons(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= P.caustic.z || id.y >= P.caustic.w) { return; }
  let p = P.domain.xy - P.photon.z + (vec2<f32>(id.xy) + 0.5) * P.photon.y;
  // The walls of a pool keep out the light that lands beside it, and their edge shades the water behind.
  if (P.pool.x > 0.5 && (walled(p) || walled(p + P.sun.xz / P.sun.y * P.pool.y))) { return; }
  let uv = (p - P.domain.xy) / (vec2<f32>(P.grid.xy) * P.domain.z);
  let sun = P.sun.xyz;
  var top = P.level.x;
  var n = vec3<f32>(0.0, 1.0, 0.0);
  if (all(uv > vec2<f32>(0.0)) && all(uv < vec2<f32>(1.0))) {
    let s = textureSampleLevel(surfaceMap, smooth_sampler, uv, 0.0);
    // Dry ground sends light on as if the water were flat there: the scan already has its shadow.
    if (s.y > 0.5) {
      top = s.x;
      n = normalize(vec3<f32>(-s.z, 1.0, -s.w));
    }
  }
  let facing = dot(sun, n);
  if (facing <= 0.0) { return; }
  let straight = refract(-sun, vec3<f32>(0.0, 1.0, 0.0), 0.75);
  let ray = normalize(straight + (refract(-sun, n, 0.75) - straight) * BEND);
  let down = max(-ray.y, 0.1);
  var far = max(0.0, top - bedNear(p)) / down;
  far = max(0.0, top - bedNear(p + ray.xz * far)) / down;
  far = max(0.0, top - bedNear(p + ray.xz * far)) / down;
  let start = vec3<f32>(p.x, top, p.y);
  var energy = facing / (n.y * sun.y);
  energy *= shaded(start, sun, 20.0) * shaded(start, ray, far);
  if (energy <= 0.0) { return; }
  let q = (p + ray.xz * far - P.domain.xy) / P.photon.x - 0.5;
  let i = floor(q);
  let f = q - i;
  let x = i32(i.x);
  let z = i32(i.y);
  deposit(x, z, energy * (1.0 - f.x) * (1.0 - f.y));
  deposit(x + 1, z, energy * f.x * (1.0 - f.y));
  deposit(x, z + 1, energy * (1.0 - f.x) * f.y);
  deposit(x + 1, z + 1, energy * f.x * f.y);
}

fn lightAt(x: i32, z: i32) -> f32 {
  let cx = u32(clamp(x, 0, i32(P.caustic.x) - 1));
  let cz = u32(clamp(z, 0, i32(P.caustic.y) - 1));
  return f32(atomicLoad(&landed[cz * P.caustic.x + cx]));
}

@compute @workgroup_size(8, 8)
fn resolve(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= P.caustic.x || id.y >= P.caustic.y) { return; }
  let x = i32(id.x);
  let z = i32(id.y);
  var sum = lightAt(x, z) * 4.0;
  sum += (lightAt(x - 1, z) + lightAt(x + 1, z) + lightAt(x, z - 1) + lightAt(x, z + 1)) * 2.0;
  sum += lightAt(x - 1, z - 1) + lightAt(x + 1, z - 1) + lightAt(x - 1, z + 1) + lightAt(x + 1, z + 1);
  let perTexel = (P.photon.x * P.photon.x) / (P.photon.y * P.photon.y);
  // Anything that sticks out of the water is seen as the floor it stands on: looking through the
  // water at its foot, the coarse height map would otherwise bend the view up its side.
  var floorY = bedNear(P.domain.xy + (vec2<f32>(id.xy) + 0.5) * P.photon.x);
  if (P.open.w < 0.5) {
    floorY = mix(floorY, P.sun.w, smoothstep(P.level.x - 0.06, P.level.x, floorY) * step(P.sun.w + 0.08, P.level.x));
  }
  textureStore(causticMap, vec2<i32>(x, z), vec4<f32>(sum / (16.0 * UNIT * perTexel), floorY, 0.0, 1.0));
}
`;
