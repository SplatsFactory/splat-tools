import { parseDotSplat } from './loaders';
import { generateAtelierSplatStage } from './proceduralStage';
import { DEFAULT_ATELIER_LAYOUT, type GaussianSplatScene } from './types';

let cachedSr22Scene: GaussianSplatScene | null | undefined;
let damScene: Promise<GaussianSplatScene | null> | undefined;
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

/** Lake Summit Dam with its water taken out, or null when the file is not served. */
export function getLakeSummitDamScene(): Promise<GaussianSplatScene | null> {
  damScene ??= (async () => {
    try {
      const res = await fetch('/demos/lake-summit-dam.splat', { credentials: 'same-origin' });
      // A host without the file answers with its start page.
      if (!res.ok || res.headers.get('content-type')?.includes('html')) return null;
      return parseDotSplat(await res.arrayBuffer(), 'Lake Summit Dam', { normalize: false });
    } catch {
      damScene = undefined;
      return null;
    }
  })();
  return damScene;
}

export function getAtelierScene(): GaussianSplatScene {
  if (!cachedAtelierScene) {
    cachedAtelierScene = generateAtelierSplatStage(DEFAULT_ATELIER_LAYOUT, 28000);
  }
  return cachedAtelierScene;
}
