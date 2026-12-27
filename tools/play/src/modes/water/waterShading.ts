import * as THREE from 'three';
import type { Node, StorageTexture } from 'three/webgpu';
import {
  Break,
  Discard,
  Fn,
  If,
  Loop,
  abs,
  cameraPosition,
  clamp,
  dot,
  exp,
  float,
  fwidth,
  length,
  max,
  min,
  mix,
  normalize,
  refract,
  sin,
  smoothstep,
  texture,
  time,
  uniform,
  vec2,
  vec3,
  vec4
} from 'three/tsl';
import type { SplatShading } from '../../splat/WebGPUSplatMesh';
import type { BedMap } from './bedMap';
import type { MovingWater } from './movingWater';
import type { WaterSim } from './WaterSim';

/** In the view into the water, a basin's alpha is this plus how far away it is. Anything else has at most 1. */
export const BASIN_FROM = 2;

/** Which part of the scene a render pass draws. */
export const WATER_PASS = {
  /** Everything above the water; the surface covers the rest. */
  above: 0,
  /** Only what is under water, lit and tinted, for the surface to look down into. */
  below: 1,
  /** Only what is above the still water level, for the mirror image. */
  mirror: 2
} as const;

export type Vec3Node = Node<'vec3'>;
export type FloatNode = Node<'float'>;
type Vec2Node = Node<'vec2'>;
type Vec4Node = Node<'vec4'>;

/** Share of a surface's scanned color that came from direct sun, so shade never goes to black. */
const SUN_SHARE = 0.62;

function pastMap(bed?: BedMap): THREE.DataTexture {
  const from = bed?.past;
  const [w, h] = from ? [bed.nx, bed.nz] : [1, 1];
  // Half floats, because not every device can blend between full ones.
  const data = new Uint16Array(w * h);
  for (let i = 0; i < data.length; i++) data[i] = THREE.DataUtils.toHalfFloat(from?.[i] ?? -1e3);
  const map = new THREE.DataTexture(data, w, h, THREE.RedFormat, THREE.HalfFloatType);
  map.name = 'water-past';
  map.minFilter = map.magFilter = THREE.LinearFilter;
  map.needsUpdate = true;
  return map;
}

/** Values and lookups shared by the splats, the balls and the surface. */
export class WaterShading {
  readonly pass = uniform(0);
  readonly region = uniform(new THREE.Vector4(0, 0, 1, 1));
  /** Still-water height. */
  readonly level = uniform(0);
  /** Nothing is wet above this height. */
  readonly crest = uniform(0);
  /** Direction sunlight travels once it is under water. */
  readonly beam = uniform(new THREE.Vector3(0, -1, 0));
  readonly sun = uniform(new THREE.Vector3(0, 1, 0));
  readonly caustics = uniform(1);
  /** Light lost per meter, per color. */
  readonly absorb = uniform(new THREE.Vector3(0.55, 0.13, 0.08));
  /** Color the water itself glows with. */
  readonly tint = uniform(new THREE.Vector3(0.016, 0.105, 0.115));
  /** Steepness of wind ripples too fine for the grid. 0 on indoor water. */
  readonly ripples = uniform(0);
  /** Gravity the ripples run at. */
  readonly gravity = uniform(9.81);
  /** How close to an edge it runs over the scene still draws itself under the water. */
  readonly lipBand = uniform(0.07);
  /** How far above the water the view into it still draws. Rough ground pokes through a thin film. */
  readonly overlap = uniform(0.05);
  /** Rough distance to whatever the water mirrors. */
  readonly mirrorReach = uniform(1.6);
  /**
   * Whether the view into the water also draws the ground next to it, and the surface ends where the
   * ground comes through. A shallow pool needs both, or its shore is dark and follows the grid.
   */
  shallow = false;
  /** Whether the water stands in a basin with upright walls, which a look into it can meet. */
  walled = false;
  /** Height of the coping around it. */
  readonly rim = uniform(0);
  /** Colors the splats that running water added. */
  paint: MovingWater['paint'];

  readonly surfaceTexture: ReturnType<typeof texture>;
  readonly causticTexture: ReturnType<typeof texture>;
  /** Distance past the edge the water runs over. It stops there along a clean curve. */
  private readonly pastTexture = texture(pastMap());

