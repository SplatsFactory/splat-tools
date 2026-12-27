import * as THREE from 'three';
import { MeshBasicNodeMaterial } from 'three/webgpu';
import { Fn, attribute, cameraPosition, cameraProjectionMatrix, cameraViewMatrix, float, length, mix, mx_noise_float, normalize, positionLocal, smoothstep, step, uniform, varying, vec3, vec4 } from 'three/tsl';
import type { PoolFloor } from '@splat-tools/io';
import { BASIN_FROM, WATER_PASS, type WaterShading } from './waterShading';

/** The floor and walls of a pool. */
export interface PoolBasin {
  readonly floor: PoolFloor;
  readonly outline: readonly (readonly [number, number])[];
  /** Height of the coping, which the walls reach up to. */
  readonly rim: number;
  /** Height the water stood at when it was scanned. The tiles run along it. */
  readonly waterline: number;
  readonly floorY: number;
  readonly color: string;
  readonly tiles: string;
  readonly coping: string;
}

/** How far the tiles reach down from the waterline, in meters, and up, as a share of the way to the coping. */
const TILES_DOWN = 0.12;
const TILES_UP = 0.5;
/** Over the tiles the wall stands back this much of that height, behind whatever the scan has of the coping's face. */
const BACK = 0.8;
/** Walls that turn less than this between two points of the outline are drawn round. */
const ROUND = Math.cos(THREE.MathUtils.degToRad(40));

/** Draws the basin: seen through the water, over it where the water is low, and in the mirror image. */
export class Basin {
  readonly mesh: THREE.Mesh;

  constructor(shading: WaterShading, basin: PoolBasin) {
    this.mesh = new THREE.Mesh(shape(basin), createMaterial(shading, basin));
    this.mesh.name = 'PoolBasin';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 4;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    (this.mesh.material as THREE.Material).dispose();
  }
}

const NOWHERE = new THREE.Vector3();

/** Every face looks into the pool, so from outside one looks through the near wall. */
function shape({ floor, outline, rim, waterline, floorY }: PoolBasin): THREE.BufferGeometry {
  const at: number[] = [];
  const normals: number[] = [];
  const face = (points: readonly THREE.Vector3[], out: readonly THREE.Vector3[]) => {
    const [a, b, c] = points;
    const turned = new THREE.Vector3().subVectors(b, a).cross(new THREE.Vector3().subVectors(c, a)).dot(out[0]) < 0;
    for (const k of turned ? [0, 2, 1] : [0, 1, 2]) {
      at.push(...points[k].toArray());
      normals.push(...out[k].toArray());
    }
  };
  const quad = (p: THREE.Vector3, q: THREE.Vector3, r: THREE.Vector3, s: THREE.Vector3, na: THREE.Vector3, nb: THREE.Vector3) => {
    face([p, q, r], [na, nb, nb]);
    face([p, r, s], [na, nb, na]);
  };
  const up = new THREE.Vector3(0, 1, 0);
  for (const part of floor.parts) {
    const points = part.outline.map(([x, z]) => new THREE.Vector2(x, z));
    for (const [a, b, c] of THREE.ShapeUtils.triangulateShape(points, [])) {
      face([a, b, c].map((k) => new THREE.Vector3(points[k].x, part.heightAt(points[k].x, points[k].y), points[k].y)), [up, up, up]);
    }
  }
  for (const { from, to, low, high } of floor.risers) {
    // Steps rise away from the open floor, so their faces look back down it.
    const n = new THREE.Vector3(to[1] - from[1], 0, from[0] - to[0]).normalize();
    const [x, z] = [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2];
    if (floor.heightAt(x + n.x * 1e-3, z + n.z * 1e-3) > floor.heightAt(x - n.x * 1e-3, z - n.z * 1e-3)) n.negate();
    const corner = ([cx, cz]: readonly [number, number], y: number) => new THREE.Vector3(cx, y, cz);
    quad(corner(from, low), corner(to, low), corner(to, high), corner(from, high), n, n);
  }
  const count = outline.length;
  const around = outline.reduce((sum, [x, z], k) => sum + x * outline[(k + 1) % count][1] - outline[(k + 1) % count][0] * z, 0) > 0 ? 1 : -1;
  const inward = outline.map(([x, z], k) => {
    const [bx, bz] = outline[(k + 1) % count];
    return new THREE.Vector3(-(bz - z) * around, 0, (bx - x) * around).normalize();
  });
  const between = (a: THREE.Vector3, b: THREE.Vector3, own: THREE.Vector3) => (a.dot(b) > ROUND ? a.clone().add(b).normalize() : own);
  const top = waterline + (rim - waterline) * TILES_UP;
  // Which way a corner moves when the wall behind it stands back.
  const corner = outline.map((_, k) => inward[(k + count - 1) % count].clone().add(inward[k]).normalize().multiplyScalar(-(rim - top) * BACK));
  outline.forEach(([ax, az], k) => {
    const next = (k + 1) % count;
    const [bx, bz] = outline[next];
    const [na, nb] = [between(inward[(k + count - 1) % count], inward[k], inward[k]), between(inward[k], inward[next], inward[k])];
    const at = (y: number, back: boolean) => [new THREE.Vector3(ax, y, az).add(back ? corner[k] : NOWHERE), new THREE.Vector3(bx, y, bz).add(back ? corner[next] : NOWHERE)] as const;
    const [[a0, b0], [a1, b1], [a2, b2], [a3, b3]] = [at(floorY - 0.01, false), at(top, false), at(top, true), at(rim, true)];
    quad(a0, b0, b1, a1, na, nb);
    quad(a1, b1, b2, a2, up, up);
    quad(a2, b2, b3, a3, na, nb);
  });
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(at, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  return geometry;
}

function createMaterial(shading: WaterShading, { color, tiles, coping, waterline, rim }: PoolBasin): MeshBasicNodeMaterial {
  const material = new MeshBasicNodeMaterial();
  const plain = uniform(new THREE.Color(color));
  const band = uniform(new THREE.Color(tiles));
  const stone = uniform(new THREE.Color(coping));
  const top = waterline + (rim - waterline) * TILES_UP;
  const vWorld = varying(vec3(0), 'vBasinWorld');
  const vNormal = varying(vec3(0), 'vBasinNormal');
  material.vertexNode = Fn(() => {
    vWorld.assign(positionLocal);
    vNormal.assign(attribute('normal', 'vec3'));
    return cameraProjectionMatrix.mul(cameraViewMatrix.mul(vec4(positionLocal, 1)));
  })();
  material.colorNode = Fn(() => {
    const n = normalize(vNormal).toVar();
    // Plaster is never one even color.
    const worn = mx_noise_float(vWorld.mul(1.3)).mul(0.07).add(mx_noise_float(vWorld.mul(6)).mul(0.035)).add(1);
    const upright = smoothstep(0.7, 0.3, n.y);
    const tiled = smoothstep(waterline - TILES_DOWN - 0.004, waterline - TILES_DOWN + 0.004, vWorld.y).mul(upright);
    const base = mix(mix(vec3(plain as never).mul(worn), vec3(band as never), tiled), vec3(stone as never).mul(worn), step(top, vWorld.y));
    // Beside its color, the view into the water keeps how far away the basin is.
    const far = shading.pass.equal(WATER_PASS.below).select(length(cameraPosition.sub(vWorld)).add(BASIN_FROM), float(1));
    return vec4(shading.inBasin(vWorld, n, base, float(1).sub(upright)), far);
  })();
  material.blending = THREE.NoBlending;
  return material;
}
