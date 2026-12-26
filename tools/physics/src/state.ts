import type { ColliderDocumentV1, ColliderEntryV1, Quat4, WaterBodyV1 } from '@splat-tools/contracts';
import { turnBoth, turnPoint } from '@splat-tools/io';

export interface ShellSettings {
  /** Blocks along the scan's longest side. */
  readonly detail: number;
  /** How far apart two surfaces may be and still be joined, as a share of that side. */
  readonly fill: number;
}

/** Everything the tool saves, and everything Undo takes back. */
export interface PhysicsState {
  readonly settings: ShellSettings;
  readonly entries: readonly ColliderEntryV1[];
  readonly water: readonly WaterBodyV1[];
  readonly metersPerUnit: number;
  /** Turn from the scan file's own coordinates to how it is shown. */
  readonly turn: Quat4;
}

export const DETAIL = { min: 60, max: 260, usual: 120 } as const;
export const FILL = { min: 0, max: 0.04 } as const;
/** Real length of a scan, in meters. */
export const LENGTH = { min: 1, max: 2000 } as const;

export const SHAPES = ['box', 'sphere', 'cylinder', 'capsule'] as const;
export type ShapeKind = (typeof SHAPES)[number];

const isShape = (e: ColliderEntryV1) => (SHAPES as readonly string[]).includes(e.kind);

/** The file for a scan: the shell read from it, and what was added by hand. */
export function toDocument(shell: ColliderDocumentV1, state: PhysicsState, usual: Quat4): ColliderDocumentV1 {
  const { settings, entries, water, metersPerUnit, turn } = state;
  return {
    ...shell,
    scene: { ...shell.scene, ...(metersPerUnit !== 1 && { metersPerUnit }), ...(!sameTurn(turn, usual) && { rotation: turn }) },
    colliders: [...shell.colliders, ...entries],
    ...(water.length > 0 && { water: [...water] }),
    // Lets the tool open its own file again. Other readers skip it.
    _shell: { ...settings }
  };
}

/** Picks up where a saved file left off. The shell is not read back, but built again. */
export function fromDocument(document: ColliderDocumentV1, usual: Pick<PhysicsState, 'settings' | 'turn'>): PhysicsState {
  const saved = (document._shell ?? {}) as Partial<ShellSettings>;
  const within = (v: unknown, { min, max }: { min: number; max: number }, other: number) =>
    typeof v === 'number' && v >= min && v <= max ? v : other;
  return {
    settings: { detail: within(saved.detail, DETAIL, usual.settings.detail), fill: within(saved.fill, FILL, usual.settings.fill) },
    entries: document.colliders.filter(isShape),
    water: document.water ?? [],
    metersPerUnit: document.scene?.metersPerUnit ?? 1,
    turn: document.scene?.rotation ?? usual.turn
  };
}

export const sameTurn = (a: Quat4, b: Quat4): boolean => a.every((v, k) => v === b[k]);

/** A shape that stays where it is on a scan that is turned. */
export function turnEntry(e: ColliderEntryV1, by: Quat4): ColliderEntryV1 {
  const half = (e.rotationY ?? 0) / 2;
  const { rotationY: _, ...rest } = e;
  return { ...rest, position: turnPoint(by, e.position), rotation: turnBoth(by, e.rotation ?? [0, Math.sin(half), 0, Math.cos(half)]) };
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