  constructor(surfaceMap: StorageTexture, causticMap: StorageTexture) {
    this.surfaceTexture = texture(surfaceMap);
    this.causticTexture = texture(causticMap);
  }

  /** Points the lookups at a new simulation. */
  use(sim: WaterSim): void {
    this.surfaceTexture.value = sim.surfaceMap;
    this.causticTexture.value = sim.causticMap;
    const [w, d] = sim.size;
    this.region.value.set(sim.bed.x0, sim.bed.z0, w, d);
    this.pastTexture.value.dispose();
    this.pastTexture.value = pastMap(sim.bed);
    this.setSun(sim.sun);
  }

  setSun(sun: THREE.Vector3): void {
    this.sun.value.copy(sun);
    // Snell's law through flat water.
    const eta = 1 / 1.333;
    const k = 1 - eta * eta * (1 - sun.y * sun.y);
    this.beam.value.set(-sun.x * eta, -Math.sqrt(k), -sun.z * eta).normalize();
  }

  uvAt(p: Vec2Node): Vec2Node {
    return p.sub(this.region.xy).div(this.region.zw);
  }

  surfaceAt(uv: Vec2Node): Vec4Node {
    return this.surfaceTexture.sample(uv).level(float(0)) as unknown as Vec4Node;
  }

  causticAt(uv: Vec2Node): Vec4Node {
    return this.causticTexture.sample(uv).level(float(0)) as unknown as Vec4Node;
  }

  pastAt(uv: Vec2Node): FloatNode {
    return (this.pastTexture.sample(uv).level(float(0)) as unknown as Vec4Node).x;
  }

  dispose(): void {
    this.pastTexture.value.dispose();
  }

  /** Color of something at `world`, seen from the camera through the water above it. */
  underwater(world: Vec3Node, color: Vec3Node, surfaceY: FloatNode): Vec3Node {
    const under = max(float(0), surfaceY.sub(world.y));
    const uv = this.uvAt(world.xz);
    // The light passing here is on its way to a spot on the bed further along the beam.
    const above = max(float(0), world.y.sub(this.causticAt(uv).y));
    const drift = this.beam.xz.div(this.beam.y.negate()).mul(above);
    const landing = this.uvAt(world.xz.add(drift));
    const focused = this.causticAt(landing).x;
    // Rays only come together with depth: right under the surface the light is still even.
    const focus = under.div(under.add(above).add(0.02)).mul(this.caustics);
    const light = float(1).sub(SUN_SHARE).add(mix(float(1), clamp(focused, 0, 6), focus).mul(SUN_SHARE));
    const toEye = normalize(cameraPosition.sub(world));
    const slant = max(float(0.35), toEye.y);
    const path = under.mul(float(1).div(this.beam.y.negate()).add(float(1).div(slant)));
    const through = exp(this.absorb.mul(path).negate());
    return color.mul(light).mul(through).add(vec3(this.tint).mul(vec3(1).sub(through)));
  }

