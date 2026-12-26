import { parseDotSplat } from './loaders';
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

const demoScans = new Map<string, GaussianSplatScene>();

/** A scan from the demo folder or a full address, or null when it is not served. */
export async function getDemoScan(file: string, name: string): Promise<GaussianSplatScene | null> {
  const buffer = await getDemoFile(file);
  if (!buffer) return null;
  let scan = demoScans.get(file);
  if (!scan) demoScans.set(file, (scan = parseDotSplat(buffer, name, { normalize: false })));
  return scan;
}

export function getAtelierScene(): GaussianSplatScene {
  if (!cachedAtelierScene) {
    cachedAtelierScene = generateAtelierSplatStage(DEFAULT_ATELIER_LAYOUT, 28000);
  }
  return cachedAtelierScene;
}
