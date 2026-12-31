import type { Vec3, WaterBodyV1 } from '@splat-tools/contracts';
import {
  asLake,
  asPool,
  depthRange,
  drawOnOutline,
  freeId,
  LENGTH,
  lengthText,
  levelRange,
  lipOf,
  moveOutlinePoint,
  outlineBetween,
  pickAround,
  pickWater,
  poolDepths,
  simplifyLine,
  spillOf,
  startWater,
  withDepths,
  withOutline,
  withSlope,
  withSpill,
  withSteps,
  type Point2,
  type SolidState,
  type Spill
} from '@splat-tools/io';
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
  type Look,
  type Page,
  type ToolHost
} from '@splat-tools/ui';
import { openWater, underItsSky, waterBudgetFor, type OpenWater } from '../../play/src/modes/water/openWater';
import { pressedQuality, QUALITY_PANEL, qualityCommand, showQuality } from '../../play/src/modes/water/qualityChoice';
import { customWaterSetup } from '../../play/src/modes/water/waterScenes';
import { isTurned } from '../../play/src/splat/openSplat';
import type { PackedSplatCap } from '../../play/src/splat/packed';
import { SplatView } from '../../play/src/splat/SplatView';
import { commit, heartOf, showOpen, type Shown } from '../../play/src/splat/work';
import { Marks, MARKS, marksOf, type Mark } from './marks';
import { Rain, RainTint, RAIN_BAR, RAIN_PANEL, SPEEDS } from './rain';
import { rainGrid } from './runoff';
import { Running } from './running';
import './water.css';

const BALLS = { 'Beach Ball': 'beach', Buoy: 'buoy', 'Steel Ball': 'steel' } as const;
type BallKind = (typeof BALLS)[keyof typeof BALLS];
const SUN = [25, 85] as const;
const HINTS: Partial<Record<Mark, string>> = {
  'Spill Edge': 'Click both ends of the edge the water runs over',
  Source: 'Click where water pours in',
  'Dry Patch': 'Click both ends of the dry stretch',
  Steps: 'Click both ends of the line where the steps meet the floor',
  Slope: 'Click where the floor starts to go down, then where it ends'
};

const PANEL =
  row('Water', 'Rain') + RAIN_PANEL +
  `<div data-for="run">` +
  section('Water', slider('level', 'Level', 0, 1, 'any'), slider('sun', 'Sun', ...SUN, 1), row('Edit Water')) +
  section('Throw In', row(...Object.keys(BALLS)), row('Stir')) +
  QUALITY_PANEL +
  `</div><div data-for="edit" hidden>` +
  section('Edit Water', button('Run Water', 'Run Water', 'class="primary"'), '<div class="wt-list" data-bodies></div>', row('Add Water')) +
  `<div data-body>` +
  section('Kind', row('Lake', 'Pool')) +
  section('Mark', row('Outline', 'Spill Edge', 'Steps', 'Slope'), row('Source', 'Dry Patch'), '<button type="button" data-action="Delete Mark"></button>') +
  section('Water in the Splat', row('Keep', 'Remove')) +
  section(
    'Look',
    slider('edit-level', 'Level', 0, 1, 'any'),
    slider('flow', 'Flow', 0, 1, 0.01),
    slider('depth', 'Depth', 0, 1, 'any'),
    slider('deep-end', 'Deep End', 0, 1, 'any'),
    slider('clarity', 'Clarity', 0, 1, 0.01),
    slider('length', 'Length of the Splat', Math.log10(LENGTH.min), Math.log10(LENGTH.max), 0.002)
  ) +
  `</div>${section('Changes', row('Undo', 'Redo'))}</div>`;

const point2 = (v: unknown): Point2 => {
  if (!Array.isArray(v) || v.length !== 2 || !v.every(Number.isFinite)) throw new Error('Expected [x, z]');
  return [v[0], v[1]];
};
const twoSpots = (a: Record<string, unknown>): [Point2, Point2] => {
  const [from, to] = [point2(a.from), point2(a.to)];
  if (Math.hypot(to[0] - from[0], to[1] - from[1]) < 1e-6) throw new Error('Click two different spots');
  return [from, to];
};
/** Lets the page show that it is busy before a slow part. */
const breathe = () => new Promise((done) => setTimeout(done, 30));

