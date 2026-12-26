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

export function getAtelierScene(): GaussianSplatScene {
  if (!cachedAtelierScene) {
    cachedAtelierScene = generateAtelierSplatStage(DEFAULT_ATELIER_LAYOUT, 28000);
  }
  return cachedAtelierScene;
}
