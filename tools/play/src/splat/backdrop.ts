import * as THREE from 'three';
import { mix, normalWorld, normalize, smoothstep, vec3 } from 'three/tsl';

type Sky = readonly [number, number, number];

/** Sky and brightness that suit a scan made outdoors in daylight. */
export const OUTDOORS: { readonly sky: Sky; readonly exposure: number } = { sky: [0.62, 0.74, 0.86], exposure: 0.72 };

/** `WebGPURenderer` reads this from the scene; the scene type does not list it. */
export type BackdropScene = THREE.Scene & { backgroundNode?: unknown };

/** The sky from a hilltop: blue above, and mist all the way down. */
export function openSky() {
  const up = normalize(normalWorld).y.negate();
  return mix(vec3(0.42, 0.6, 0.82), vec3(0.07, 0.2, 0.52), smoothstep(-0.02, 0.5, up));
}

/** Sky above the horizon and deep shade under it, so gaps between leaves stay dark from above. */
export function outdoorBackdrop([r, g, b]: Sky) {
  // The backdrop is a sphere seen from inside, so its normals point at the camera.
  const up = normalize(normalWorld).y.negate();
  const shade = vec3(0.012, 0.026, 0.014);
  const sky = mix(vec3(r, g, b).mul(1.05), vec3(r * 0.5, g * 0.68, b * 0.95), smoothstep(0.05, 0.6, up));
  return mix(shade, sky, smoothstep(0, 0.09, up));
}