  /** Color of the floor or a wall of a pool, which faces along `n`. `level` is 1 on what lies flat. */
  inBasin(world: Vec3Node, n: Vec3Node, color: Vec3Node, level: FloatNode): Vec3Node {
    const uv = this.uvAt(world.xz).toVar();
    // The surface shows what is under water, so only the view into the water draws that. Thin ground
    // beside the pool would let it through. What stands over the water would hide some of that view.
    const water = this.surfaceAt(clamp(uv, vec2(0.004), vec2(0.996))).x.toVar();
    const hidden = this.pass
      .equal(WATER_PASS.below)
      .select(world.y.greaterThan(max(this.level, water).add(0.04)), world.y.lessThan(this.pass.equal(WATER_PASS.mirror).select(this.level, min(this.level, water).sub(0.05))));
    If(hidden, () => {
      Discard();
    });
    // Less of the sky reaches a corner, whether of a wall or of the floor.
    const wall = exp(this.pastAt(uv).negate().max(0).mul(-7)).mul(0.3).mul(level);
    const foot = exp(world.y.sub(this.causticAt(uv).y).max(0).mul(-7)).mul(0.3).mul(float(1).sub(level));
    const open = float(1).sub(wall).sub(foot);
    const dry = color.mul(open.mul(1 - SUN_SHARE).add(max(dot(n, this.sun), 0).div(this.sun.y).mul(SUN_SHARE)));
    const under = max(float(0), this.level.sub(world.y)).toVar();
    const above = max(float(0), world.y.sub(this.causticAt(uv).y));
    const drift = this.beam.xz.div(this.beam.y.negate()).mul(above);
    const lit = this.causticAt(clamp(this.uvAt(world.xz.add(drift)), vec2(0.004), vec2(0.996))).x;
    const focus = under.div(under.add(above).add(0.02)).mul(this.caustics);
    const direct = mix(float(1), clamp(lit, 0, 6), focus).mul(max(dot(n, this.beam.negate()), 0).div(this.beam.y.negate()));
    const wet = color.mul(open.mul(1 - SUN_SHARE).add(direct.mul(SUN_SHARE)));
    const slant = max(float(0.35), normalize(cameraPosition.sub(world)).y);
    const path = under.mul(float(1).div(this.beam.y.negate()).add(float(1).div(slant)));
    const through = exp(this.absorb.mul(path).negate());
    const seen = wet.mul(through).add(vec3(this.tint).mul(vec3(1).sub(through)));
    return mix(dry, seen, this.pass.equal(WATER_PASS.below).select(float(1), float(0)));
  }

  /** Clips a surface to the current pass and lights whatever is left under water. */
  readonly splats: SplatShading = {
    cull: (center, reach) => {
      const p = center;
      const lowest = p.y.sub(reach);
      const from = this.region.xy.sub(reach);
      const to = this.region.xy.add(this.region.zw).add(reach);
      const outside = p.x.lessThan(from.x).or(p.z.lessThan(from.y)).or(p.x.greaterThan(to.x)).or(p.z.greaterThan(to.y));
      const dry = lowest.greaterThan(this.crest).or(outside);
      const sunk = p.y.add(reach).lessThan(this.level);
      return this.pass
        .equal(WATER_PASS.below)
        .and(dry)
        .or(this.pass.equal(WATER_PASS.mirror).and(sunk));
    },
    shade: (world, color) => this.shade(world, this.paint?.(world, color) ?? color)
  };

  /** Dedicated mirror-pass shading: only clips below the still water level (and coping when walled), with zero extra lookups. */
  readonly mirrorSplats: SplatShading = {
    cull: (center, reach) => center.y.add(reach).lessThan(this.level),
    shade: (world, color) => {
      if (this.walled) {
        If(world.y.lessThan(this.rim.add(0.05)).and(this.pastAt(this.uvAt(world.xz)).lessThan(-0.015)), () => {
          Discard();
        });
      }
      If(world.y.lessThan(this.level), () => {
        Discard();
      });
      return color;
    }
  };

  /** Dedicated below-pass shading for a shallow pool's nearby splats: skips unused above/past lookups. */
  readonly belowSplats: SplatShading = {
    cull: (center, reach) => {
      const lowest = center.y.sub(reach);
      const from = this.region.xy.sub(reach);
      const to = this.region.xy.add(this.region.zw).add(reach);
      const outside = center.x.lessThan(from.x).or(center.z.lessThan(from.y)).or(center.x.greaterThan(to.x)).or(center.z.greaterThan(to.y));
      return lowest.greaterThan(this.crest).or(outside);
    },
    shade: (world, color) => this.shadeBelow(world, color)
  };

  shadeBelow(world: Vec3Node, color: Vec3Node): Vec3Node {
    const out = color.toVar();
    If(world.y.lessThan(this.crest), () => {
      const uv = this.uvAt(world.xz).toVar();
      const inside = uv.x
        .greaterThan(0)
        .and(uv.y.greaterThan(0))
        .and(uv.x.lessThan(1))
        .and(uv.y.lessThan(1));
      If(inside, () => {
        const s = this.surfaceAt(uv).toVar();
        const near = this.shallow
          ? world.y.lessThan(max(s.x, this.level).add(this.overlap))
          : s.y.greaterThan(0.01).and(world.y.lessThan(s.x.add(this.overlap)));
        If(near, () => {
          out.assign(this.underwater(world, color, s.x));
        }).Else(() => {
          Discard();
        });
      }).Else(() => {
        Discard();
      });
    }).Else(() => {
      Discard();
    });
    return out;
  }

