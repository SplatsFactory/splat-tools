import type { Quat4, Vec3 } from '@splat-tools/contracts';
import { sameTurn, writePly } from '@splat-tools/io';
import type { ExampleId, OpenSplat } from '@splat-tools/ui';
import { getAtelierScene, getDemoFile } from './demoScenes';
import { parseSplatFile, turnScene } from './loaders';
import type { GaussianSplatScene } from './types';

/**
 * Splats too big for this repo. Their host answers this site and localhost:8080 only,
 * so other local ports read a copy from the demo folder.
 */
const hosted = (place: string, file: string) =>
  import.meta.env.DEV ? `${place}-${file}.splat` : `https://assets.monroes.space/splat-assets/places/${place}/${file}-v1.splat`;

interface Example {
  /** Name in the demo folder or full address. Without one it is made up on the spot. */
  readonly file?: string;
  readonly metersPerUnit: number;
  readonly eye: Vec3;
  readonly target: Vec3;
}

export const EXAMPLES: Record<ExampleId, Example> = {
  dam: { file: hosted('lake-summit-dam', 'scan'), metersPerUnit: 1 / 0.06, eye: [0.6, 1.5, 4.6], target: [0.35, -0.55, -2.6] },
  sr22: { file: 'sr-22.splat', metersPerUnit: 1, eye: [4.8, 3.9, 5.5], target: [0, 1.1, 0] },
  bear: { file: 'teddy-bear.splat', metersPerUnit: 1, eye: [2.6, 3.4, 8.2], target: [0, 1.9, 0.3] },
  atelier: { metersPerUnit: 1, eye: [-0.5, 1.95, 3.6], target: [0.1, 0.35, -0.2] },
  spring: { file: 'cedar-spring.splat', metersPerUnit: 1, eye: [0.45, -1.2, 5.9], target: [0.02, -1.72, 0.7] }
};

/** The dam with the water it was scanned with taken out. */
export const DAM_WITHOUT_WATER = hosted('lake-summit-dam', 'water');

export const isTurned = (splat: OpenSplat): boolean => !sameTurn(splat.turn, splat.usual);

/** The file of the open splat as it is on disk, or null for an example that has none. */
export async function splatBytes(splat: OpenSplat): Promise<ArrayBuffer | null> {
  if (splat.file) return splat.file.arrayBuffer();
  const { file } = EXAMPLES[splat.id as ExampleId];
  if (!file) return null;
  const bytes = await getDemoFile(file);
  if (!bytes) throw new Error(`${splat.name} could not be loaded. Check the connection.`);
  return bytes;
}

const flat = new WeakMap<OpenSplat, Promise<GaussianSplatScene>>();
const turned = new WeakMap<OpenSplat, { turn: Quat4; scene: Promise<GaussianSplatScene> }>();

/** The open splat in its file's own coordinates. Read once. */
export function loadFlat(splat: OpenSplat): Promise<GaussianSplatScene> {
  let scene = flat.get(splat);
  if (!scene) {
    scene = splatBytes(splat).then((bytes) => (bytes ? parseSplatFile(bytes, splat.file?.name ?? 'example.splat') : getAtelierScene()));
    flat.set(splat, scene);
    scene.catch(() => flat.delete(splat));
  }
  return scene;
}

/** The open splat as it is shown. */
export function loadSplat(splat: OpenSplat): Promise<GaussianSplatScene> {
  const { turn } = splat;
  let made = turned.get(splat);
  if (made?.turn !== turn) {
    const scene = loadFlat(splat).then((s) => (turn[3] === 1 ? s : turnScene(s, turn)));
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

/** How many splats there are and how big the file is, without reading all of it. */
export async function splatFacts(splat: OpenSplat): Promise<{ count: number; bytes: number }> {
  const { file } = splat;
  if (!file) {
    const bytes = (await splatBytes(splat))?.byteLength;
    const count = bytes ? bytes / 32 : getAtelierScene().count;
    return { count, bytes: bytes ?? count * 32 };
  }
  const start = new Uint8Array(await file.slice(0, 65536).arrayBuffer());
  const vertices = /element vertex (\d+)/.exec(new TextDecoder('latin1').decode(start));
  return { count: vertices ? Number(vertices[1]) : Math.floor(file.size / 32), bytes: file.size };
}
