import { serializeAlignmentSession, type AlignmentSessionV2, type Vec3 } from '@splat-tools/contracts';
import { applySim3, createSyntheticAlignmentPair, createSyntheticStitchPair, fineTune, invertSim3, isOutdoors, turnPoint, type Spot } from '@splat-tools/io';
import {
  button,
  errorText,
  finite,
  Frame,
  pageCommands,
  point3,
  row,
  section,
  slider,
  type Args,
  type MergeStep,
  type Page,
  type ToolHost
} from '@splat-tools/ui';
import { loadFlat } from '../../play/src/splat/openSplat';
import { homeLook, showOpen, type Shown } from '../../play/src/splat/work';
import { asSplat, checkSplat, stem, writeMerged } from './files';
import { Half, type Click } from './half';
import { colorOf, type Pin } from './pins';
import { advice, EMPTY, exportSession, importSession, judge, KEPT, nextId, putSpot, startMerge, type Side } from './state';
import { between, joinScenes, SecondLook } from './together';
import './merge.css';

const SIDES = ['target', 'source'] as const;
const VIEWS = { 'Side by Side': 'pick', Together: 'overlay' } as const;
type View = (typeof VIEWS)[keyof typeof VIEWS];
const GRADES = { good: 'Fits well', off: 'Fits roughly', bad: 'Doesn’t match' };

const side = (which: Side, open: string) =>
  `<div class="ui-view merge-side" data-side="${which}"><div class="spot-marks"></div><span class="ui-chip glass"></span>` +
  `<div class="merge-open"><div>${button(open)}<small>or drop a file here</small></div></div></div>`;

const PANEL =
  section(
    'Second Splat',
    `<div data-show="none">${button('Open Second Splat')}</div>`,
    `<div class="ui-row between" data-show="second"><span class="merge-name"></span>${button('Replace')}</div>`
  ) +
  `<div data-show="second">` +
  section('View', row(...Object.keys(VIEWS)), `<div data-show="together">${slider('strength', 'Second Splat', 0, 1, 0.01)}${button('Tint')}</div>`) +
  section('Matching Spots', '<div class="spots"></div>') +
  `</div><div data-show="fit">${section('Fit', button('Fine-Tune'))}</div>` +
  `<div data-show="second">${section('Session', row('Save Session', 'Import Session'))}</div>`;

/** Dropped together with the splat that is open now. */
let waiting: File | null = null;

