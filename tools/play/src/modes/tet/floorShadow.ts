import * as THREE from 'three';
import type { SplatTetBinding, TetCageData } from './types';

const CELLS = 80;
/** Side of the shadowed square of floor, in meters. The walls stand at 1.4 m. */
const SIDE = 2.8;
/** Shadows fade as the object rises: at this height one is about a third as dark. */
const FADE_HEIGHT = 0.12;
const DARKEST = 0.72;

/**
 * Darkness on the floor under a set of points, 0 to 1, row by row from the far left corner.
 * Low points give small dark spots, high points wide faint ones.
 */
export function shadeFloor(points: Float32Array, out: Float32Array, cells = CELLS, side = SIDE): void {
  out.fill(0);
  const cell = side / cells;
  for (let i = 0; i < points.length; i += 3) {
    const h = Math.max(0, points[i + 1]);
    const dark = Math.exp(-h / FADE_HEIGHT);
    if (!(dark > 0.01)) continue;
    const reach = 0.035 + h * 0.35;
    const u = (points[i] + side / 2) / cell - 0.5;
    const v = (points[i + 2] + side / 2) / cell - 0.5;
    const r = reach / cell;
    for (let y = Math.max(0, Math.ceil(v - r)); y <= Math.min(cells - 1, Math.floor(v + r)); y++) {
      for (let x = Math.max(0, Math.ceil(u - r)); x <= Math.min(cells - 1, Math.floor(u + r)); x++) {
        const d = ((x - u) ** 2 + (y - v) ** 2) / (r * r);
        if (d < 1) out[y * cells + x] = Math.max(out[y * cells + x], dark * (1 - d) ** 0.7);
      }
    }
  }
}

/** Where an even sample of the splats is, given where the cage's corners are now. */
export function sampleSplats(
  binding: SplatTetBinding,
  cage: TetCageData,
  corners: Float32Array,
  out: Float32Array
): void {
  const count = out.length / 3;
  for (let s = 0; s < count; s++) {
    const i = Math.floor((s * binding.splatCount) / count);
    const tet = binding.tetIndices[i] * 4;
    for (let k = 0; k < 3; k++) {
      let at = 0;
      for (let c = 0; c < 4; c++) at += binding.baryWeights[i * 4 + c] * corners[cage.tetrahedra[tet + c] * 3 + k];
      out[s * 3 + k] = at;
    }
  }
}

/** A soft shadow on the floor under the soft body. */
export class FloorShadow {
  readonly mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;
  private readonly field = new Float32Array(CELLS * CELLS);
  private readonly pixels = new Uint8Array(CELLS * CELLS * 4);
  private readonly texture: THREE.DataTexture;

  constructor() {
    this.texture = new THREE.DataTexture(this.pixels, CELLS, CELLS, THREE.RGBAFormat);
    this.texture.magFilter = this.texture.minFilter = THREE.LinearFilter;
    const geometry = new THREE.PlaneGeometry(SIDE, SIDE);
    geometry.rotateX(-Math.PI / 2);
    // The first row of the picture lies along the far edge (-z), which a plane puts at v = 1.
    const uv = geometry.attributes.uv;
    for (let i = 0; i < uv.count; i++) uv.setY(i, 1 - uv.getY(i));
    this.mesh = new THREE.Mesh(
      geometry,
      new THREE.MeshBasicMaterial({ map: this.texture, transparent: true, depthWrite: false, toneMapped: false })
    );
    this.mesh.position.y = 0.0015;
    this.mesh.renderOrder = 2;
  }

  update(points: Float32Array): void {
    shadeFloor(points, this.field);
    const { field, pixels } = this;
    for (let y = 0; y < CELLS; y++) {
      for (let x = 0; x < CELLS; x++) {
        let sum = 0;
        for (let j = -1; j <= 1; j++) {
          for (let i = -1; i <= 1; i++) {
            sum += field[Math.min(CELLS - 1, Math.max(0, y + j)) * CELLS + Math.min(CELLS - 1, Math.max(0, x + i))];
          }
        }
        pixels[(y * CELLS + x) * 4 + 3] = (sum / 9) * DARKEST * 255;
      }
    }
    this.texture.needsUpdate = true;
  }

  dispose(): void {
    this.texture.dispose();
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
  }
}
