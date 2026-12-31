import {
  createAlignmentSession,
  migrateAlignmentSessionV1,
  validateAlignmentSession,
  type AlignmentSessionV2,
  type Sim3Transform,
  type Vec3
} from '@splat-tools/contracts';
import { fitSpots, gradeSpot, History, type FineTuned, type Grade, type Spot, type SpotFit } from '@splat-tools/io';
import type { MergeStep, OpenSplat } from '@splat-tools/ui';

/** The first splat is the target: it stays where it is. The second is the source. */
export type Side = 'target' | 'source';
export type MergeWork = NonNullable<OpenSplat['work']['merge']>;

export const EMPTY: MergeStep = { second: null, spots: [], tuned: null };
export const startMerge = (step = EMPTY): MergeWork => ({ steps: new History(step), together: false, jumped: null });

/** The lowest number that is free. */
export function nextId(spots: readonly Spot[]): string {
  let id = 1;
  while (spots.some((s) => s.id === String(id))) id++;
  return String(id);
}

/** Puts a spot in one of the splats: the one with this id, or the first that misses that side, or a new one. */
export function putSpot(spots: readonly Spot[], side: Side, point: Vec3, id?: string): Spot[] {
  const at = id ?? spots.find((s) => !s[side])?.id ?? nextId(spots);
  const others = spots.filter((s) => s.id !== at);
  return [...others, { ...spots.find((s) => s.id === at), id: at, [side]: point }].sort((a, b) => Number(a.id) - Number(b.id));
}

export interface Judged extends SpotFit {
  /** From the second splat's file to the first's, once there is a fit. */
  readonly transform: Sim3Transform | null;
  readonly grades: ReadonlyMap<string, Grade | null>;
}

/** What the spots add up to. */
export function judge({ spots, tuned }: MergeStep): Judged {
  const fit = fitSpots(spots);
  const transform = tuned ?? fit.solved?.transform ?? null;
  const grade = (spot: Spot) => {
    const found = transform && gradeSpot(spot, spots, transform);
    // Fine-Tune goes by the surfaces, so a click that was a bit off is no longer in the way.
    return tuned && found === 'bad' && spot.id !== fit.odd ? 'off' : found;
  };
  return { ...fit, transform, grades: new Map(spots.map((s) => [s.id, grade(s)])) };
}

/** What to do next, in one line. */
export function advice({ second, tuned, made }: MergeStep, { trouble, odd, grades }: Judged): string {
  if (!second) return made ? 'Merged. Undo takes it apart' : '';
  // Fine-Tune fits the splats themselves, so one wrong spot no longer matters.
  if (tuned) return odd ? `Fits well without spot ${odd}` : 'Fits well';
  if (trouble === 'line') return 'The spots are in one line. Click one beside it';
  if (trouble === 'mismatch') return grades.size > 3 ? 'The spots don’t match. Check each one' : 'One spot doesn’t match. Move it, or click a fourth';
  if (trouble) return 'Click the same spot in both';
  if (odd) return `Spot ${odd} doesn’t match. Move it or remove it`;
  // Three clicks always agree with each other, so they can't tell how good the fit is.
  return 'Fits roughly. Try Fine-Tune';
}

/** Why the fit stayed as it was. */
export const KEPT: Record<NonNullable<FineTuned['kept']>, string> = {
  overlap: 'Too little overlap to fine-tune',
  worse: 'Fine-Tune found nothing better'
};

export function exportSession(step: MergeStep, first: File | null): AlignmentSessionV2 {
  const { solved, transform, grades } = judge(step);
  const about = (file: File | null) => ({ format: file && /\.splat$/i.test(file.name) ? ('splat' as const) : ('ply' as const), fileSizeBytes: file?.size });
  return createAlignmentSession({
    mode: 'overlap',
    target: about(first),
    source: about(step.second),
    landmarks: step.spots.map((s) => {
      const grade = grades.get(s.id);
      return { ...s, kind: 'match', enabled: true, quality: !grade ? 'unset' : grade === 'bad' ? 'outlier' : 'good' };
    }),
    coarseTransform: solved?.transform,
    refinedTransform: step.tuned ?? undefined,
    activeTransform: step.tuned ? 'refined' : transform ? 'coarse' : undefined,
    metrics: solved ? { rmse: solved.rmse, warnings: solved.warnings } : undefined
  });
}

export interface ImportedSession extends Pick<MergeStep, 'spots' | 'tuned'> {
  readonly mismatch: boolean;
}

/** The spots and the fit from a session, also from one of the page before this one. */
export function importSession(data: unknown, open?: { first?: File | null; second?: File | null }): ImportedSession {
  const isV1 =
    Boolean(data) &&
    typeof data === 'object' &&
    (data as { version?: unknown }).version === 1 &&
    Array.isArray((data as { landmarks?: unknown }).landmarks);
  const read = isV1 ? migrateAlignmentSessionV1(data) : validateAlignmentSession(data);
  if (!read.ok) throw new Error(`Not a merge session: ${read.errors[0]}`);
  if (read.value.coordinateFrame !== 'ply-native') {
    throw new Error(`Not a merge session: unsupported coordinate frame ${read.value.coordinateFrame}`);
  }
  const { landmarks, activeTransform, refinedTransform, target, source } = read.value;
  const targetDiffers = typeof target.fileSizeBytes === 'number' && typeof open?.first?.size === 'number' && target.fileSizeBytes !== open.first.size;
  const sourceDiffers = typeof source.fileSizeBytes === 'number' && typeof open?.second?.size === 'number' && source.fileSizeBytes !== open.second.size;
  return {
    spots: landmarks.filter((l) => l.enabled && (l.target || l.source)).map(({ target: t, source: s }, i) => ({ id: String(i + 1), target: t, source: s })),
    tuned: (activeTransform === 'refined' && refinedTransform) || null,
    mismatch: targetDiffers || sourceDiffers
  };
}