/** Real water in the open splat. Runs it, and lets people mark where it is. */
export function mountWater(root: HTMLElement, host: ToolHost): Page {
  const splat = host.splat!;
  const frame = new Frame(root, { panel: PANEL, bar: row('Pause', 'Reset') + RAIN_BAR, view: '<canvas class="wt-marks"></canvas>' }, { press, slide });
  const tint = new RainTint();
  const view = new SplatView(frame.stage, frame.view, frame.canvas, { splatsOnly: true, shading: tint });
  view.onDeviceLost = () => {
    if (gone) return;
    turns++;
    stop();
    const message = 'The graphics device stopped. Reload the page to try again.';
    fail(message);
    host.onStart?.(new Error(message));
  };

  let gone = false;
  /** Counts what was started, so something slow cannot replace something newer. */
  let turns = 0;
  let editing = false;
  let running: Running | null = null;
  let rain: Rain | null = null;
  let beforeRain: Look | null = null;
  const sheet = frame.get<HTMLCanvasElement>('.wt-marks');
  /** The original splat, shared by editing and rainfall. */
  let shown: Shown | null = null;
  /** A change still being made with a slider or a drag. Undo sees only the end of it. */
  let draft: SolidState | null = null;
  let spill: { readonly body: WaterBodyV1; readonly read: Spill | null } | null = null;
  let waterId = splat.work.water?.which ?? '';
  let mark: Mark | null = 'Outline';
  let adding = false;
  /** Whether the camera was put somewhere yet. */
  let placed = false;
  let note = '';
  let busy = '';

  const need = (): Shown => {
    if (!shown) throw new Error('Use Edit Water first');
    return shown;
  };
  const own = (): readonly WaterBodyV1[] => (draft ?? splat.work.solids?.current)?.water ?? [];
  const body = (): WaterBodyV1 | null => own().find((w) => w.id === waterId) ?? own()[0] ?? null;
  const needBody = (): WaterBodyV1 => {
    const it = body();
    if (!it) throw new Error('Mark some water first');
    return it;
  };
  /** Height of water this deep in the marked body, if there is one. */
  const overFloor = (depth: number): number | undefined => {
    const it = body();
    return it ? it.floorY + depth : undefined;
  };
  const needPool = (): WaterBodyV1 => {
    const it = needBody();
    if (!it.pool) throw new Error('Make this water a pool first');
    return it;
  };
  const metersPerUnit = () => (draft ?? splat.work.solids!.current).metersPerUnit;
  const fail = (error: unknown) => {
    if (gone) return;
    busy = '';
    frame.fail(errorText(error));
    refresh();
  };
  const say = (text: string) => {
    busy = text;
    refresh();
  };

  // Changes

  function change(next: Partial<SolidState>): void {
    draft = null;
    try {
      commit(need().solids, next);
    } finally {
      refresh();
    }
  }
  const swapped = (next: WaterBodyV1) => splat.work.solids!.current.water.map((w) => (w.id === next.id ? next : w));
  const changeBody = (next: WaterBodyV1) => change({ water: swapped(next) });
  function tryBody(next: WaterBodyV1): void {
    draft = { ...splat.work.solids!.current, water: swapped(next) };
    refresh();
  }

  const marks = new Marks(view, frame.view, sheet, {
    addWater(ray) {
      const { cloud, shape } = need();
      const [from, toward] = [ray.origin.toArray(), ray.direction.toArray()];
      const at = pickWater(cloud, from, toward, shape) ?? pickAround(cloud, from, toward);
      if (at) run('addWater', { at });
      else fail('Click a surface');
    },
    movePoint(index, to, done) {
      const moved = moveOutlinePoint(needBody(), index, to);
      if (done) changeBody(moved);
      else tryBody(moved);
    },
    draw: (stroke) => run('drawOutline', { stroke }),
    spill: (from, to) => run('markSpill', { from, to }),
    dry: (from, to) => run('markDry', { from, to }),
    source(ray) {
      const at = pickAround(need().cloud, ray.origin.toArray(), ray.direction.toArray());
      if (at) run('markSource', { at });
      else fail('Click a surface');
    },
    steps: (from, to) => run('markSteps', { from, to }),
    slope: (from, to) => run('markSlope', { from, to })
  });
  view.onDrawn = () => {
    marks.paint();
    rain?.paint(sheet);
    if (running && performance.now() - told > 250) status();
  };

  /** The wall under a body's spill. Read again only when that body changes. */
  function spillNow(it: WaterBodyV1): Spill | null {
    const old = spill?.body;
    const same = old?.id === it.id && (draft !== null || (old.spill === it.spill && old.outline === it.outline));
    if (!spill || !same) spill = { body: it, read: spillOf(need().cloud, it, need().shape) };
    return spill.read;
  }

  // Panel

  function refresh(): void {
    if (gone) return;
    frame.show('.ui-row:has(> [data-action=Rain])', !editing);
    frame.show('[data-for=run]', !editing && !rain);
    frame.show('[data-for=edit]', editing);
    frame.show('[data-for=rain]', !!rain);
    frame.show('.wt-speed', !!rain);
    frame.choose(['Water', 'Rain'], rain ? 'Rain' : 'Water');
    frame.enable('Rain', !busy);
    frame.enable('Water', !busy);
    for (const name of [...Object.keys(BALLS), 'Stir']) frame.enable(name, running !== null);
    for (const name of ['Pause', 'Reset']) frame.enable(name, !!running || !!rain);
    for (const key of ['level', 'sun']) frame.get<HTMLInputElement>(`[data-key=${key}]`).disabled = !running;
    if (rain?.marking) frame.enable('Pause', false);
    frame.rename('Pause', (rain ?? running)?.paused ? 'Resume' : 'Pause');
    frame.press('Stir', running?.stirring ?? false);
    marks.sync(editing && shown ? { bodies: own(), selected: body(), mark, adding, extent: shown.shape } : null);
    if (rain) rain.refresh();
    else if (editing) refreshEdit();
    else refreshRun();
    view.wake();
  }

  function refreshRun(): void {
    if (running) {
      frame.slide('level', running.depth, levelText(running), running.depths);
      frame.slide('sun', running.sun, `${Math.round(running.sun)}°`);
      showQuality(frame, running.quality);
    }
    status();
  }

  function levelText({ depth, setup }: Running): string {
    if (setup.spring) return `${Math.round(depth * 100)}%`;
    const it = body();
    if (it) {
      const over = (it.floorY + depth - (lipOf(it) ?? it.scannedLevel)) * metersPerUnit();
      return `${over > 0 ? '+' : ''}${lengthText(over)}`;
    }
    const { metersPerUnit: real, lipY, lake } = setup;
    const over = lipY !== undefined && lake ? (lake.floorY ?? 0) + depth - lipY : depth;
    return `${lipY !== undefined && over > 0 ? '+' : ''}${lengthText(over * real)}`;
  }

  let told = 0;
  function status(): void {
    told = performance.now();
    const balls = running?.balls ?? 0;
    frame.say(busy || [running?.status() ?? '', balls ? `${balls} ${balls === 1 ? 'ball' : 'balls'}` : ''].filter(Boolean).join(' · '));
  }

  function refreshEdit(): void {
    const it = body();
    frame.get('[data-bodies]').replaceChildren(
      ...own().map((w) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.dataset.action = `water:${w.id}`;
        b.textContent = w.label;
        b.setAttribute('aria-pressed', String(w === it && !adding));
        return b;
      })
    );
    frame.press('Add Water', adding);
    frame.show('[data-body]', it !== null && !adding);
    frame.enable('Run Water', it !== null || !busy);
    frame.enable('Undo', shown?.solids.canUndo ?? false);
    frame.enable('Redo', shown?.solids.canRedo ?? false);
    if (it && shown && !adding) {
      const own = marksOf(it);
      if (mark && !own.includes(mark)) mark = 'Outline';
      for (const m of MARKS) {
        frame.show(`[data-action="${m}"]`, own.includes(m));
        frame.press(m, m === mark);
      }
      frame.show('.ui-row:has(> [data-action=Source])', !it.pool);
      frame.press('Lake', !it.pool);
      frame.press('Pool', it.pool !== undefined);
      frame.enable('Dry Patch', it.spill !== undefined);
      const what = { Outline: it, 'Spill Edge': it.spill, Source: it.source, 'Dry Patch': it.spill?.dry, Steps: it.pool?.steps?.length, Slope: it.pool?.slope }[mark ?? 'Outline'];
      frame.show('[data-action="Delete Mark"]', Boolean(what));
      frame.rename('Delete Mark', `Delete ${mark && mark !== 'Outline' ? mark : it.label}`);
      frame.press('Keep', it.scanned === 'keep');
      frame.press('Remove', it.scanned === 'remove');
      const over = (it.level - (lipOf(it) ?? it.scannedLevel)) * metersPerUnit();
      frame.slide('edit-level', it.level, `${over > 0 && !it.spill ? '+' : ''}${lengthText(over)}`, levelRange(it, spillNow(it)));
      frame.slide('flow', it.flow, `${Math.round(it.flow * 100)}%`);
      frame.get<HTMLInputElement>('[data-key=flow]').disabled = !it.spill;
      const showSlider = (key: string, on: boolean) => frame.show(`.ui-slider:has([data-key=${key}])`, on);
      showSlider('flow', !it.pool);
      showSlider('depth', it.pool !== undefined);
      showSlider('deep-end', it.pool?.slope !== undefined);
      if (it.pool) {
        const [from, to] = poolDepths(it);
        frame.slide('depth', from, lengthText(from * metersPerUnit()), depthRange(it));
        frame.slide('deep-end', to, lengthText(to * metersPerUnit()), depthRange(it));
      }
      frame.slide('clarity', it.clarity, `${Math.round(it.clarity * 100)}%`);
      const length = shown.shape.long * metersPerUnit();
      frame.slide('length', Math.log10(length), lengthText(length));
    }
    frame.say(busy || [note, adding ? 'Click the water in the splat' : (mark && it && HINTS[mark]) || ''].filter(Boolean).join(' · '));
  }

  // Running and editing

  /** Where the camera stands, or null while the splat still loads and there is no view yet. */
  const lookNow = (): Look | null => (placed ? view.look() : null);

  function stop(): Look | null {
    const look = lookNow();
    running?.stop();
    running = null;
    rain?.stop();
    rain = null;
    return look;
  }

  /**
   * What runs: the water that was marked, else the water the example is known for, else a flood over the floor.
   * `onPart` gets it early, with what there is of a splat that is still loading.
   */
  async function choose(onPart: (part: OpenWater) => void, maxSplats: PackedSplatCap): Promise<OpenWater> {
    const water = await openWater(splat, waterId, onPart, maxSplats);
    if (!water || body()) shown ??= await showOpen(splat);
    return water ?? { setup: await underItsSky(splat, customWaterSetup(splat.name, need().cloud)), scale: 1 };
  }

  /** Keeps how the water runs, for the other pages and the next visit. Marked water keeps its level itself. */
  function keep(changed = true, level?: number): void {
    if (!running) return;
    const it = body();
    const { sun, depth } = running;
    splat.work.water = { changed: changed || (splat.work.water?.changed ?? false), sun, depth: it ? null : depth, which: it?.id ?? null };
    if (it && level !== undefined && level !== it.level) changeBody({ ...it, level });
  }

  /** Starts the water. With `look` the camera stays there. */
  async function start(look: Look | null): Promise<void> {
    const mine = ++turns;
    editing = false;
    adding = false;
    note = '';
    draft = null;
    say(running || shown ? 'Filling…' : `Loading ${splat.name}…`);
    await ready;
    if (!view.device) {
      // Without compute there is still the splat to look at.
      shown ??= await showOpen(splat);
      if (gone || mine !== turns) return;
      view.open(shown, look);
      placed = true;
      throw new Error('Running water needs WebGPU: Chrome, or Safari 26 and later.');
    }
    const { device } = view;
    const budget = waterBudgetFor(device);
    let begun = false;
    let settled: Promise<unknown> | null = null;
    const begin = (water: OpenWater) => {
      if (gone || mine !== turns) return;
      if (begun) return running?.grow(water.setup.scene);
      stop();
      const { water: left } = splat.work;
      running = new Running(view, device, water, left, look, budget);
      // Back from another page it is the water it was, not water that starts over.
      if (left && !placed) settled = running.settle();
      keep(false);
      placed = true;
      begun = true;
      refresh();
      host.onStart?.();
    };
    const chosen = await choose(begin, budget.maxPackedSplats);
    if (gone || mine !== turns) return;
    if (!begun) {
      say('Filling…');
      await breathe();
    }
    begin(chosen);
    await settled;
    if (!gone && mine === turns) say('');
  }

  async function startRain(): Promise<void> {
    if (rain) return;
    const mine = ++turns;
    say('Reading terrain…');
    await ready;
    const next = shown ?? (await showOpen(splat));
    await breathe();
    if (gone || mine !== turns) return;
    // Measure before replacing running water: a failed terrain read leaves the current view intact.
    const grid = rainGrid(next.cloud, next.shape);
    shown = next;
    beforeRain = stop();
    editing = adding = false;
    draft = null;
    busy = note = '';
    const { middle, reach } = heartOf(next);
    const [x, y, z] = middle;
    const span = Math.min(next.shape.long, Math.max(next.shape.long * 0.4, reach * 2.8));
    view.open(next, { eye: [x, y + span * 0.79, z + span * 0.61], target: middle });
    placed = true;
    rain = new Rain(view, frame, next, grid, tint, (cell) => run('markEnd', { cell }));
    refresh();
  }

  async function edit(): Promise<void> {
    if (editing) return;
    const mine = ++turns;
    if (!shown) say(`Loading ${splat.name}…`);
    const next = shown ?? (await showOpen(splat));
    await ready;
    if (gone || mine !== turns) return;
    shown = next;
    const look = stop() ?? host.look;
    editing = true;
    note = '';
    adding = own().length === 0;
    view.open(next, look);
    placed = true;
    say('');
  }

  const needRain = (): Rain => {
    if (!rain) throw new Error('Select Rain first');
    return rain;
  };
  const needRunning = (): Running => {
    if (!running) throw new Error('The water is not running');
    return running;
  };
  const point = { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 } as const;

  const commands = pageCommands(
    host,
    'water',
    {
      ...view.commands(),
      getState: {
        about: 'What runs, how high it stands, and the water that was marked',
        readOnly: true,
        run: () => ({
          editing,
          running: running !== null,
          paused: (rain ?? running)?.paused ?? false,
          rain: rain?.state() ?? null,
          depth: running?.depth ?? null,
          depths: running?.depths ?? null,
          sun: running?.sun ?? null,
          quality: running?.quality ?? null,
          balls: running?.balls ?? 0,
          status: rain ? frame.get('[data-status]').textContent : running?.status() ?? '',
          selected: body()?.id ?? null,
          water: structuredClone(own())
        })
      },
      measure: { about: 'Reads the running water back from the graphics card', readOnly: true, run: () => needRunning().measure() },
      rain: { about: 'Start rainfall on the open splat', run: startRain },
      setRain: {
        about: 'Set the storm and playback. Changing rate, duration or assumed length starts a new storm',
        schema: {
          type: 'object',
          properties: {
            mmPerHour: { type: 'number', minimum: 0, maximum: 200 },
            minutes: { type: 'number', minimum: 5, maximum: 360 },
            meters: { type: 'number', minimum: LENGTH.min, maximum: LENGTH.max },
            speed: { type: 'number', enum: SPEEDS },
            blocked: { type: 'boolean' }, paused: { type: 'boolean' }
          }
        },
        run: (a) => {
          needRain().configure(a);
          refresh();
        }
      },
      markEnds: {
        about: 'Start or cancel picking two ends of a culvert',
        run: () => {
          const r = needRain();
          r.mark(!r.marking);
          refresh();
        }
      },
      markEnd: {
        about: 'Pick one end by terrain cell, counted across each row from the minimum x and z',
        schema: { type: 'object', properties: { cell: { type: 'integer', minimum: 0 } }, required: ['cell'] },
        run: (a) => {
          needRain().end(finite(a.cell, 'ground cell', 0));
          refresh();
        }
      },
      clearCulvert: {
        about: 'Remove the culvert and replay from the start',
        run: () => {
          needRain().crossing();
          refresh();
        }
      },
      setRunning: {
        about: 'Level, sun and pause of the running water. Depth is over the floor, in the units of the splat',
        schema: {
          type: 'object',
          properties: { depth: { type: 'number', minimum: 0 }, sun: { type: 'number', minimum: SUN[0], maximum: SUN[1] }, paused: { type: 'boolean' }, stir: { type: 'boolean' } }
        },
        run: (a) => {
          const it = needRunning();
          if ('depth' in a) it.depth = finite(a.depth, 'depth', 0);
          if ('sun' in a) it.sun = finite(a.sun, 'sun', ...SUN);
          if (typeof a.paused === 'boolean') it.paused = a.paused;
          if (typeof a.stir === 'boolean') it.stirring = a.stir;
          if ('depth' in a || 'sun' in a) keep(true, 'depth' in a ? overFloor(it.depth) : undefined);
          refresh();
        }
      },
      throwIn: {
        about: 'Drops a ball in the running water',
        schema: { type: 'object', properties: { ball: { type: 'string', enum: Object.values(BALLS) } }, required: ['ball'] },
        run: (a) => {
          const kind = Object.values(BALLS).find((k) => k === a.ball);
          if (!kind) throw new Error('Unknown ball');
          needRunning().drop(kind as BallKind);
          refresh();
        }
      },
      splash: {
        about: 'Pushes the water down for a moment',
        schema: { type: 'object', properties: { x: { type: 'number' }, z: { type: 'number' } } },
        run: (a) => needRunning().splash(a.x as number | undefined, a.z as number | undefined)
      },
      setQuality: qualityCommand((quality) => {
        needRunning().quality = quality;
        refresh();
      }),
      reset: {
        about: 'Restart the current storm or start water over without balls',
        run: () => {
          if (rain) {
            rain.reset();
            return refresh();
          }
          const it = needRunning();
          it.startOver();
          if (splat.work.water?.changed) keep(true, overFloor(it.depth));
          refresh();
        }
      },
      edit: { about: 'Shows the splat as it was, to mark where its water is', run: edit },
      run: { about: 'Runs the water that was marked', run: () => start(rain ? beforeRain : editing ? view.look() : null) },
      addWater: {
        about: 'Finds the water around a point on it, or starts a round pool where there is none',
        schema: { type: 'object', properties: { at: point }, required: ['at'] },
        run: async (a) => {
          const { cloud, shape, solids } = need();
          const at = point3(a.at);
          const mine = turns;
          say('Finding the shore…');
          await breathe();
          if (gone || mine !== turns) return null;
          const { water } = solids.current;
          const { id, n } = freeId('water', water);
          const { body: made, found } = startWater(cloud, at, id, `Water ${n}`, shape);
          waterId = id;
          adding = false;
          mark = 'Outline';
          busy = '';
          note = found ? '' : `No open water there, so this is a round pool${splat.file && !isTurned(splat) ? '. If the splat leans, undo this and straighten it first' : ''}`;
          change({ water: [...water, made] });
          return { id, found };
        }
      },
      selectWater: {
        about: 'Selects a body of water',
        schema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        run: (a) => {
          if (!own().some((w) => w.id === a.id)) throw new Error('Unknown water');
          waterId = String(a.id);
          adding = false;
          note = '';
          refresh();
        }
      },
      setOutline: {
        about: 'Replaces the outline of the selected water',
        schema: { type: 'object', properties: { outline: { type: 'array', items: { type: 'array' }, minItems: 3 } }, required: ['outline'] },
        run: (a) => changeBody(withOutline(needBody(), (a.outline as unknown[]).map(point2), need().shape.long * 0.004))
      },
      drawOutline: {
        about: 'Draws a line over the selected water: across it cuts a part off, along a bank it becomes the new bank',
        schema: { type: 'object', properties: { stroke: { type: 'array', items: { type: 'array' }, minItems: 2 } }, required: ['stroke'] },
        run: (a) => {
          const { long } = need().shape;
          const it = needBody();
          const stroke = simplifyLine((a.stroke as unknown[]).map(point2), long * 0.002);
          changeBody(withOutline(it, drawOnOutline(it.outline, stroke), long * 0.004));
        }
      },
      markSpill: {
        about: 'Lets the selected water run over its edge between two points on it',
        schema: { type: 'object', properties: { from: { type: 'array' }, to: { type: 'array' } }, required: ['from', 'to'] },
        run: (a) => {
          const { cloud, shape } = need();
          const it = needBody();
          const line = outlineBetween(it.outline, point2(a.from), point2(a.to));
          if (line.length < 2) throw new Error('Click two different spots');
          note = '';
          // The ends become points of the outline, so the two stay together.
          const outline = drawOnOutline(it.outline, line);
          changeBody(withSpill(cloud, { ...it, outline: outline.length >= 3 ? outline : it.outline }, line, shape));
        }
      },
      markDry: {
        about: 'Marks a stretch of the spill edge that was dry, as shares of its length. Its stone goes behind the falls',
        schema: {
          type: 'object',
          properties: { from: { type: 'number', minimum: 0, maximum: 1 }, to: { type: 'number', minimum: 0, maximum: 1 } },
          required: ['from', 'to']
        },
        run: (a) => {
          const it = needBody();
          if (!it.spill) throw new Error('Mark the spill edge first');
          const dry: [number, number] = [finite(a.from, 'from', 0, 1), finite(a.to, 'to', 0, 1)];
          if (dry[1] - dry[0] < 0.01) throw new Error('Click two different spots');
          changeBody({ ...it, spill: { ...it.spill, dry } });
        }
      },
      markSource: {
        about: 'Lets more water pour in from a point',
        schema: { type: 'object', properties: { at: point }, required: ['at'] },
        run: (a) => {
          const it = needBody();
          const [x, y, z] = point3(a.at);
          const source: Vec3 = [x, Math.max(y, it.level + need().shape.long * 0.02), z];
          changeBody({ ...it, source });
        }
      },
      markSteps: {
        about: 'Adds steps to the selected pool. They go up from a line between two points on its edge and fill the smaller side',
        schema: { type: 'object', properties: { from: { type: 'array' }, to: { type: 'array' } }, required: ['from', 'to'] },
        run: (a) => changeBody(withSteps(needPool(), ...twoSpots(a)))
      },
      markSlope: {
        about: 'Lets the floor of the selected pool go down from one point to another',
        schema: { type: 'object', properties: { from: { type: 'array' }, to: { type: 'array' } }, required: ['from', 'to'] },
        run: (a) => changeBody(withSlope(needPool(), ...twoSpots(a)))
      },
      removeMark: {
        about: 'Deletes a mark of the selected water, the last one if it has many. Without its outline the water is gone',
        schema: { type: 'object', properties: { mark: { type: 'string', enum: MARKS } }, required: ['mark'] },
        run: (a) => {
          const it = { ...needBody() };
          note = '';
          if (a.mark === 'Outline') {
            const water = need().solids.current.water.filter((w) => w.id !== it.id);
            adding = water.length === 0;
            return change({ water });
          }
          if (a.mark === 'Spill Edge') delete it.spill;
          else if (a.mark === 'Source') delete it.source;
          else if (a.mark === 'Dry Patch' && it.spill) it.spill = { line: it.spill.line };
          else if (a.mark === 'Steps' && it.pool) it.pool = { ...it.pool, steps: it.pool.steps?.slice(0, -1) };
          else if (a.mark === 'Slope' && it.pool) {
            it.floorY = it.scannedLevel - poolDepths(it)[0];
            it.pool = { ...it.pool };
            delete it.pool.slope;
          }
          changeBody(it);
        }
      },
      setWater: {
        about: 'Kind, level, flow and clarity of the marked water, how deep a pool is, and whether the water in the splat stays',
        schema: {
          type: 'object',
          properties: {
            kind: { type: 'string', enum: ['lake', 'pool'] },
            level: { type: 'number' },
            depth: { type: 'number', minimum: 0 },
            deepEnd: { type: 'number', minimum: 0 },
            flow: { type: 'number', minimum: 0, maximum: 1 },
            clarity: { type: 'number', minimum: 0, maximum: 1 },
            scanned: { type: 'string', enum: ['keep', 'remove'] }
          }
        },
        run: (a) => {
          let it = needBody();
          if (a.kind === 'pool' && !it.pool) it = asPool(it);
          if (a.kind === 'lake' && it.pool) it = asLake(it, need().shape.long);
          if ('depth' in a || 'deepEnd' in a) {
            const [from, to] = poolDepths(needPool());
            it = withDepths(it, [finite(a.depth ?? from, 'depth', 1e-6), finite(a.deepEnd ?? to, 'deep end', 1e-6)]);
          }
          changeBody({
            ...it,
            level: finite(a.level ?? it.level, 'level', it.floorY),
            flow: finite(a.flow ?? it.flow, 'flow', 0, 1),
            clarity: finite(a.clarity ?? it.clarity, 'clarity', 0, 1),
            scanned: (a.scanned ?? it.scanned) as WaterBodyV1['scanned']
          });
        }
      },
      setLength: {
        about: 'Real length of the splat in meters. Waves and falls look right only at the right size',
        schema: { type: 'object', properties: { meters: { type: 'number', minimum: LENGTH.min, maximum: LENGTH.max } }, required: ['meters'] },
        run: (a) => change({ metersPerUnit: finite(a.meters, 'length', LENGTH.min * 0.99, LENGTH.max * 1.01) / need().shape.long })
      },
      undo: { about: 'Takes the last change back', run: () => travel('undo') },
      redo: { about: 'Makes it again', run: () => travel('redo') }
    },
    fail
  );

  function travel(way: 'undo' | 'redo'): void {
    draft = null;
    note = '';
    need().solids[way]();
    adding = own().length === 0;
    refresh();
  }

  function run(name: string, args = {}): void {
    frame.fail('');
    commands.run(name, args);
  }

  function press(name: string): void {
    if (name === 'Rain') return run('rain');
    if (name === 'Water') {
      if (rain) run('run');
      return;
    }
    if (rain) {
      if (name === 'Pause') return run('setRain', { paused: !rain.paused });
      if (name === 'Mark Ends') return run('markEnds');
      if (name === 'Clear') return run('clearCulvert');
      if (name === 'Open' || name === 'Blocked') return run('setRain', { blocked: name === 'Blocked' });
      if (name.endsWith('×')) return run('setRain', { speed: Number(name.slice(0, -1)) });
    }
    if (name in BALLS) return run('throwIn', { ball: BALLS[name as keyof typeof BALLS] });
    const quality = pressedQuality(name);
    if (quality) return run('setQuality', { quality });
    if (name.startsWith('water:')) return run('selectWater', { id: name.slice(6) });
    if ((MARKS as readonly string[]).includes(name)) {
      note = '';
      mark = mark === name ? null : (name as Mark);
      return refresh();
    }
    switch (name) {
      case 'Edit Water':
        return run('edit');
      case 'Run Water':
        return run('run');
      case 'Stir':
        return run('setRunning', { stir: !running?.stirring });
      case 'Pause':
        return run('setRunning', { paused: !running?.paused });
      case 'Reset':
        return run('reset');
      case 'Add Water':
        adding = !adding || own().length === 0;
        note = '';
        return refresh();
      case 'Delete Mark':
        return run('removeMark', { mark: mark ?? 'Outline' });
      case 'Keep':
      case 'Remove':
        return run('setWater', { scanned: name.toLowerCase() });
      case 'Lake':
      case 'Pool':
        return run('setWater', { kind: name.toLowerCase() });
      case 'Undo':
      case 'Redo':
        return run(name.toLowerCase());
    }
  }

  function slide(key: string, value: number, done: boolean): void {
    if (rain) {
      const n = rain.slide(key, value);
      if (done) run('setRain', { [key]: n });
      return;
    }
    if (key === 'sun') return run('setRunning', { sun: value });
    if (key === 'level' && running) {
      running.depth = value;
      frame.slide('level', value, levelText(running));
      if (done) keep(true, overFloor(value));
      return;
    }
    if (!editing) return;
    if (key === 'length') {
      const next = 10 ** value;
      if (done) return run('setLength', { meters: next });
      draft = { ...need().solids.current, metersPerUnit: next / need().shape.long };
      return refresh();
    }
    const name = { 'edit-level': 'level', 'deep-end': 'deepEnd' }[key] ?? key;
    if (done) return run('setWater', { [name]: value });
    const it = needBody();
    const [from, to] = poolDepths(it);
    if (key === 'depth') tryBody(withDepths(it, [value, to]));
    else if (key === 'deep-end') tryBody(withDepths(it, [from, value]));
    else tryBody({ ...it, [name]: value });
  }

  const onKey = (e: KeyboardEvent) => {
    if (!editing || !(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'z') return;
    e.preventDefault();
    run(e.shiftKey ? 'redo' : 'undo');
  };
  addEventListener('keydown', onKey);

  const ready = view.start();
  refresh();
  start(host.look).catch((error) => {
    fail(error);
    host.onStart?.(error);
  });

  return {
    canvas: () => frame.canvas,
    recording: (on) => {
      view.filming = on;
      running?.setFilming(on);
    },
    look: lookNow,
    tryTurn: (by) => {
      if (!running) view.tryTurn(by);
    },
    unmount() {
      gone = true;
      turns++;
      commands.unregister();
      removeEventListener('keydown', onKey);
      stop();
      tint.dispose();
      marks.dispose();
      void ready.then(() => view.dispose(), () => {});
      root.replaceChildren();
    }
  };
}
