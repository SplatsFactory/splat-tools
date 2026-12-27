import { isQuat4, type ColliderDocumentV1, type ColliderEntryV1, type Quat4, type WaterBodyV1 } from '@splat-tools/contracts';
import { History } from './history';
import { turnBoth, turnPoint } from './level';

export interface ShellSettings {
  /** Blocks along the splat's longest side. */
  readonly detail: number;
  /** How far apart two surfaces may be and still be joined, as a share of that side. */
  readonly fill: number;
}

/** The shell, shapes and water of one splat: what is saved, and what Undo takes back. */
export interface SolidState {
  readonly settings: ShellSettings;
  readonly entries: readonly ColliderEntryV1[];
  readonly water: readonly WaterBodyV1[];
  readonly metersPerUnit: number;
}

export const DETAIL = { min: 60, max: 260, usual: 120 } as const;
export const FILL = { min: 0, max: 0.04, usual: 0.018 } as const;
/** Real length of a splat, in meters. */
export const LENGTH = { min: 1, max: 2000 } as const;

export const SHAPES = ['box', 'sphere', 'cylinder', 'capsule'] as const;
export type ShapeKind = (typeof SHAPES)[number];

/** What `buildColliderDocumentFromSplat` calls the two parts of a shell. Splats Viewer knows them by these names too. */
const SHELL = ['ground', 'splat-hull'];
const isShell = ({ id, kind }: ColliderEntryV1) => SHELL.includes(id) && !(SHAPES as readonly string[]).includes(kind);

/**
 * The file for a splat: the shell read from it, and what was added by hand.
 * `turn` goes from the splat file's own coordinates to how it is shown, `usual` is how such a file is shown at first.
 */
export function toDocument(shell: ColliderDocumentV1, state: SolidState, turn: Quat4, usual: Quat4): ColliderDocumentV1 {
  const { settings, entries, water, metersPerUnit } = state;
  return {
    ...shell,
    scene: { ...shell.scene, ...(metersPerUnit !== 1 && { metersPerUnit }), ...(!sameTurn(turn, usual) && { rotation: turn }) },
    colliders: [...shell.colliders, ...entries],
    ...(water.length > 0 && { water: [...water] }),
    // Lets the tool open its own file again. Other readers skip it.
    _shell: { ...settings }
  };
}

/**
 * The same file, for a splat that was saved straight as `file`. That one already lies the way it is shown,
 * so the turn and the name of the splat from before are only kept as a note, for when the two are opened together.
 */
export function besideStraight({ scene, _shell, ...rest }: ColliderDocumentV1, file: string): ColliderDocumentV1 {
  const { rotation: turn, file: from, ...straight } = scene ?? {};
  return { ...rest, scene: { ...straight, file }, _shell: { ...(_shell as object), turn, from } };
}

/** How the splat was turned when the file was made, or null when it was not. */
export function turnIn({ scene, _shell }: ColliderDocumentV1): Quat4 | null {
  const turn = scene?.rotation ?? (_shell as { turn?: unknown } | undefined)?.turn;
  return isQuat4(turn) && Math.abs(Math.hypot(...turn) - 1) < 1e-3 ? turn : null;
}

/** Picks up where a saved file left off. The shell is not read back, but built again. */
export function fromDocument(document: ColliderDocumentV1, usual: ShellSettings): SolidState {
  const { colliders } = document;
  const saved = (document._shell ?? {}) as Partial<ShellSettings>;
  const within = (v: unknown, { min, max }: { min: number; max: number }, other: number) =>
    typeof v === 'number' && v >= min && v <= max ? v : other;
  return {
    settings: { detail: within(saved.detail, DETAIL, usual.detail), fill: within(saved.fill, FILL, usual.fill) },
    entries: colliders.filter((e) => !isShell(e)).map((e) => (SHELL.includes(e.id) ? { ...e, id: freeId(e.kind, colliders).id } : e)),
    water: document.water ?? [],
    metersPerUnit: document.scene?.metersPerUnit ?? 1
  };
}

/** The same to within a thousandth of a degree. A turn and its opposite numbers are one turn. */
export const sameTurn = (a: Quat4, b: Quat4): boolean => Math.abs(a.reduce((sum, v, k) => sum + v * b[k], 0)) > 1 - 1e-11;

/** A shape that stays where it is on a splat that is turned. */
export function turnEntry(e: ColliderEntryV1, by: Quat4): ColliderEntryV1 {
  const half = (e.rotationY ?? 0) / 2;
  const { rotationY: _, ...rest } = e;
  return { ...rest, position: turnPoint(by, e.position), rotation: turnBoth(by, e.rotation ?? [0, Math.sin(half), 0, Math.cos(half)]) };
}

/** The same shapes on a splat that was turned. Steps from before the turn cannot be undone any more. */
export function turnSolids(solids: History<SolidState>, by: Quat4): History<SolidState> {
  const state = solids.current;
  const turned = new History<SolidState>({ ...state, entries: [], water: [] });
  if (state.entries.length) turned.push({ ...state, entries: state.entries.map((e) => turnEntry(e, by)) });
  return turned;
}

/** First of `stem 1`, `stem 2`… that no id in the list has. */
export function freeId(stem: string, taken: readonly { readonly id: string }[]): { id: string; n: number } {
  for (let n = 1; ; n++) if (!taken.some((e) => e.id === `${stem}-${n}`)) return { id: `${stem}-${n}`, n };
}

/** `1.2 km`, `16 m`, `4.5 cm`: a length with two or three digits that matter. */
export function lengthText(meters: number): string {
  const size = Math.abs(meters);
  if (size >= 1000) return `${(meters / 1000).toFixed(1)} km`;
  if (size >= 10) return `${meters.toFixed(0)} m`;
  if (size >= 0.995) return `${meters.toFixed(1)} m`;
  return `${(meters * 100).toFixed(size >= 0.1 ? 0 : 1)} cm`;
}
