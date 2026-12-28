import type { Quat4, Vec3 } from '@splat-tools/contracts';
import { sameTurn, writePly, type scanHeart } from '@splat-tools/io';
import type { ExampleId, OpenSplat } from '@splat-tools/ui';
import { getAtelierScene, getDemoFile, getPackedSplat, type OnPart } from './demoScenes';
import { parseSplatFile, turnScene } from './loaders';
import type { GaussianSplatScene } from './types';

/** Lake Summit Dam, with and without its water in one file (`packed.ts`). `scripts/pack-splat.mjs` makes it. */
export const DAM = '/demos/lake-summit-dam.ply';
/** Its water was taken out before it was packed, so both versions are the same. */
export const SPRING = '/demos/cedar-spring.ply';

interface Example {
  /** Name in the demo folder. */
  readonly file?: string;
  /** Address of a packed one. Without either it is made up on the spot. */
  readonly packed?: string;
  readonly metersPerUnit: number;
  readonly eye: Vec3;
  readonly target: Vec3;
  /** `scanHeart` of all of a packed one, for a camera that is put in place before all of it is there. */
  readonly heart?: ReturnType<typeof scanHeart>;
}

export const EXAMPLES: Record<ExampleId, Example> = {
  dam: { packed: DAM, metersPerUnit: 1 / 0.06, eye: [0.6, 1.5, 4.6], target: [0.35, -0.55, -2.6], heart: { middle: [-0.504, 0.06, -0.341], reach: 4.028 } },
  sr22: { file: 'sr-22.splat', metersPerUnit: 1, eye: [4.8, 3.9, 5.5], target: [0, 1.1, 0] },
  bear: { file: 'teddy-bear.splat', metersPerUnit: 1, eye: [2.6, 3.4, 8.2], target: [0, 1.9, 0.3] },
  atelier: { metersPerUnit: 1, eye: [-0.5, 1.95, 3.6], target: [0.1, 0.35, -0.2] },
  spring: { packed: SPRING, metersPerUnit: 1, eye: [0.45, -1.2, 5.9], target: [0.02, -1.72, 0.7], heart: { middle: [-0.046, -0.722, 1.151], reach: 3.031 } },
  // Places for a hanging cloth (`clothPlaces.ts`).
  hill: { packed: '/demos/flag-hill.ply', metersPerUnit: 1, eye: [0.62, 1.32, 3.3], target: [0.26, 1.12, 0] },
  window: { packed: '/demos/curtain-window.ply', metersPerUnit: 1, eye: [0.42, 1.22, 3.25], target: [0.2, 0.96, 0] },
  pumpkin: { packed: '/demos/pumpkin-patch.ply', metersPerUnit: 1, eye: [1.45, 1.38, 1.85], target: [0.22, 0.58, 0] }
};

export const isTurned = (splat: OpenSplat): boolean => !sameTurn(splat.turn, splat.usual);

const flat = new WeakMap<OpenSplat, Promise<GaussianSplatScene>>();

/** Says what is in a splat that was read somewhere else. */
export const keepFlat = (splat: OpenSplat, scene: GaussianSplatScene): void => void flat.set(splat, Promise.resolve(scene));

const turned = new WeakMap<OpenSplat, { turn: Quat4; scene: Promise<GaussianSplatScene> }>();

async function readFlat({ file, id, name }: OpenSplat): Promise<GaussianSplatScene> {
  if (file) return parseSplatFile(await file.arrayBuffer(), file.name);
  const example = EXAMPLES[id as ExampleId].file;
  if (!example) return getAtelierScene();
  const bytes = await getDemoFile(example);
  if (!bytes) throw new Error(`${name} could not be loaded. Check the connection.`);
  return parseSplatFile(bytes, 'example.splat');
}

/** The open splat in its file's own coordinates. Read once. A packed example hands out its parts while it loads. */
export function loadFlat(splat: OpenSplat, onPart?: OnPart): Promise<GaussianSplatScene> {
  const packed = splat.file ? undefined : EXAMPLES[splat.id as ExampleId].packed;
  if (packed) return getPackedSplat(packed, splat.name, 'wet', onPart);
  let scene = flat.get(splat);
  if (!scene) {
    scene = readFlat(splat);
    flat.set(splat, scene);
    scene.catch(() => flat.delete(splat));
  }
  return scene;
}

/** The open splat as it is shown. */
export function loadSplat(splat: OpenSplat, onPart?: OnPart): Promise<GaussianSplatScene> {
  const { turn } = splat;
  if (turn[3] === 1) return loadFlat(splat, onPart);
  let made = turned.get(splat);
  if (made?.turn !== turn) {
    const scene = loadFlat(splat).then((s) => turnScene(s, turn));
    turned.set(splat, (made = { turn, scene }));
    scene.catch(() => turned.delete(splat));
  }
  return made.scene;
}

/** The open splat as a PLY file, not turned. */
export async function plyOf(splat: OpenSplat): Promise<File> {
  if (splat.file && /\.ply$/i.test(splat.file.name)) return splat.file;
  const name = splat.file ? splat.file.name.replace(/\.[^.]+$/, '') : splat.name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  return new File([writePly(await loadFlat(splat)) as BlobPart], `${name}.ply`);
}

/** How many splats there are and how big the file is. Opened files are not read whole for it. */
export async function splatFacts(splat: OpenSplat): Promise<{ count: number; bytes: number }> {
  const { file } = splat;
  if (!file) {
    const { count } = await loadFlat(splat);
    return { count, bytes: count * 32 };
  }
  const start = new Uint8Array(await file.slice(0, 65536).arrayBuffer());
  const vertices = /element vertex (\d+)/.exec(new TextDecoder('latin1').decode(start));
  return { count: vertices ? Number(vertices[1]) : Math.floor(file.size / 32), bytes: file.size };
}
