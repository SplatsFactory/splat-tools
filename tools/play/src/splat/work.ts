import { validateColliderDocument, type ColliderDocumentV1, type Vec3 } from '@splat-tools/contracts';
import {
  buildColliderDocumentFromSplat,
  DETAIL,
  defaultFill,
  History,
  scanHeart,
  scanShape,
  shellOptions,
  toDocument,
  type ExtractedCollisionHull,
  type ScanShape,
  type ShellSettings,
  type SolidState
} from '@splat-tools/io';
import type { ExampleId, Look, OpenSplat } from '@splat-tools/ui';
import { EXAMPLES, isTurned, loadSplat } from './openSplat';
import type { GaussianSplatScene } from './types';

/** The open splat as it is shown, measured. */
export interface Shown {
  readonly splat: OpenSplat;
  readonly cloud: GaussianSplatScene;
  readonly shape: ScanShape;
  /** Its shell, shapes and water. Shared by every page. */
  readonly solids: History<SolidState>;
}

const shapes = new WeakMap<GaussianSplatScene, ScanShape>();

/** Loads and measures the open splat, and starts its solids if it has none. `onPart` gets what there is until then. */
export async function showOpen(splat: OpenSplat, onPart?: (part: Pick<Shown, 'cloud' | 'shape'>) => void): Promise<Shown> {
  const cloud = await loadSplat(splat, onPart && ((part) => onPart({ cloud: part, shape: scanShape(part) })));
  if (cloud.count === 0) throw new Error(`${splat.name} has no splats in it.`);
  let shape = shapes.get(cloud);
  if (!shape) shapes.set(cloud, (shape = scanShape(cloud)));
  splat.work.solids ??= new History<SolidState>({
    settings: { detail: DETAIL.usual, fill: defaultFill(shape) },
    entries: [],
    water: [],
    metersPerUnit: EXAMPLES[splat.id as ExampleId]?.metersPerUnit ?? 1
  });
  return { splat, cloud, shape, solids: splat.work.solids };
}

/** Where most of a splat is, and how far it reaches from there. */
export function heartOf({ splat, cloud }: Pick<Shown, 'splat' | 'cloud'>): ReturnType<typeof scanHeart> {
  return (!isTurned(splat) && EXAMPLES[splat.id as ExampleId]?.heart) || scanHeart(cloud);
}

/** Where a splat looks good from. */
export function homeLook({ splat, cloud }: Shown): Look {
  const example = EXAMPLES[splat.id as ExampleId];
  if (example) return example;
  const { middle, reach } = scanHeart(cloud);
  return { eye: middle.map((v, k) => v + reach * [1.3, 1.1, 1.5][k]) as unknown as Vec3, target: middle };
}

/** The color of the sky a splat was given, for pages that draw a sky of their own. */
export function skyColor({ sky }: GaussianSplatScene): [number, number, number] | null {
  if (!sky) return null;
  const sum: [number, number, number] = [0, 0, 0];
  for (let i = 0; i < sky.count * 3; i++) sum[i % 3] += sky.colors[i] / sky.count;
  return sum;
}

/** An example is no longer itself once it was turned or another splat was merged into it. A new sky does no harm. */
export const isItself = (splat: OpenSplat): boolean => !isTurned(splat) && (!splat.file || Boolean(splat.work.sky?.applied));

/** Examples with water of their own. Where it is part of the place it always runs, the others are flooded on the Water page. */
const WATERS: Partial<Record<OpenSplat['id'], 'part' | 'flood'>> = { dam: 'part', spring: 'part', sr22: 'flood', atelier: 'flood' };

/** Whether real water runs in the open splat on every page that shows it, not only on the Water page. */
export function hasWater(splat: OpenSplat): boolean {
  const { solids, water } = splat.work;
  if (solids?.current.water.length) return true;
  const own = isItself(splat) && WATERS[splat.id];
  return own === 'part' || (own === 'flood' && water !== undefined);
}

export interface Shell {
  readonly document: ColliderDocumentV1;
  readonly hull: ExtractedCollisionHull;
}

const exampleFile = (id: ExampleId) => (EXAMPLES[id].file ?? EXAMPLES[id].packed)?.split('/').pop();

const shells = new WeakMap<GaussianSplatScene, Shell & { readonly settings: ShellSettings }>();

/** The shell around a splat. Takes about a second, so the last one is kept. */
export function shellOf({ splat, cloud, shape }: Shown, settings: ShellSettings): Shell {
  let shell = shells.get(cloud);
  if (!shell || shell.settings.detail !== settings.detail || shell.settings.fill !== settings.fill) {
    const made = buildColliderDocumentFromSplat(cloud, {
      ...shellOptions(shape, settings.detail, settings.fill),
      sceneFile: splat.file?.name ?? exampleFile(splat.id as ExampleId) ?? 'atelier-room.splat',
      groundY: shape.floor ?? shape.min[1],
      groundExtent: Math.max(20, shape.long)
    });
    shells.set(cloud, (shell = { ...made, settings }));
  }
  return shell;
}

/** Everything solid and wet about the splat, as one file. */
export const documentOf = (shown: Shown, state = shown.solids.current): ColliderDocumentV1 =>
  toDocument(shellOf(shown, state.settings).document, state, shown.splat.turn, shown.splat.usual);

/** Makes a change that Undo can take back. Throws when the result could not be saved. */
export function commit(solids: History<SolidState>, change: Partial<SolidState>): void {
  const next = { ...solids.current, ...change };
  const check = validateColliderDocument({ version: 1, colliders: next.entries, water: next.water });
  if (!check.ok) throw new Error(check.errors[0]);
  solids.push(next);
}
