import {
  DEFAULT_FIX_SKY_CONFIG_V1,
  FIX_SKY_CONFIG_V1_SCHEMA,
  fixSkyConfigsEqual,
  normalizeFixSkyConfig,
  type FixSkyConfigV1,
  type FixSkyResultSummary,
  type FixSkyStyle,
  type Vec3
} from '@splat-tools/contracts';
import {
  analyzeFixSky,
  bakeFixSkyBlob,
  byteSourceFromBlob,
  findDroppedSplats,
  isOutdoors,
  skyCloud,
  turnPoint,
  type FixSkyAnalysisContext
} from '@splat-tools/io';
import { button, errorText, Frame, pageCommands, row, section, slider, type Look, type OpenSplat, type Page, type ToolHost } from '@splat-tools/ui';
import { loadSplat, plyOf } from '../../play/src/splat/openSplat';
import { computeSplatBounds, turnScene } from '../../play/src/splat/loaders';
import { SplatView } from '../../play/src/splat/SplatView';
import type { GaussianSplatScene } from '../../play/src/splat/types';
import { heartOf, homeLook, showOpen, type Shown } from '../../play/src/splat/work';
import { markSplats, withoutSplats } from './dropped';

const STYLES: Readonly<Record<string, FixSkyStyle>> = { 'Clear Blue': 'clear-blue', 'Match Horizon': 'horizon-match', Overcast: 'soft-overcast' };
/** Blue at first: many horizons are trees, and a sky to match those is green. */
const USUAL: FixSkyConfigV1 = { ...DEFAULT_FIX_SKY_CONFIG_V1, style: 'clear-blue' };
const SPOTS = { 'Look Out': 'horizon', 'Look Up': 'sky', Overview: 'overview' } as const;
type Spot = (typeof SPOTS)[keyof typeof SPOTS];
const VIEWS = ['Before', 'After'] as const;
type View = (typeof VIEWS)[number];

const degrees = (v: number) => `${v.toFixed(1)}°`;
const share = (v: number) => `${Math.round(v * 100)}%`;
/** What the sliders are called, how far they go, and how their values read. */
const SLIDERS = {
  horizonPitchDeg: ['Horizon', -20, 20, 0.5, degrees],
  hazeStrength: ['Haze', 0, 1, 0.05, share],
  warmth: ['Warmth', -1, 1, 0.05, (v: number) => `${v > 0 ? '+' : ''}${share(v)}`],
  cloudSoftness: ['Clouds', 0, 1, 0.05, share],
  pruneDistanceMultiplier: ['Distance', 0.5, 3, 0.05, (v: number) => `${v.toFixed(2)}×`],
  pruneSensitivity: ['Strength', 0, 1, 0.05, share]
} as const;
type SliderKey = keyof typeof SLIDERS;
const KEYS = Object.keys(SLIDERS) as SliderKey[];
const slide = (key: SliderKey) => {
  const [label, min, max, step] = SLIDERS[key];
  return slider(key, label, min, max, step);
};

const PANEL =
  section('Sky', row(...Object.keys(STYLES)), ...KEYS.slice(0, 4).map(slide)) +
  section('Floaters', row('Remove Floaters'), `<div data-floaters>${KEYS.slice(4).map(slide).join('')}<small class="ui-note" data-count></small></div>`) +
  section('Camera', row(...Object.keys(SPOTS))) +
  button('Apply Sky', 'apply', 'class="primary"');

