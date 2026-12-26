import * as THREE from 'three';
import type { Node, StorageTexture } from 'three/webgpu';
import {
  Discard,
  Fn,
  If,
  abs,
  cameraPosition,
  clamp,
  dot,
  exp,
  float,
  max,
  mix,
  normalize,
  refract,
  smoothstep,
  texture,
  uniform,
  vec2,
  vec3,
  vec4
} from 'three/tsl';
import type { SplatShading } from '../../splat/WebGPUSplatMesh';
import type { WaterSim } from './WaterSim';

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

  readonly surfaceTexture: ReturnType<typeof texture>;
  readonly causticTexture: ReturnType<typeof texture>;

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
    shade: (world, color) => this.shade(world, color)
  };

  shade(world: Vec3Node, color: Vec3Node): Vec3Node {
    const out = color.toVar();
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
      const s = this.surfaceAt(uv).toVar();
      const wet = inside.and(s.y.greaterThan(0.5));
      // Near the shore the scene keeps drawing just under the surface. The surface hides it wherever
      // it is drawn, so the two never leave a gap between them.
      // Points under the floor stay too: seen from the dry side there is no water in front of them,
      // and from above the surface hides them anyway.
      const bedY = this.causticAt(uv).y;
      const covered = wet.and(world.y.lessThan(s.x.sub(0.02))).and(world.y.greaterThan(bedY.sub(0.015)));
      // The view into the water keeps a little more than what is under it, so a shore a few
      // millimeters deep still has a floor to show.
      const near = inside.and(s.y.greaterThan(0.01)).and(world.y.lessThan(s.x.add(0.05)));
      If(covered.and(isBelow.not()).or(isBelow.and(near.not())), () => {
        Discard();
      });
      If(isBelow, () => {
        out.assign(this.underwater(world, color, s.x));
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

/** Builds the color of the water surface, for the top and for the cut sides of the tank. */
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

  /**
   * What is seen looking from `from` along `ray` until it meets the bed. `firm` fades the bending
   * out where the surface folds down to dry ground and has no flat top to bend light.
   */
  const lookDown = (from: Vec3Node, ray: Vec3Node, firm: FloatNode): Vec3Node => {
    const down = max(ray.y.negate(), float(0.12));
    const region = shading.region;
    const reach = (t: FloatNode) => {
      const at = clamp(from.xz.add(ray.xz.mul(t)), region.xy, region.xy.add(region.zw));
      return max(float(0), from.y.sub(shading.causticAt(shading.uvAt(at)).y)).div(down);
    };
    const t0 = reach(float(0)).toVar();
    const t1 = reach(t0).toVar();
    const hit = vec3(from.add(ray.mul(t1))).toVar();
    const held = clamp(hit.xz, region.xy, region.xy.add(region.zw));
    // Bending can point off screen, where nothing was drawn. Straighten the view out near the edge.
    const bent = project(viewProjection, vec3(held.x, hit.y, held.y)).toVar();
    const inset = float(0.5).sub(max(abs(bent.x.sub(0.5)), abs(bent.y.sub(0.5))));
    const uv = mix(project(viewProjection, from), bent, smoothstep(0, 0.07, inset).mul(firm)).toVar();
    const seen = belowTexture.sample(clamp(uv, vec2(0.002), vec2(0.998))).level(float(0)) as unknown as Vec4Node;
    const through = exp(shading.absorb.mul(t1.mul(2)).negate());
    const murk = vec3(shading.tint).mul(vec3(1).sub(through)).add(vec3(shading.tint).mul(0.5));
    return seen.xyz.add(murk.mul(float(1).sub(clamp(seen.w, 0, 1))));
  };

  const top = Fn(([world]: [Vec3Node]) => {
    const uv = shading.uvAt(world.xz).toVar();
    const s = shading.surfaceAt(uv).toVar();
    // Drawn all the way down to the first dry cell, so the front of a wave has no hole under it.
    If(s.y.lessThan(0.02), () => {
      Discard();
    });
    const n = normalize(vec3(s.z.negate(), 1, s.w.negate())).toVar();
    const toEye = normalize(cameraPosition.sub(world)).toVar();
    const facing = clamp(dot(n, toEye), 0.02, 1);
    const deep = lookDown(world, refract(toEye.negate(), n, float(0.75)), smoothstep(0.5, 1, s.y));

    // Mirror image: march a little along the reflected ray, then look that point up.
    const bounced = toEye.negate().add(n.mul(facing.mul(2))).toVar();
    const seenAt = world.add(vec3(bounced.x, abs(bounced.y), bounced.z).mul(1.6));
    const muv = project(mirrorViewProjection, seenAt);
    const m = mirrorTexture.sample(clamp(muv, vec2(0.002), vec2(0.998))).level(float(0)) as unknown as Vec4Node;
    const skyColor = vec3(sky).mul(float(0.35).add(clamp(bounced.y, 0, 1).mul(0.65)));
    const mirrored = m.xyz.add(skyColor.mul(float(1).sub(clamp(m.w, 0, 1))));

    const fresnel = float(0.02).add(float(0.98).mul(float(1).sub(facing).pow(5)));
    const sparkle = max(dot(bounced, shading.sun), 0).pow(900).mul(14).mul(glint);
    // A film a few millimeters deep neither bends nor mirrors much, so shores fade in softly.
    const depth = s.x.sub(shading.causticAt(uv).y);
    const body = smoothstep(0.001, 0.012, depth);
    return mix(deep, mirrored, fresnel.mul(body)).add(vec3(1, 0.95, 0.86).mul(sparkle).mul(body));
  });

  const side = Fn(([world, outward]: [Vec3Node, Vec3Node]) => {
    const inset = vec3(world.sub(outward.mul(0.01))).toVar();
    const s = shading.surfaceAt(shading.uvAt(inset.xz)).toVar();
    If(s.y.lessThan(0.5).or(world.y.greaterThan(s.x)), () => {
      Discard();
    });
    const toEye = normalize(cameraPosition.sub(world)).toVar();
    const facing = clamp(dot(outward, toEye), 0.02, 1);
    const deep = lookDown(world, refract(toEye.negate(), outward, float(0.75)), float(1));
    const fresnel = float(0.02).add(float(0.98).mul(float(1).sub(facing).pow(5)));
    return mix(deep, vec3(sky).mul(0.5), fresnel);
  });

  return { top, side, glint, sky };
}