/** Lines up two splats of one place and makes them one. The open splat stays where it is. */
export function mountMerge(root: HTMLElement, host: ToolHost): Page {
  const splat = host.splat;
  const merge = splat ? (splat.work.merge ??= startMerge()) : startMerge();
  const frame = new Frame(
    root,
    { panel: PANEL, bar: row('Undo', 'Redo'), view: side('target', 'Open Splat') + side('source', 'Open Second Splat') },
    { press, slide: (_, value) => run('set_overlay_style', { sourceOpacity: value }) }
  );
  frame.stage.classList.add('merge');
  const look = new SecondLook();
  const halves: Partial<Record<Side, Half>> = {};

  let gone = false;
  /** Counts what was started, so something slow cannot replace something newer. */
  let turns = 0;
  /** What is going on, or what came of the last press. Stands in for the advice. */
  let news = '';
  let chosen: string | null = null;
  let strength = 1;
  let tint = true;
  /** The fit that both splats are drawn with, or null while the first is alone. */
  let joined: unknown = null;
  let judged = judge(merge.steps.current);

  const step = () => merge.steps.current;
  const say = (text: string) => {
    news = text;
    refresh();
  };
  const fail = (error: unknown) => {
    if (gone) return;
    say('');
    frame.fail(errorText(error));
  };
  const needFirst = (): Shown => {
    const shown = halves.target?.shown;
    if (!shown) throw new Error(splat ? 'The splat is still loading.' : 'Open a splat first.');
    return shown;
  };

  function half(which: Side): Half {
    const canvas = which === 'target' ? frame.canvas : document.createElement('canvas');
    return (halves[which] ??= new Half(
      frame.stage,
      frame.get(`[data-side=${which}]`),
      canvas,
      { click: (what) => clicked(which, what), drawn: film },
      which === 'target' ? look.shading : undefined
    ));
  }

  function clicked(which: Side, what: Click): void {
    const shown = halves[which]?.shown;
    if (merge.together || !step().second || !shown) return;
    if (!what) return say('Click on the splat');
    if ('id' in what) return run('select_landmark', { id: what.id === chosen ? null : what.id });
    const [x, y, z, w] = shown.splat.turn;
    run('set_landmark', { side: which, point: turnPoint([-x, -y, -z, w], what.at), ...(chosen && { id: chosen }) });
  }

  function refresh(): void {
    if (gone) return;
    const { steps, together } = merge;
    const { second } = step();
    const names = { target: splat?.name, source: second?.name };
    frame.stage.classList.toggle('together', together);
    frame.show('[data-show=none]', !second);
    frame.show('[data-show=second]', second !== null);
    frame.show('[data-show=together]', together);
    frame.show('[data-show=fit]', judged.transform !== null);
    frame.choose(Object.keys(VIEWS), together ? 'Together' : 'Side by Side');
    frame.enable('Together', judged.transform !== null);
    frame.enable('Open Second Splat', splat !== null);
    frame.enable('Undo', steps.canUndo);
    frame.enable('Redo', steps.canRedo);
    frame.enable('Save Session', second !== null);
    frame.enable('Import Session', second !== null);
    frame.press('Tint', tint);
    frame.slide('strength', strength, `${Math.round(strength * 100)}%`);
    frame.get('.merge-name').textContent = stem(names.source ?? '');
    for (const which of SIDES) {
      const name = names[which];
      frame.get(`[data-side=${which}] .ui-chip`).textContent = second && name ? stem(name) : '';
      frame.show(`[data-side=${which}] .merge-open`, !name);
      showMarks(which);
    }
    look.set({ from: joined ? needFirst().cloud.count : null, strength, tint });
    showRows();
    frame.say(news || (chosen ? `Click where spot ${chosen} belongs` : advice(step(), judged)));
  }

  /** The numbers on a splat. In Together the first one also gets a ring where a spot of the second one ended up beside it. */
  function showMarks(which: Side): void {
    const where = halves[which];
    if (!where) return;
    const { second, spots } = step();
    where.view.canvas.hidden = which === 'source' && !second;
    if (!where.shown) return;
    const { turn } = where.shown.splat;
    const pins: Pin[] = second ? spots.flatMap((s) => (s[which] ? [{ id: s.id, at: turnPoint(turn, s[which]), look: s.id === chosen ? 'chosen' : '' } as const] : [])) : [];
    if (joined && judged.transform)
      for (const { id, source } of spots)
        if (source && judged.grades.get(id) !== 'good') pins.push({ id, at: turnPoint(turn, applySim3(judged.transform, source)), look: 'ghost' });
    where.pins.set(pins);
    where.view.wake();
  }

  /** The rows under Matching Spots. */
  function showRows(): void {
    const list = frame.get('.spots');
    const { spots } = step();
    const stacked = matchMedia('(max-width: 760px)').matches;
    const [first, second] = stacked ? ['above', 'below'] : ['on the left', 'on the right'];
    const rows = spots.map(({ id, target, source }) => {
      const grade = merge.together && judged.grades.get(id);
      return (
        `<div class="spot-row" style="--spot:${colorOf(id)}"><button type="button" data-action="spot" data-id="${id}" aria-pressed="${id === chosen}">` +
        `<i>${id}</i><span>${target && source ? 'Both sides' : `Click it ${target ? second : first}`}</span>` +
        `${grade ? `<b class="${grade}" role="img" aria-label="${GRADES[grade]}" title="${GRADES[grade]}"></b>` : ''}</button>` +
        `<button type="button" data-action="remove" data-id="${id}" aria-label="Remove spot ${id}">×</button></div>`
      );
    });
    if (!merge.together && spots.every((s) => s.target && s.source)) rows.push(`<div class="spot-row next"><i>${nextId(spots)}</i><span>Click a spot</span></div>`);
    const html = rows.join('');
    if (list.dataset.html === html) return;
    const held = list.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset : null;
    list.innerHTML = list.dataset.html = html;
    if (held) list.querySelector<HTMLElement>(`[data-action="${held.action}"][data-id="${held.id}"]`)?.focus();
  }

  /** Makes the views show what there is now. */
  async function sync(): Promise<void> {
    const mine = ++turns;
    const stale = () => gone || mine !== turns;
    judged = judge(step());
    const { second } = step();
    if (!judged.transform) merge.together = false;
    refresh();
    if (second && halves.source?.shown?.splat.file !== second) {
      const right = half('source');
      right.shown = null;
      const [shown] = await Promise.all([showOpen(asSplat(second)), right.started]);
      if (stale()) return;
      right.shown = shown;
      right.cloud = shown.cloud;
      right.view.open(shown, null);
      if (judged.transform) follow();
    }
    const left = halves.target;
    const fit = merge.together ? judged.transform : null;
    if (left?.shown && fit !== joined) {
      const { cloud, shape } = left.shown;
      const flat = fit && (await loadFlat(asSplat(second!)));
      if (stale()) return;
      left.cloud = flat ? joinScenes(cloud, flat, between([0, 0, 0, 1], fit!, splat!.turn)) : cloud;
      left.view.show(left.cloud, isOutdoors(shape));
      joined = fit;
    }
    refresh();
  }

  /** Goes on with other spots or another splat. */
  function change(next: Partial<MergeStep>): Promise<void> {
    merge.steps.push({ ...step(), tuned: null, made: undefined, ...next });
    judged = judge(step());
    const { second } = step();
    // The first time two splats fit, the page shows it.
    if (judged.transform && !judged.trouble && merge.jumped !== second && halves.target?.shown) {
      merge.jumped = second;
      merge.together = true;
      stepBack();
    }
    return settle();
  }

  function settle(): Promise<void> {
    news = '';
    chosen = null;
    return sync();
  }

  /** Moves the camera back until all spots are in view. */
  function stepBack(): void {
    const { view } = halves.target!;
    const { shape } = needFirst();
    const spots = step().spots.flatMap(({ target }) => (target ? [turnPoint(splat!.turn, target)] : []));
    const middle = [0, 1, 2].map((k) => spots.reduce((sum, s) => sum + s[k], 0) / spots.length) as unknown as Vec3;
    const wide = Math.max(...spots.map((s) => Math.hypot(...s.map((v, k) => v - middle[k]))));
    const { eye, target } = view.look();
    const back = eye.map((v, k) => v - target[k]);
    const far = Math.max(wide * 4, shape.long * 0.1) / Math.hypot(...back);
    view.frameScan(shape, middle.map((v, k) => v + back[k] * far), middle);
  }

  /** Looks at the second splat from where one looks at the first. */
  function follow(): void {
    const [left, right] = [halves.target, halves.source];
    if (!left?.shown || !right?.shown || !judged.transform) return;
    const move = between(left.shown.splat.turn, invertSim3(judged.transform), right.shown.splat.turn);
    const { eye, target } = left.view.look();
    right.view.frameScan(right.shown.shape, applySim3(move, eye), applySim3(move, target));
  }

  async function openSecond(file: unknown): Promise<void> {
    if (!(file instanceof File)) throw new Error('Expected a file');
    if (!splat) throw new Error('Open a splat first.');
    say(`Opening ${stem(file.name)}…`);
    await checkSplat(file);
    merge.together = false;
    // What was clicked in the first splat still counts.
    await change({ second: file, spots: step().spots.flatMap(({ id, target }) => (target ? [{ id, target }] : [])) });
  }

  /** Improves the fit where the splats overlap. */
  async function refine() {
    const { second, spots } = step();
    const { transform, odd } = judged;
    const { shape } = needFirst();
    if (!second || !transform) throw new Error('Click three spots in both splats first.');
    say('Fine-tuning…');
    const [flat, first] = await Promise.all([loadFlat(asSplat(second)), loadFlat(splat!)]);
    // Lets the page say so before the slow part.
    await new Promise((done) => setTimeout(done, 30));
    if (gone || judged.transform !== transform) return null;
    const tuned = fineTune(flat, first, transform, shape.long, spots.filter((s) => s.id !== odd));
    merge.together = true;
    if (tuned.kept) {
      await settle();
      say(KEPT[tuned.kept]);
    } else {
      merge.steps.push({ ...step(), tuned: tuned.transform });
      await settle();
    }
    return tuned;
  }

  /** Writes both splats into one file, which becomes the open splat. */
  async function save(): Promise<File> {
    const { second } = step();
    if (!splat || !second || !judged.transform) throw new Error('Click three spots in both splats first.');
    const { work } = splat;
    try {
      const { first, merged } = await writeMerged(splat, second, judged.transform, (share) => gone || say(`Writing the splat… ${Math.round(share * 100)}%`));
      merge.steps.push({ ...EMPTY, made: { before: splat.file ?? first, after: merged, sky: work.sky } });
      merge.together = false;
      work.sky = work.sky && { config: work.sky.config };
      host.open(merged, true);
      return merged;
    } finally {
      if (!gone) say('');
    }
  }

  /** Undo and Redo. Taking a merge back opens the splat it started from. */
  function travel(way: 'undo' | 'redo'): Promise<void> | void {
    if (!merge.steps[way === 'undo' ? 'canUndo' : 'canRedo']) return;
    const left = step().made;
    merge.steps[way]();
    const made = way === 'undo' ? left : step().made;
    if (!made || !splat) return settle();
    const { config } = made.sky ?? {};
    splat.work.sky = way === 'undo' ? made.sky : config && { config };
    host.open(way === 'undo' ? made.before : made.after, true);
  }

  const spotWith = (id: unknown): Spot => {
    const spot = step().spots.find((s) => s.id === String(id));
    if (!spot) throw new Error(`There is no spot ${String(id)}`);
    return spot;
  };
  const state = () => ({
    first: splat?.name ?? null,
    second: step().second?.name ?? null,
    view: merge.together ? 'overlay' : 'pick',
    spots: step().spots.map((s) => ({ ...s, fits: judged.grades.get(s.id) ?? null })),
    transform: judged.transform,
    fineTuned: step().tuned !== null,
    odd: judged.odd,
    selected: chosen,
    tint,
    sourceOpacity: strength,
    status: frame.get('[data-status]').textContent,
    canUndo: merge.steps.canUndo,
    canRedo: merge.steps.canRedo,
    canExport: judged.transform !== null,
    looks: { target: halves.target?.view.look() ?? null, source: halves.source?.view.look() ?? null }
  });
  /** Commands hand back what came of them. */
  const then = (act: (args: Args) => unknown) => async (args: Args) => {
    await act(args);
    return state();
  };

  const commands = pageCommands(
    host,
    'merge',
    {
      ...(splat && half('target').view.commands()),
      get_state: { about: 'The two splats, the spots, the fit from the second to the first, and what the page says', readOnly: true, run: state },
      open_second: { about: 'Opens a File as the second splat', run: then((a) => openSecond(a.file)) },
      load_synthetic: {
        about: 'Opens two made-up splats that belong together, with their spots if asked',
        schema: { type: 'object', properties: { spots: { type: 'boolean' }, stitch: { type: 'boolean' } } },
        run: ({ spots, stitch }) => {
          const { targetBytes, sourceBytes, landmarks } = stitch ? createSyntheticStitchPair(1) : createSyntheticAlignmentPair(1);
          host.open(new File([targetBytes as BlobPart], 'first.ply'));
          host.splat!.work.merge = startMerge({
            ...EMPTY,
            second: new File([sourceBytes as BlobPart], 'second.ply'),
            spots: spots ? landmarks.map(({ target, source }, i) => ({ id: String(i + 1), target, source })) : []
          });
        }
      },
      set_view_mode: {
        about: 'Shows the splats side by side (pick) or together (overlay)',
        schema: { type: 'object', properties: { mode: { type: 'string', enum: Object.values(VIEWS) } }, required: ['mode'] },
        run: then(({ mode }) => {
          if (!Object.values(VIEWS).includes(mode as View)) throw new Error('Unknown view');
          if (mode === 'overlay' && !judged.transform) throw new Error('Click three spots in both splats first.');
          if (merge.together && mode === 'pick') follow();
          merge.together = mode === 'overlay';
          return settle();
        })
      },
      set_overlay_style: {
        about: 'How the second splat shows in Together: tinted or not, and how strongly from 0 to 1',
        schema: { type: 'object', properties: { tint: { type: 'boolean' }, sourceOpacity: { type: 'number', minimum: 0, maximum: 1 } } },
        run: then((a) => {
          if (a.tint !== undefined) tint = a.tint === true;
          if (a.sourceOpacity !== undefined) strength = finite(a.sourceOpacity, 'strength', 0, 1);
          refresh();
        })
      },
      frame_scene: {
        about: 'Shows all of each splat',
        run: then(() => {
          for (const which of SIDES) {
            const { shown, view } = halves[which] ?? {};
            if (!shown || !view) continue;
            const { eye, target } = homeLook(shown);
            view.frameScan(shown.shape, eye, target);
          }
        })
      },
      set_landmark: {
        about: 'Puts a spot in the first splat (target) or the second (source), in the coordinates of its file. Without an id it goes where one is missing',
        schema: {
          type: 'object',
          properties: { id: { type: 'string' }, side: { type: 'string', enum: SIDES }, point: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 } },
          required: ['side', 'point']
        },
        run: then((a) => {
          const which = SIDES.find((s) => s === a.side);
          if (!which) throw new Error('side is target or source');
          const id = a.id === undefined ? undefined : String(a.id);
          if (id && !/^[1-9]\d{0,2}$/.test(id)) throw new Error('An id is a number');
          return change({ spots: putSpot(step().spots, which, point3(a.point), id) });
        })
      },
      select_landmark: {
        about: 'Chooses a spot, so the next click moves it. Without an id none is chosen',
        schema: { type: 'object', properties: { id: { type: 'string' } } },
        run: then(async ({ id }) => {
          const next = id == null ? null : spotWith(id).id;
          if (next && merge.together) {
            follow();
            merge.together = false;
          }
          await settle();
          chosen = next;
          refresh();
        })
      },
      remove_landmark: {
        about: 'Removes a spot from both splats',
        schema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        run: then(({ id }) => {
          const spot = spotWith(id);
          return change({ spots: step().spots.filter((s) => s !== spot) });
        })
      },
      refine_icp: { about: 'Fine-tunes the fit where the splats overlap, or keeps it when that is no better', run: refine },
      undo: { about: 'Takes back the last change', run: then(() => travel('undo')) },
      redo: { about: 'Does it again', run: then(() => travel('redo')) },
      export_session: { about: 'The spots and the fit as data', readOnly: true, run: () => exportSession(step(), splat?.file ?? null) },
      import_session: {
        about: 'Takes the spots and the fit from data that export_session made',
        schema: { type: 'object', properties: { session: { type: 'object' } }, required: ['session'] },
        run: then(async ({ session }) => {
          const second = step().second;
          if (!second) throw new Error('Open a second splat first.');
          const imported = importSession(typeof session === 'string' ? JSON.parse(session) : session, { first: splat?.file ?? null, second });
          await change({ spots: imported.spots, tuned: imported.tuned });
          if (imported.mismatch) say('Session file sizes differ from the open splats — check the spots');
        })
      }
    },
    fail
  );

  function run(name: string, args: Args = {}): void {
    frame.fail('');
    commands.run(name, args);
  }

  const sessionFileName = (): string => {
    const base = splat?.file ? stem(splat.file.name) : splat?.name ? stem(splat.name).toLowerCase().replace(/[^a-z0-9]+/g, '-') : 'splat';
    return `${base}.merge.json`;
  };

  const makeSessionFile = (data: AlignmentSessionV2 = exportSession(step(), splat?.file ?? null)): File => {
    if (!step().second) throw new Error('Open a second splat first.');
    return new File([serializeAlignmentSession(data)], sessionFileName(), { type: 'application/json' });
  };

  async function saveSession(): Promise<void> {
    const data = (await commands.call('export_session')) as AlignmentSessionV2;
    if (gone || !step().second) return;
    const file = makeSessionFile(data);
    const url = URL.createObjectURL(file);
    const a = document.createElement('a');
    a.href = url;
    a.download = file.name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  const input = Object.assign(document.createElement('input'), { type: 'file', accept: '.ply,.splat' });
  let opens: Side = 'source';
  input.addEventListener('change', () => {
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    if (opens === 'target') host.open(file);
    else run('open_second', { file });
  });

  const sessionInput = Object.assign(document.createElement('input'), { type: 'file', accept: '.json,application/json' });
  sessionInput.addEventListener('change', async () => {
    const file = sessionInput.files?.[0];
    sessionInput.value = '';
    if (!file) return;
    const currentSecond = step().second;
    try {
      const parsed: unknown = JSON.parse(await file.text());
      if (gone || step().second !== currentSecond) return;
      run('import_session', { session: parsed });
    } catch (error) {
      if (gone || step().second !== currentSecond) return;
      fail(error instanceof SyntaxError ? `Not a merge session: ${error.message}` : error);
    }
  });

  function press(name: string, { dataset: { id } }: HTMLButtonElement): void {
    if (name in VIEWS) return run('set_view_mode', { mode: VIEWS[name as keyof typeof VIEWS] });
    if (name === 'Tint') return run('set_overlay_style', { tint: !tint });
    if (name === 'Fine-Tune') return run('refine_icp');
    if (name === 'Save Session') {
      frame.fail('');
      void saveSession().catch(fail);
      return;
    }
    if (name === 'Import Session') {
      frame.fail('');
      sessionInput.click();
      return;
    }
    if (name === 'Undo' || name === 'Redo') return run(name.toLowerCase());
    if (name === 'spot') return run('select_landmark', { id: id === chosen ? null : id });
    if (name === 'remove') return run('remove_landmark', { id });
    opens = name === 'Open Splat' ? 'target' : 'source';
    input.click();
  }

  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && chosen) return run('select_landmark');
    if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'z') return;
    e.preventDefault();
    run(e.shiftKey ? 'redo' : 'undo');
  };
  addEventListener('keydown', onKey);

  // What Record films: both views, where they are on screen.
  const reel = document.createElement('canvas');
  const pen = reel.getContext('2d')!;
  let filming = false;
  function film({ element, view }: Half): void {
    if (!filming) return;
    const [all, box] = [frame.view.getBoundingClientRect(), element.getBoundingClientRect()];
    const [x, y] = [reel.width / all.width, reel.height / all.height];
    pen.drawImage(view.canvas, (box.x - all.x) * x, (box.y - all.y) * y, box.width * x, box.height * y);
  }

  async function load(): Promise<void> {
    if (!splat) return;
    const left = half('target');
    let placed = false;
    /** The camera is put in place once. After that it is the person's. */
    const put = (part: Pick<Shown, 'cloud' | 'shape'>) => {
      const { eye, target } = placed ? left.view.look() : (host.look ?? homeLook({ splat, ...part } as Shown));
      left.view.show((left.cloud = part.cloud), isOutdoors(part.shape));
      left.view.frameScan(part.shape, eye, target);
      placed = true;
    };
    say(`Loading ${stem(splat.name)}…`);
    const [shown] = await Promise.all([showOpen(splat, (part) => void left.started.then(() => gone || left.shown || put(part), () => {})), left.started]);
    if (gone) return;
    left.shown = shown;
    put(shown);
    news = '';
    const next = waiting;
    waiting = null;
    await (next ? openSecond(next) : sync());
  }
  refresh();
  load().catch(fail);

  return {
    canvas() {
      const ratio = Math.min(devicePixelRatio || 1, 2);
      [reel.width, reel.height] = [frame.view.clientWidth * ratio, frame.view.clientHeight * ratio];
      return reel;
    },
    recording(on) {
      filming = on;
      for (const which of SIDES) if (halves[which]) halves[which].view.filming = on;
    },
    look: () => halves.target?.view.look() ?? null,
    tryTurn: (by) => halves.target?.view.tryTurn(by),
    dropped([first, second]) {
      if (splat && !second) run('open_second', { file: first });
      else {
        waiting = second ?? null;
        host.open(first);
      }
      return true;
    },
    saves: () => [
      { name: 'Merged Splat', make: judged.transform ? save : null, splat: true },
      { name: 'Alignment Session', make: step().second ? () => makeSessionFile() : null }
    ],
    unmount() {
      gone = true;
      removeEventListener('keydown', onKey);
      commands.unregister();
      for (const which of SIDES) halves[which]?.view.dispose();
      root.replaceChildren();
    }
  };
}
