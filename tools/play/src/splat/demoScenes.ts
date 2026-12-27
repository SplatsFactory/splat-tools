import { parseDotSplat } from './loaders';
import { PackedSplat, type Version } from './packed';
import { generateAtelierSplatStage } from './proceduralStage';
import { DEFAULT_ATELIER_LAYOUT, type GaussianSplatScene } from './types';

let cachedSr22Scene: GaussianSplatScene | null | undefined;
let cachedAtelierScene: GaussianSplatScene | null = null;

/** The SR-22 scan, or null when the demo file is not served. */
export async function getSr22Scene(): Promise<GaussianSplatScene | null> {
  if (cachedSr22Scene !== undefined) return cachedSr22Scene;
  try {
    const res = await fetch('/demos/sr-22.splat', { credentials: 'same-origin' });
    if (res.ok) {
      const buf = await res.arrayBuffer();
      cachedSr22Scene = parseDotSplat(buf, 'Cirrus SR-22 · Flying Changes Farm', {
        normalize: false
      });
      return cachedSr22Scene;
    }
  } catch {
    // Fall back to procedural Atelier scene when demo asset is unavailable
  }
  cachedSr22Scene = null;
  return null;
}

const demoFiles = new Map<string, Promise<ArrayBuffer | null>>();

/** A file from the demo folder, or from a full address. Null when it is not served. Fetched once. */
export function getDemoFile(name: string): Promise<ArrayBuffer | null> {
  let file = demoFiles.get(name);
  if (!file) {
    file = fetch(name.startsWith('https://') ? name : `/demos/${name}`, { credentials: 'same-origin' })
      // A host without the file answers with its start page.
      .then((res) => (!res.ok || res.headers.get('content-type')?.includes('html') ? null : res.arrayBuffer()))
      .catch(() => {
        demoFiles.delete(name);
        return null;
      });
    demoFiles.set(name, file);
  }
  return file;
}

/** A file that is read while it arrives. */
interface Arriving {
  bytes: Uint8Array;
  readonly watch: Set<() => void>;
  whole: Promise<void>;
}
const arriving = new Map<string, Arriving>();

function arrive(url: string): Arriving {
  let file = arriving.get(url);
  if (!file) {
    file = { bytes: new Uint8Array(), watch: new Set(), whole: Promise.resolve() };
    file.whole = receive(url, file);
    file.whole.catch(() => arriving.delete(url));
    arriving.set(url, file);
  }
  return file;
}

async function receive(url: string, file: Arriving): Promise<void> {
  const answer = await fetch(url, { credentials: 'same-origin' });
  if (!answer.ok || !answer.body || answer.headers.get('content-type')?.includes('html')) throw new Error(`No file at ${url}`);
  let room = new Uint8Array(Number(answer.headers.get('content-length')) || 1 << 20);
  let length = 0;
  for (const reader = answer.body.getReader(); ; ) {
    const { done, value } = await reader.read();
    if (done) return;
    if (length + value.length > room.length) {
      const more = new Uint8Array(Math.max(room.length * 2, length + value.length));
      more.set(room.subarray(0, length));
      room = more;
    }
    room.set(value, length);
    length += value.length;
    file.bytes = room.subarray(0, length);
    for (const look of file.watch) look();
  }
}

export type OnPart = (part: GaussianSplatScene) => void;
/** Showing a part takes a moment, so on a fast line most of them are skipped. */
const PART_MS = 500;

interface Loading {
  part: GaussianSplatScene | null;
  /** Null once all of it is there. */
  watch: Set<OnPart> | null;
  whole: Promise<GaussianSplatScene>;
}
const packed = new Map<string, Loading>();

/** A packed splat, read once. Until all of it is there `onPart` gets what there is, the most visible splats first. */
export function getPackedSplat(url: string, name: string, version: Version, onPart?: OnPart): Promise<GaussianSplatScene> {
  const key = `${version} ${url}`;
  let splat = packed.get(key);
  if (!splat) {
    splat = { part: null, watch: new Set(), whole: Promise.resolve(null!) };
    splat.whole = unpack(url, name, version, splat).catch((error) => {
      packed.delete(key);
      console.error(error);
      throw new Error(`${name} could not be loaded. Check the connection.`);
    });
    packed.set(key, splat);
  }
  if (onPart && splat.watch) {
    splat.watch.add(onPart);
    if (splat.part) onPart(splat.part);
  }
  return splat.whole;
}

async function unpack(url: string, name: string, version: Version, to: Loading): Promise<GaussianSplatScene> {
  const file = arrive(url);
  const splat = new PackedSplat(name, version);
  let shown = -PART_MS;
  const look = () => {
    const count = splat.read(file.bytes);
    if (splat.whole || count === (to.part?.count ?? 0) || performance.now() - shown < PART_MS) return;
    to.part = splat.scene;
    for (const onPart of to.watch ?? []) onPart(to.part);
    shown = performance.now();
  };
  look();
  file.watch.add(look);
  try {
    await file.whole;
  } finally {
    file.watch.delete(look);
    to.part = to.watch = null;
  }
  splat.read(file.bytes);
  if (!splat.whole) throw new Error(`${url} ends too early`);
  return splat.scene;
}

export function getAtelierScene(): GaussianSplatScene {
  if (!cachedAtelierScene) {
    cachedAtelierScene = generateAtelierSplatStage(DEFAULT_ATELIER_LAYOUT, 28000);
  }
  return cachedAtelierScene;
}