  shade(world: Vec3Node, color: Vec3Node): Vec3Node {
    const out = color.toVar();
    if (this.walled) {
      // Soft splats of the deck reach out over the water. This cuts them off along the coping.
      If(world.y.lessThan(this.rim.add(0.05)).and(this.pastAt(this.uvAt(world.xz)).lessThan(-0.015)), () => {
        Discard();
      });
    }
    const isBelow = this.pass.equal(WATER_PASS.below);
    If(this.pass.equal(WATER_PASS.mirror), () => {
      If(world.y.lessThan(this.level), () => {
        Discard();
      });
    }).ElseIf(world.y.lessThan(this.crest), () => {
      const uv = this.uvAt(world.xz).toVar();
      const inside = uv.x
        .greaterThan(0)
        .and(uv.y.greaterThan(0))
        .and(uv.x.lessThan(1))
        .and(uv.y.lessThan(1));
      If(inside, () => {
        const s = this.surfaceAt(uv).toVar();
        If(isBelow, () => {
          const near = this.shallow
            ? world.y.lessThan(max(s.x, this.level).add(this.overlap))
            : s.y.greaterThan(0.01).and(world.y.lessThan(s.x.add(this.overlap)));
          If(near, () => {
            out.assign(this.underwater(world, color, s.x));
          }).Else(() => {
            Discard();
          });
        }).ElseIf(s.y.greaterThan(0.5), () => {
          // Near the shore the scene keeps drawing just under the surface. The surface hides it wherever
          // it is drawn, so the two never leave a gap between them.
          // Points under the floor stay too: seen from the dry side there is no water in front of them,
          // and from above the surface hides them anyway.
          If(world.y.lessThan(s.x.sub(0.02)), () => {
            const bedY = this.causticAt(uv).y;
            const upstream = this.pastAt(uv).lessThan(this.lipBand.negate());
            If(upstream.and(world.y.greaterThan(bedY.sub(0.015))), () => {
              Discard();
            });
          });
        });
      }).ElseIf(isBelow, () => {
        Discard();
      });
    }).ElseIf(isBelow, () => {
      Discard();
    });
    return out;
  }
}

/** Matrices and images the surface needs from the other passes. */
export interface WaterSurfaceInputs {
  readonly below: THREE.Texture;
  readonly mirror: THREE.Texture;
  readonly viewProjection: THREE.Matrix4;
  readonly mirrorViewProjection: THREE.Matrix4;
}

/**
 * Wind on open water: slope of the ripples a pixel can show, and in `z` the slope of those too fine
 * or too far away for it, which blur the reflection instead.
 */
function windRipples(p: Vec2Node, gravity: FloatNode): Vec3Node {
  const pixel = length(fwidth(p));
  const slope = vec2(0).toVar();
  const lost = float(0).toVar();
  for (let k = 0; k < 9; k++) {
    const wave = 0.045 * 1.42 ** k;
    const angle = 0.5 + 1.5 * (((k * 0.618034 + 0.31) % 1) - 0.5) * 2;
    const [dx, dz] = [Math.cos(angle), Math.sin(angle)];
    const dir = vec2(dx, dz);
    const turns = (Math.PI * 2) / wave;
    const phase = dot(dir, p).mul(turns).sub(time.mul(gravity.mul(turns).sqrt())).add(k * 1.9);
    // Crests bend a little, so they do not run as straight as rulers.
    const bend = sin(dot(vec2(-dz, dx), p).mul(turns * 0.31).add(k * 2.3)).mul(1.3);
    const shown = smoothstep(0.6, 0.22, pixel.div(wave));
    slope.addAssign(dir.mul(sin(phase.add(bend))).mul(shown));
    lost.addAssign(float(1).sub(shown));
  }
  // Gusts: patches of ruffled water next to calmer ones.
  const gust = sin(p.x.mul(0.8).add(sin(p.y.mul(0.63).add(time.mul(0.05))).mul(1.6)).add(time.mul(0.07)))
    .mul(sin(p.y.mul(1.07).sub(time.mul(0.045)).add(sin(p.x.mul(0.51)).mul(1.4))))
    .mul(0.42)
    .add(0.58);
  return vec3(slope.mul(gust), lost.sqrt().mul(gust));
}