/** Gives the open splat a clean sky, and takes out what floats in the old one. */
export function mountSky(root: HTMLElement, host: ToolHost): Page {
  const splat = host.splat!;
  const { work } = splat;
  const frame = new Frame(root, { panel: PANEL, bar: row(...VIEWS, 'Reset') }, { press, slide: slid });
  const view = new SplatView(frame.stage, frame.view, frame.canvas);
  /** The splat without the sky from this page. */
  const source: OpenSplat = work.sky?.applied ? { ...splat, file: work.sky.applied.source, work: {} } : splat;

  let gone = false;
  /** Counts what was started, so something slow cannot replace something newer. */
  let turns = 0;
  let shown: Shown | null = null;
  let mode: View = 'After';
  let made: { readonly ctx: FixSkyAnalysisContext; readonly file: File; readonly before: GaussianSplatScene; readonly after: GaussianSplatScene } | null = null;
  let summary: FixSkyResultSummary | null = null;

  /** Up in the file, which may have been turned since. */
  const config = (): FixSkyConfigV1 => {
    const [x, y, z, w] = splat.turn;
    return normalizeFixSkyConfig({ ...(work.sky?.config ?? USUAL), upVector: turnPoint([-x, -y, -z, w], [0, 1, 0]) });
  };
  const isApplied = () => Boolean(work.sky?.applied && fixSkyConfigsEqual(work.sky.applied.config, config()));
  const fail = (error: unknown) => {
    if (gone) return;
    frame.say('');
    frame.fail(errorText(error));
    refresh();
  };

  function refresh(): void {
    const now = config();
    frame.choose(Object.keys(STYLES), Object.keys(STYLES).find((name) => STYLES[name] === now.style)!);
    for (const key of KEYS) frame.slide(key, now[key], SLIDERS[key][4](now[key]));
    frame.press('Remove Floaters', now.pruneSkyFloaters);
    frame.show('[data-floaters]', now.pruneSkyFloaters);
    frame.get('[data-count]').textContent = made ? `${made.ctx.analysis.prunedCandidateCount.toLocaleString('en-US')} splats are taken out. Before shows them in red.` : '';
    frame.choose(VIEWS, mode);
    frame.rename('apply', isApplied() ? 'Remove Sky' : 'Apply Sky');
    frame.enable('apply', made !== null);
    frame.enable('Before', made !== null);
  }

  /** Works out the sky for the settings as they are, and shows it. */
  async function make(): Promise<void> {
    const mine = ++turns;
    const stale = () => gone || mine !== turns;
    frame.say('Making the sky…');
    refresh();
    const file = made?.file ?? (await plyOf(source));
    const bytes = byteSourceFromBlob(file);
    const ctx = await analyzeFixSky(bytes, config());
    if (stale()) return;
    const [place, dropped] = await Promise.all([loadSplat(source), ctx.config.pruneSkyFloaters ? findDroppedSplats(bytes, ctx) : null]);
    if (stale()) return;
    const cloud = skyCloud(ctx.analysis, ctx.config);
    const sky = turnScene({ ...cloud, name: 'sky', sourceFormat: 'ply', bounds: computeSplatBounds(cloud.positions) }, splat.turn);
    made = {
      ctx,
      file,
      before: { ...(dropped ? markSplats(place, dropped) : place), sky: undefined },
      after: { ...(dropped ? withoutSplats(place, dropped) : place), sky }
    };
    frame.say('');
    show();
  }

  function show(): void {
    if (made && shown) view.show(mode === 'Before' ? made.before : made.after, isOutdoors(shown.shape), true);
    refresh();
  }

  /** The splat with this sky, as a file. */
  async function bake(): Promise<File> {
    if (!made) throw new Error('The sky is still being made');
    const { ctx, file } = made;
    frame.say('Writing the splat…');
    try {
      const baked = await bakeFixSkyBlob(file, ctx.config, { analysisContext: ctx });
      summary = baked.summary;
      return new File([baked.blob], file.name.replace(/(-sky)?\.ply$/i, '-sky.ply'));
    } finally {
      if (!gone) frame.say('');
    }
  }

  function change(next: Partial<FixSkyConfigV1>): Promise<void> {
    work.sky = { ...work.sky, config: normalizeFixSkyConfig({ ...config(), ...next }) };
    mode = 'After';
    return make();
  }

  function lookFrom(spot: Spot, cloud = shown!.cloud): Look {
    if (spot === 'overview') return homeLook(shown!);
    const { middle: [x, y, z], reach: r } = heartOf({ splat, cloud });
    const at = (dx: number, dy: number, dz: number): Vec3 => [x + dx * r, y + dy * r, z + dz * r];
    return spot === 'sky' ? { eye: at(0, 0.15, 0.9), target: at(0, 0.75, -0.2) } : { eye: at(0.7, 0.3, 0.9), target: at(0, 0.2, 0) };
  }

  const commands = pageCommands(
    host,
    'sky',
    {
      ...view.commands(),
      getState: {
        about: 'The settings, what was measured, which view shows, and whether the open splat has this sky',
        readOnly: true,
        run: () => ({ config: config(), analysis: made?.ctx.analysis ?? null, view: mode, applied: isApplied(), summary, look: view.look() })
      },
      setConfig: { about: 'Changes the sky', schema: FIX_SKY_CONFIG_V1_SCHEMA, run: (a) => change(a as Partial<FixSkyConfigV1>) },
      setView: {
        about: 'Shows the splat before or after',
        schema: { type: 'object', properties: { view: { type: 'string', enum: VIEWS } }, required: ['view'] },
        run: (a) => {
          const next = VIEWS.find((v) => v === a.view);
          if (!next) throw new Error('Unknown view');
          mode = next;
          show();
        }
      },
      setCamera: {
        about: 'Looks out over the splat, up at the sky, or at all of it',
        schema: { type: 'object', properties: { spot: { type: 'string', enum: Object.values(SPOTS) } }, required: ['spot'] },
        run: (a) => {
          const spot = Object.values(SPOTS).find((s) => s === a.spot);
          if (!spot || !shown) throw new Error(shown ? 'Unknown spot' : 'The splat is still loading');
          const { eye, target } = lookFrom(spot);
          view.frameScan(shown.shape, eye, target);
        }
      },
      apply: {
        about: 'Puts the sky in the open splat, for every page and for Save',
        run: async () => {
          const file = await bake();
          const { ctx, file: before } = made!;
          work.sky = { config: ctx.config, applied: { source: before, config: ctx.config } };
          host.open(file, true);
          return summary;
        }
      },
      remove: {
        about: 'Takes the sky out of the open splat again',
        run: () => {
          const applied = work.sky?.applied;
          if (!applied) throw new Error('This splat has no sky from this page');
          work.sky = { config: applied.config };
          host.open(applied.source, true);
        }
      },
      reset: { about: 'Puts every setting back', run: () => change(USUAL) }
    },
    fail
  );

  function run(name: string, args = {}): void {
    frame.fail('');
    commands.run(name, args);
  }

  function press(name: string): void {
    if (name in STYLES) return run('setConfig', { style: STYLES[name] });
    if (name in SPOTS) return run('setCamera', { spot: SPOTS[name as keyof typeof SPOTS] });
    if (name === 'Before' || name === 'After') return run('setView', { view: name });
    if (name === 'Remove Floaters') return run('setConfig', { pruneSkyFloaters: !config().pruneSkyFloaters });
    if (name === 'Reset') return run('reset');
    if (name === 'apply') run(isApplied() ? 'remove' : 'apply');
  }

  function slid(key: string, value: number, done: boolean): void {
    if (done) return run('setConfig', { [key]: value });
    frame.slide(key, value, SLIDERS[key as SliderKey][4](value));
  }

  async function load(): Promise<void> {
    const started = view.start();
    let placed = false;
    /** The camera is put in place once. After that it is the person's. */
    const put = ({ cloud, shape }: Pick<Shown, 'cloud' | 'shape'>) => {
      const { eye, target } = placed ? view.look() : (host.look ?? lookFrom('horizon', cloud));
      view.show(cloud, isOutdoors(shape), true);
      view.frameScan(shape, eye, target);
      placed = true;
    };
    const [next] = await Promise.all([showOpen(splat, (part) => void started.then(() => gone || shown || put(part), () => {})), started]);
    if (gone) return;
    shown = next;
    put(next);
    // Let the splat appear before the slow part.
    await new Promise((done) => setTimeout(done, 30));
    if (!gone) await make();
  }
  refresh();
  frame.say(`Loading ${splat.name}…`);
  load().catch(fail);

  return {
    canvas: () => frame.canvas,
    recording: (on) => {
      view.filming = on;
    },
    look: () => view.look(),
    tryTurn: (by) => view.tryTurn(by),
    saves: () => (isApplied() ? [] : [{ name: 'Splat with This Sky', make: made && bake, splat: true }]),
    unmount() {
      gone = true;
      commands.unregister();
      view.dispose();
      root.replaceChildren();
    }
  };
}
