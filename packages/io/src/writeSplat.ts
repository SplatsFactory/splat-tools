import type { SplatCloud } from './clearWater';
import { SH_C0 } from './sh';

const ROW = 32;
const byte = (share: number) => Math.max(0, Math.min(255, Math.round(share)));

/** A `.splat` file: for each splat its place and size as numbers, its color and turn as bytes. */
export function writeSplat({ count, positions, scales, rotations, colors, opacities }: SplatCloud): Uint8Array {
  const bytes = new Uint8Array(count * ROW);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < count; i++) {
    const at = i * ROW;
    for (let k = 0; k < 3; k++) {
      view.setFloat32(at + k * 4, positions[i * 3 + k], true);
      view.setFloat32(at + 12 + k * 4, scales[i * 3 + k], true);
      bytes[at + 24 + k] = byte(colors[i * 3 + k] * 255);
      bytes[at + 29 + k] = byte(rotations[i * 4 + k] * 128 + 128);
    }
    bytes[at + 27] = byte(opacities[i] * 255);
    bytes[at + 28] = byte(rotations[i * 4 + 3] * 128 + 128);
  }
  return bytes;
}

const PLY_FIELDS = ['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3'];

/** A `.ply` file without colors that change with the view. */
export function writePly({ count, positions, scales, rotations, colors, opacities }: SplatCloud): Uint8Array {
  const header = new TextEncoder().encode(
    `ply\nformat binary_little_endian 1.0\nelement vertex ${count}\n${PLY_FIELDS.map((f) => `property float ${f}\n`).join('')}end_header\n`
  );
  const bytes = new Uint8Array(header.length + count * PLY_FIELDS.length * 4);
  bytes.set(header);
  const view = new DataView(bytes.buffer);
  let at = header.length;
  const put = (value: number) => {
    view.setFloat32(at, value, true);
    at += 4;
  };
  for (let i = 0; i < count; i++) {
    for (let k = 0; k < 3; k++) put(positions[i * 3 + k]);
    for (let k = 0; k < 3; k++) put((colors[i * 3 + k] - 0.5) / SH_C0);
    const opacity = Math.min(0.9999, Math.max(0.0001, opacities[i]));
    put(Math.log(opacity / (1 - opacity)));
    for (let k = 0; k < 3; k++) put(Math.log(Math.max(1e-9, scales[i * 3 + k])));
    for (const k of [3, 0, 1, 2]) put(rotations[i * 4 + k]);
  }
  return bytes;
}