/** Builds the color of the water surface. `s` is the surface there: height, reach, slope x and z. */
export function createSurfaceColor(shading: WaterShading, inputs: WaterSurfaceInputs) {
  const viewProjection = uniform(inputs.viewProjection);
  const mirrorViewProjection = uniform(inputs.mirrorViewProjection);
  const glint = uniform(1);
  const sky = uniform(new THREE.Vector3(0.32, 0.42, 0.55));
  const belowTexture = texture(inputs.below);
  const mirrorTexture = texture(inputs.mirror);

  const project = (matrix: Node<'mat4'>, p: Vec3Node): Vec2Node => {
    const clip = matrix.mul(vec4(p, 1));
    const ndc = clip.xy.div(max(clip.w, float(1e-4)));
    return vec2(ndc.x.mul(0.5).add(0.5), float(0.5).sub(ndc.y.mul(0.5)));
  };

  /** Bending can point off screen, where nothing was drawn. Straightens the view out near the edge. */
  const onScreen = (from: Vec3Node, to: Vec2Node, firm: FloatNode): Vec2Node => {
    const bent = to.toVar();
    const inset = float(0.5).sub(max(abs(bent.x.sub(0.5)), abs(bent.y.sub(0.5))));
    return mix(project(viewProjection, from), bent, smoothstep(0, 0.07, inset).mul(firm)).toVar();
  };
  const belowAt = (uv: Vec2Node): Vec4Node => belowTexture.sample(clamp(uv, vec2(0.002), vec2(0.998))).level(float(0)) as unknown as Vec4Node;

  /**
   * How far along `ray` the floor or a wall of a pool is. A step never goes past the nearest wall or
   * the floor straight down, and halves its way back out where a stair was in the way.
   */
  const meetBasin = (from: Vec3Node, ray: Vec3Node, down: FloatNode): FloatNode => {
    const flat = max(length(ray.xz), float(1e-4));
    const t = float(0).toVar();
    const open = float(0).toVar();
    Loop(9, () => {
      const at = from.add(ray.mul(t)).toVar();
      const uv = shading.uvAt(at.xz).toVar();
      const gap = min(shading.pastAt(uv).negate().div(flat), at.y.sub(shading.causticAt(uv).y).div(down)).toVar();
      If(gap.lessThan(0), () => {
        t.assign(open.add(t).mul(0.5));
      }).Else(() => {
        open.assign(t);
        t.addAssign(gap);
      });
    });
    return t;
  };

  /**
   * What is seen looking from `from` along `ray` until it meets the bed. `firm` fades the bending
   * out where the surface folds down to dry ground and has no flat top to bend light.
   */
  const lookDown = (from: Vec3Node, ray: Vec3Node, firm: FloatNode): Vec3Node => {
    const down = max(ray.y.negate(), float(0.12));
    if (shading.walled) {
      const hit = from.add(ray.mul(meetBasin(from, ray, down))).toVar();
      // Straight behind a corner of the pool, the bent view would land on the near side of that
      // corner. It bends less there, until it finds something behind the water it looks through.
      const own = length(from.sub(cameraPosition)).sub(0.1).add(BASIN_FROM);
      const to = project(viewProjection, hit).toVar();
      const bend = float(1).toVar();
      Loop(5, () => {
        // Looked up a little further on, so no edge of what is in front mixes into the color.
        const near = belowAt(onScreen(from, to, firm.mul(bend.add(0.06)))).w;
        If(near.lessThan(BASIN_FROM).or(near.greaterThan(own)), () => {
          Break();
        });
        bend.subAssign(0.2);
      });
      return belowAt(onScreen(from, to, firm.mul(max(bend, 0)))).xyz;
    }
    const region = shading.region;
    const reach = (t: FloatNode) => {
      const at = clamp(from.xz.add(ray.xz.mul(t)), region.xy, region.xy.add(region.zw));
      return max(float(0), from.y.sub(shading.causticAt(shading.uvAt(at)).y)).div(down);
    };
    const t0 = reach(float(0)).toVar();
    const t1 = reach(t0).toVar();
    const hit = vec3(from.add(ray.mul(t1))).toVar();
    const held = clamp(hit.xz, region.xy, region.xy.add(region.zw));
    const uv = onScreen(from, project(viewProjection, vec3(held.x, hit.y, held.y)), firm);
    const seen = belowAt(uv);
    const through = exp(shading.absorb.mul(t1.mul(2)).negate());
    const murk = vec3(shading.tint).mul(vec3(1).sub(through)).add(vec3(shading.tint).mul(0.5));
    return seen.xyz.add(murk.mul(float(1).sub(clamp(seen.w, 0, 1))));
  };

  const top = Fn(([world, s]: [Vec3Node, Vec4Node]) => {
    const uv = shading.uvAt(world.xz).toVar();
    // Drawn all the way down to the first dry cell, so the front of a wave has no hole under it.
    If(s.y.lessThan(0.02).or(shading.pastAt(uv).greaterThan(0)), () => {
      Discard();
    });
    if (shading.shallow) {
      If(s.x.lessThan(shading.causticAt(uv).y.add(0.0005)), () => {
        Discard();
      });
    }
    const wind = vec3(0).toVar();
    If(shading.ripples.greaterThan(0), () => {
      wind.assign(windRipples(world.xz, shading.gravity).mul(shading.ripples));
    });
    // Rings on a pool this small are finer than its grid, which flattens them.
    const steep = shading.shallow ? 2.4 : 1;
    const n = normalize(vec3(s.z.mul(steep).add(wind.x).negate(), 1, s.w.mul(steep).add(wind.y).negate())).toVar();
    const toEye = normalize(cameraPosition.sub(world)).toVar();
    const facing = clamp(dot(n, toEye), 0.02, 1);
    const deep = lookDown(world, refract(toEye.negate(), n, float(0.75)), smoothstep(0.5, 1, s.y));

    // Mirror image: march a little along the reflected ray, then look that point up.
    const bounced = toEye.negate().add(n.mul(facing.mul(2))).toVar();
    const seenAt = world.add(vec3(bounced.x, abs(bounced.y), bounced.z).mul(shading.mirrorReach));
    const muv = project(mirrorViewProjection, seenAt).toVar();
    const mirrorAt = (dy: FloatNode) =>
      mirrorTexture.sample(clamp(muv.add(vec2(0, dy)), vec2(0.002), vec2(0.998))).level(float(0)) as unknown as Vec4Node;
    const m = mirrorAt(float(0)).toVar();
    If(wind.z.greaterThan(0.004), () => {
      // Ripples too small to draw smear reflections up and down.
      for (const k of [-1, -0.62, -0.3, 0.3, 0.62, 1]) m.addAssign(mirrorAt(wind.z.mul(0.55 * k)));
      m.divAssign(7);
    });
    const skyColor = vec3(sky).mul(float(0.35).add(clamp(bounced.y, 0, 1).mul(0.65)));
    const mirrored = m.xyz.add(skyColor.mul(float(1).sub(clamp(m.w, 0, 1)))).toVar();

    const fresnel = float(0.02).add(float(0.98).mul(float(1).sub(facing).pow(5)));
    const sparkle = max(dot(bounced, shading.sun), 0).pow(900).mul(14).mul(glint).toVar();
    // A film a few millimeters deep neither bends nor mirrors much, so shores fade in softly.
    const depth = s.x.sub(shading.causticAt(clamp(uv, vec2(0), vec2(1))).y);
    const body = smoothstep(0.001, 0.012, depth);
    if (shading.shallow) {
      // Daylight from above the splat is far brighter than anything in it, and shows where rings
      // lean. A step in a thin film is no ring.
      const calm = smoothstep(0.008, 0.03, depth).mul(smoothstep(0.5, 0.25, length(s.zw)));
      const flat = smoothstep(0.62, 0.95, toEye.y);
      const leaning = max(smoothstep(0.62, 0.95, bounced.y).sub(flat), 0);
      mirrored.addAssign(vec3(sky).mul(leaning.mul(calm).mul(8).add(flat.mul(smoothstep(0.01, 0.16, depth)).mul(3))));
      sparkle.mulAssign(calm);
    }
    return mix(deep, mirrored, fresnel.mul(body)).add(vec3(1, 0.95, 0.86).mul(sparkle).mul(body));
  });

  return { top, glint, sky };
}
