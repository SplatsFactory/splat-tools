import {
  collidersName,
  createCommandRegistry,
  evaluateFlightClearance,
  isVec3,
  validateColliderDocument,
  validateFlightDocument,
  type ColliderEntryV1 as Entry,
  type FlightDocumentV1,
  type JsonSchemaProperty,
  type Quat4,
  type ToolCommandRegistry,
  type Vec3,
  type WaterBodyV1
} from '@splat-tools/contracts';
import {
  defaultFill,
  drawOnOutline,
  isOutdoors,
  levelRange,
  lipOf,
  moveOutlinePoint,
  outlineBetween,
  pickAround,
  pickWater,
  scanHeart,
  scanShape,
  simplifyLine,
  spillOf,
  startWater,
  turnBoth,
  turnAbout,
  withOutline,
  withSpill,
  type Point2,
  type ScanShape,
  type Spill
} from '@splat-tools/io';
import { getDemoScan } from '../../play/src/splat/demoScenes';
import { UPRIGHT, parseSplatFile, turnScene } from '../../play/src/splat/loaders';
import type { GaussianSplatScene } from '../../play/src/splat/types';
import { buildOrientedPaneFromPoints } from '../../play/src/stage/manualPanes';
import { History } from './history';
import { Marks } from './marks';
import { MARKS, Panel, STEPS, type Mark, type Step } from './panel';
import { SURFACES, Solid, type GizmoMode, type Shell, type Surface } from './solid';
import { Stage } from './stage';
import {
  DETAIL,
  FILL,
  LENGTH,
  SHAPES,
  freeId,
  fromDocument,
  lengthText,
  sameTurn,
  toDocument,
  turnEntry,
  type PhysicsState,
  type ShellSettings
} from './state';
import { BALLS, TryRun, type BallKind } from './tryRun';
import './physics.css';

type Host = {
  getTrayFiles(): readonly File[];
  addTrayFile(file: File): void;
  registerToolCommands(id: string, r: ToolCommandRegistry): () => void;
  takeHandoff?(): File | undefined;
};

interface Demo {
  readonly file: string;
  readonly metersPerUnit: number;
  readonly eye: Vec3;
  readonly target: Vec3;
}

const DEMOS: Readonly<Record<string, Demo>> = {
  'SR-22': { file: 'sr-22.splat', metersPerUnit: 1, eye: [4.8, 3.9, 5.5], target: [0, 1.1, 0] },
  // Its untouched scan is not hosted: local builds only.
  ...(import.meta.env.DEV && {
    'Lake Dam': { file: 'lake-summit-dam-scan.splat', metersPerUnit: 16.7, eye: [0.6, 1.5, 4.6], target: [0.35, -0.55, -2.6] }
  })
};

interface Scan {
  readonly name: string;
  /** The user's own file. A demo has none. */
  readonly file?: File;
  /** The splats as they are in the file. */
  readonly raw: GaussianSplatScene;
  /** The splats as shown, turned upright. */
  readonly cloud: GaussianSplatScene;
  readonly turn: Quat4;
  readonly shape: ScanShape;
}

const AS_IT_IS: Quat4 = [0, 0, 0, 1];
/** Demo scans are upright in their files. */
const usualTurn = (file?: File): Quat4 => (file ? UPRIGHT : AS_IT_IS);

/** Work in progress, so a look at another tool does not lose it. Gone when the page closes. */
let kept: { readonly name: string; readonly file?: File; readonly state: PhysicsState } | null = null;

const isSplat = (name: string) => /\.(ply|splat)$/i.test(name);
const busy = () => new Promise((done) => setTimeout(done, 30));

export function mountPhysics(root: HTMLElement, host: Host): () => void {
  const panel = new Panel(root);
  const studio = panel.get('.ph-studio');
  const canvas = panel.get<HTMLCanvasElement>('canvas');
  const view = panel.get('.ph-view');
  const select = panel.get<HTMLSelectElement>('select');
  const stage = new Stage(studio, view, canvas);
  const solid = new Solid(stage);

  let disposed = false;
  let scan: Scan | null = null;
  /** Counts loads and step changes, so a slow one cannot replace a newer one. */
  let turn = 0;
  let history = new History<PhysicsState>({ settings: { detail: DETAIL.usual, fill: 0 }, entries: [], water: [], metersPerUnit: 1, turn: AS_IT_IS });
  /** A change still being made with a slider or a drag. Undo sees only the end of it. */
  let draft: PhysicsState | null = null;
  let shell: (Shell & { readonly settings: ShellSettings; readonly cloud: GaussianSplatScene }) | null = null;
  let spill: { readonly body: WaterBodyV1; readonly read: Spill | null } | null = null;

  let step: Step = 'Solid';
  let selected = '';
  let surface: Surface = 'Wire';
  /** Spots clicked so far for a patch. */
  let corners: Vec3[] | null = null;
  let flight: FlightDocumentV1 | undefined;
  let waterId = '';
  let mark: Mark | null = 'Outline';
  let adding = false;
  let tried: TryRun | null = null;
  let note = '';

  const now = () => draft ?? history.current;
  const need = (): Scan => {
    if (!scan) throw new Error('Scene not ready');
    return scan;
  };
  const body = (): WaterBodyV1 | null => now().water.find((w) => w.id === waterId) ?? now().water[0] ?? null;
  const needBody = (): WaterBodyV1 => {
    const it = body();
    if (!it) throw new Error('Mark some water first');
    return it;
  };

  const marks = new Marks(stage, view, panel.get<HTMLCanvasElement>('.ph-marks'), {
    addWater: (ray) => {
      const { cloud, shape } = need();
      const [from, toward] = [ray.origin.toArray(), ray.direction.toArray()];
      const at = pickWater(cloud, from, toward, shape) ?? pickAround(cloud, from, toward);
      if (at) run('addWater', { at });
      else fail('Click a surface');
    },
    movePoint: (index, to, done) => {
      const moved = moveOutlinePoint(body()!, index, to);
      if (done) commitWater(moved);
      else draftWater(moved);
    },
    draw: (stroke) => run('drawOutline', { stroke }),
    spill: (from, to) => run('markSpill', { from, to }),
    dry: (from, to) => run('markPatch', { from, to }),
    source: (ray) => {
      const at = pickAround(need().cloud, ray.origin.toArray(), ray.direction.toArray());
      if (at) run('markSource', { at });
      else fail('Click a surface');
    }
  });
  stage.onDrawn = () => marks.paint();
  solid.onMoved = (id, to) => run('transform', { id, ...to });

  // State

  const fail = (e: unknown) => {
    if (!disposed) panel.fail(e instanceof Error ? e.message : String(e));
  };

  function commit(change: Partial<PhysicsState>): void {
    need();
    const next = { ...history.current, ...change };
    const check = validateColliderDocument({ version: 1, colliders: next.entries, water: next.water });
    if (!check.ok) {
      draft = null;
      refresh();
      throw new Error(check.errors[0]);
    }
    draft = null;
    corners = null;
    history.push(next);
    refresh();
  }

  const swapped = (state: PhysicsState, next: WaterBodyV1) => state.water.map((w) => (w.id === next.id ? next : w));
  const commitWater = (next: WaterBodyV1) => commit({ water: swapped(history.current, next) });
  function draftWater(next: WaterBodyV1): void {
    draft = { ...now(), water: swapped(now(), next) };
    refresh();
  }

  function shellNow(): Shell {
    const { cloud, shape, name } = need();
    const { settings } = now();
    if (!shell || shell.settings !== settings || shell.cloud !== cloud) {
      shell = { ...solid.build(cloud, shape, settings, name), settings, cloud };
    }
    return shell;
  }

  const documentNow = () => toDocument(shellNow().document, now(), usualTurn(need().file));

  /** The wall under a body's spill. Read again only when that body changes. */
  function spillNow(it: WaterBodyV1): Spill | null {
    const old = spill?.body;
    const same = old?.id === it.id && (draft !== null || (old.spill === it.spill && old.outline === it.outline));
    if (!spill || !same) spill = { body: it, read: spillOf(need().cloud, it, need().shape) };
    return spill.read;
  }

  // Panel

  function refresh(): void {
    if (!scan || disposed) return;
    const state = now();
    if (!sameTurn(scan.turn, state.turn)) {
      scan = turned(scan, state.turn);
      stage.show(scan.cloud, isOutdoors(scan.shape));
    }
    panel.step(step);
    for (const name of ['Undo', 'Redo'] as const) panel.enable(name, name === 'Undo' ? history.canUndo : history.canRedo);
    if (step === 'Solid') refreshSolid(state);
    else solid.show(false);
    marks.sync(step === 'Water' ? { bodies: state.water, selected: body(), mark, adding, extent: scan.shape } : null);
    if (step === 'Water') refreshWater(state);
    if (step === 'Try') refreshTry();
    kept = { name: scan.name, file: scan.file, state: history.current };
    stage.wake();
  }

  function refreshSolid({ entries, settings, metersPerUnit }: PhysicsState): void {
    const { shape } = need();
    if (!entries.some((e) => e.id === selected)) selected = '';
    select.replaceChildren(new Option('Select shape', ''), ...entries.map((e) => new Option(e.label, e.id)));
    select.value = selected;
    panel.get('[data-with="shape"]').hidden = entries.length === 0;
    panel.slide('detail', settings.detail, lengthText((shape.long / settings.detail) * metersPerUnit));
    panel.slide('fill', settings.fill, lengthText(shape.long * settings.fill * metersPerUnit));
    for (const s of SURFACES) panel.press(s, s === surface);
    panel.press('Patch', corners !== null);
    // Water marks belong to the scan as it stands.
    panel.get<HTMLInputElement>('[data-key=straighten]').disabled = now().water.length > 0;
    const { mode } = solid.gizmo;
    panel.press('Move', mode === 'translate');
    panel.press('Rotate', mode === 'rotate');
    panel.press('Scale', mode === 'scale');
    for (const name of ['Move', 'Rotate', 'Scale', 'Delete']) panel.enable(name, selected !== '');

    const { triangles } = shellNow();
    panel.enable('Clear flight', flight !== undefined);
    panel.get('[data-flight]').textContent = '';
    let tooClose: Vec3[] = [];
    if (flight) {
      const report = evaluateFlightClearance(flight, documentNow());
      tooClose = report.violations.map((v) => v.position as Vec3);
      panel.get('[data-flight]').textContent = `${report.violations.length} violations · ${lengthText(report.minClearanceFound * metersPerUnit)} minimum`;
    }
    solid.show(true);
    solid.sync({ entries, selected, surface, corners, tooClose });
    if (corners) panel.say(`Patch · Point ${corners.length + 1} / 3`);
    else panel.say([note, `${triangles.toLocaleString()} triangles`].filter(Boolean).join(' · '));
  }

  function slideLevel(it: WaterBodyV1): void {
    const { metersPerUnit } = now();
    const from = lipOf(it) ?? it.scannedLevel;
    const over = (it.level - from) * metersPerUnit;
    panel.slide('level', it.level, `${over > 0 && !it.spill ? '+' : ''}${lengthText(over)}`, levelRange(it, spillNow(it)));
  }

  function refreshWater({ water, metersPerUnit }: PhysicsState): void {
    const it = body();
    panel.get('[data-bodies]').replaceChildren(
      ...water.map((w) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.dataset.water = w.id;
        b.textContent = w.label;
        b.setAttribute('aria-pressed', String(w === it && !adding));
        return b;
      })
    );
    panel.press('Add water', adding);
    panel.get('[data-with="water"]').hidden = !it;
    if (!it) {
      panel.say(adding ? 'Click the water' : 'No water');
      return;
    }
    for (const m of MARKS) panel.press(m, m === mark && !adding);
    panel.enable('Patch', it.spill !== undefined);
    const what = { Outline: it, 'Spill edge': it.spill, Source: it.source, Patch: it.spill?.dry }[mark ?? 'Outline'];
    const remove = panel.get('[data-action="Delete mark"]');
    remove.textContent = `Delete ${mark && mark !== 'Outline' ? mark.toLowerCase() : it.label}`;
    remove.hidden = !what;
    panel.press('Keep', it.scanned === 'keep');
    panel.press('Remove', it.scanned === 'remove');
    slideLevel(it);
    panel.slide('flow', it.flow, `${Math.round(it.flow * 100)}%`);
    for (const input of panel.all<HTMLInputElement>('[data-key="flow"]')) input.disabled = !it.spill;
    panel.slide('clarity', it.clarity, `${Math.round(it.clarity * 100)}%`);
    const length = need().shape.long * metersPerUnit;
    panel.slide('length', Math.log10(length), lengthText(length));
    const hint = adding ? 'Click the water' : mark === 'Spill edge' ? 'Click both ends of the edge' : mark === 'Patch' ? 'Click both ends of the dry stretch' : mark === 'Source' ? 'Click where water pours in' : '';
    panel.say([note, hint].filter(Boolean).join(' · ') || it.label);
  }

  function refreshTry(): void {
    const it = body();
    for (const name of [...Object.keys(BALLS), 'Pause', 'Start over']) panel.enable(name, tried !== null);
    for (const b of panel.all('[data-action="Pause"]')) b.textContent = tried?.paused ? 'Resume' : 'Pause';
    if (it) slideLevel(it);
    if (!tried) return;
    panel.slide('sun', tried.sun, `${Math.round(tried.sun)}°`);
    const { balls } = tried;
    panel.say([it!.label, ...(balls > 0 ? [`${balls} ${balls === 1 ? 'ball' : 'balls'}`] : [])].join(' · '));
  }

  // Scans and files

  function turned({ name, file, raw }: Pick<Scan, 'name' | 'file' | 'raw'>, turn: Quat4): Scan {
    const cloud = sameTurn(turn, AS_IT_IS) ? raw : turnScene(raw, turn);
    return { name, file, raw, cloud, turn, shape: scanShape(cloud) };
  }

  async function readScan(from: { readonly file: File } | { readonly demo: string }): Promise<Scan> {
    let cloud: GaussianSplatScene | null;
    let name: string;
    if ('file' in from) {
      name = from.file.name;
      panel.say(`Opening ${name}…`);
      const data = await from.file.arrayBuffer();
      cloud = parseSplatFile(data, name);
    } else {
      name = from.demo;
      panel.say(`Opening ${name}…`);
      cloud = await getDemoScan(name, name);
    }
    if (!cloud || cloud.count === 0) throw new Error(`Cannot open ${name}`);
    const file = 'file' in from ? from.file : undefined;
    return turned({ name, file, raw: cloud }, usualTurn(file));
  }

  async function open(from: { readonly file: File } | { readonly demo: string }, build?: (usual: PhysicsState) => PhysicsState): Promise<void> {
    const mine = ++turn;
    let next: Scan;
    try {
      next = await readScan(from);
      await ready;
    } catch (e) {
      if (mine === turn && scan) refresh();
      throw e;
    }
    if (disposed || mine !== turn) return;
    leaveTry();
    const demo = next.file ? undefined : Object.values(DEMOS).find((d) => d.file === next.name);
    const usual: PhysicsState = {
      settings: { detail: DETAIL.usual, fill: defaultFill(next.shape) },
      entries: [],
      water: [],
      metersPerUnit: demo?.metersPerUnit ?? 1,
      turn: next.turn
    };
    history = new History(build ? build(usual) : usual);
    const { turn: shown } = history.current;
    scan = sameTurn(shown, next.turn) ? next : turned(next, shown);
    draft = null;
    shell = null;
    spill = null;
    selected = '';
    corners = null;
    flight = undefined;
    waterId = '';
    mark = 'Outline';
    note = '';
    adding = step === 'Water' && history.current.water.length === 0;
    panel.get('[data-name]').textContent = next.name;
    stage.show(scan.cloud, isOutdoors(scan.shape));
    const { middle, reach } = scanHeart(scan.cloud);
    stage.frameScan(scan.shape, demo?.eye ?? middle.map((v, k) => v + reach * [1.05, 0.9, 1.2][k]), demo?.target ?? middle);
    if (step === 'Try') step = 'Water';
    refresh();
  }

  /** Opens a saved file with its scan, which must be in the Tray unless it is a demo. */
  async function openSaved(input: unknown): Promise<void> {
    const parsed = validateColliderDocument(input);
    if (!parsed.ok) throw new Error(parsed.errors[0]);
    const name = parsed.value.scene?.file;
    const resume = (usual: PhysicsState) => fromDocument(parsed.value, usual);
    if (!name || name === scan?.name) {
      if (!scan) throw new Error('Open its scan first');
      commit(fromDocument(parsed.value, { settings: history.current.settings, turn: usualTurn(scan.file) }));
      return;
    }
    const file = host.getTrayFiles().find((f) => f.name === name);
    if (file) return open({ file }, resume);
    if (Object.values(DEMOS).some((d) => d.file === name)) return open({ demo: name }, resume);
    throw new Error(`Add ${name} to the Tray first`);
  }

  async function openFile(file: File): Promise<void> {
    if (isSplat(file.name)) return open({ file });
    const input = JSON.parse(await file.text()) as Record<string, unknown>;
    if (Array.isArray(input.colliders)) return openSaved(input);
    return openFlight(input);
  }

  function openFlight(input: unknown): void {
    const parsed = validateFlightDocument(input);
    if (!parsed.ok) throw new Error(parsed.errors[0]);
    flight = parsed.value;
    goTo('Solid');
  }

  // Steps

  function leaveTry(): void {
    tried?.stop();
    tried = null;
  }

  function goTo(next: Step): void {
    if (next === 'Try') throw new Error('Use startTry');
    turn++;
    leaveTry();
    step = next;
    corners = null;
    note = '';
    adding = next === 'Water' && now().water.length === 0;
    refresh();
  }

  async function startTry(): Promise<void> {
    const { cloud, name } = need();
    if (tried) return;
    const it = body();
    if (!it) {
      goTo('Water');
      throw new Error('Mark some water first');
    }
    const mine = ++turn;
    step = 'Try';
    draft = null;
    refresh();
    panel.say(`Filling ${it.label}…`);
    try {
      const document = documentNow();
      const next = await TryRun.start(stage, cloud, name, document, now().water.indexOf(it), () => !disposed && mine === turn);
      if (next) tried = next;
    } catch (e) {
      stage.takeBack();
      if (mine === turn) goTo('Water');
      throw e;
    }
    if (mine === turn) refresh();
  }

  // Commands

  const finite = (v: unknown, name: string, min = -Infinity, max = Infinity): number => {
    const n = Number(v);
    if (v === null || v === '' || !Number.isFinite(n) || n < min || n > max) throw new Error(`Invalid ${name}`);
    return n;
  };
  const point2 = (v: unknown): Point2 => {
    if (!Array.isArray(v) || v.length !== 2 || !v.every(Number.isFinite)) throw new Error('Expected [x, z]');
    return [v[0], v[1]];
  };
  const point3 = (v: unknown): Vec3 => {
    if (!isVec3(v)) throw new Error('Expected [x, y, z]');
    return [...v] as Vec3;
  };

  function add(e: Entry): void {
    selected = e.id;
    commit({ entries: [...history.current.entries, e] });
  }

  type Args = Record<string, unknown>;
  const commands: Record<string, { readonly run: (a: Args) => unknown; readonly schema?: JsonSchemaProperty; readonly about: string }> = {
    getState: {
      about: 'The file as it would be saved, and what is selected',
      run: () => ({
        document: structuredClone(documentNow()),
        step,
        selected,
        water: body()?.id ?? null,
        running: tried !== null,
        balls: tried?.balls ?? 0,
        canUndo: history.canUndo,
        canRedo: history.canRedo
      })
    },
    measureWater: { about: 'Reads the running water back from the graphics card', run: () => tried?.measure() ?? null },
    setStep: {
      about: 'Goes to Solid, Water or Try',
      schema: { type: 'object', properties: { step: { type: 'string', enum: STEPS } }, required: ['step'] },
      run: (a) => {
        const next = STEPS.find((s) => s === a.step);
        if (!next) throw new Error('Unknown step');
        need();
        return next === 'Try' ? startTry() : goTo(next);
      }
    },
    openDemo: {
      about: 'Opens a scan that comes with the site',
      schema: { type: 'object', properties: { name: { type: 'string', enum: Object.keys(DEMOS) } }, required: ['name'] },
      run: (a) => {
        const demo = DEMOS[String(a.name)];
        if (!demo) throw new Error('Unknown scan');
        return open({ demo: demo.file });
      }
    },
    openTray: {
      about: 'Opens a scan or a saved file from the File Tray. Without a name, the newest scan',
      schema: { type: 'object', properties: { name: { type: 'string' } } },
      run: (a) => {
        const file = host.getTrayFiles().find((f) => (a.name === undefined ? isSplat(f.name) : f.name === a.name));
        if (!file) throw new Error(a.name === undefined ? 'No Tray splat' : `${String(a.name)} is not in the Tray`);
        return openFile(file);
      }
    },
    openSaved: {
      about: 'Goes on with a saved colliders.json',
      schema: { type: 'object', properties: { document: { type: 'object' } }, required: ['document'] },
      run: (a) => openSaved(a.document)
    },
    straighten: {
      about: 'Turns a scan that leans, clockwise for someone who looks along `ahead`. Water needs a scan that stands level',
      schema: {
        type: 'object',
        properties: { degrees: { type: 'number', minimum: -180, maximum: 180 }, ahead: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 } },
        required: ['degrees']
      },
      run: (a) => {
        const { entries, water, turn } = history.current;
        if (water.length > 0) throw new Error('Straighten the scan before adding water');
        const ahead = a.ahead === undefined ? stage.ahead : point3(a.ahead);
        const size = Math.hypot(...ahead);
        if (!(size > 0)) throw new Error('Expected a direction');
        const by = turnAbout(ahead.map((v) => v / size) as Vec3, (finite(a.degrees, 'degrees', -180, 180) * Math.PI) / 180);
        stage.turnView(by);
        commit({ turn: turnBoth(by, turn), entries: entries.map((e) => turnEntry(e, by)) });
      }
    },
    setShell: {
      about: 'Blocks along the longest side of the scan, and the gap to close as a share of that side',
      schema: {
        type: 'object',
        properties: { detail: { type: 'number', minimum: DETAIL.min, maximum: DETAIL.max }, fill: { type: 'number', minimum: FILL.min, maximum: FILL.max } }
      },
      run: (a) => {
        const { settings } = history.current;
        commit({
          settings: {
            detail: 'detail' in a ? finite(a.detail, 'detail', DETAIL.min, DETAIL.max) : settings.detail,
            fill: 'fill' in a ? finite(a.fill, 'fill', FILL.min, FILL.max) : settings.fill
          }
        });
      }
    },
    addPrimitive: {
      about: 'Adds a shape in the middle of the view',
      schema: { type: 'object', properties: { kind: { type: 'string', enum: SHAPES } }, required: ['kind'] },
      run: (a) => {
        const kind = SHAPES.find((k) => k === a.kind);
        if (!kind) throw new Error('Unknown shape');
        const { id, n } = freeId(kind, history.current.entries);
        const size = need().shape.long * 0.035;
        add({
          kind,
          id,
          label: `${kind} ${n}`,
          position: stage.orbit.target.toArray(),
          dimensions: kind === 'box' ? [size, size, size] : kind === 'sphere' ? [size, 0, 0] : [size * 0.55, size * 1.1, 0]
        });
      }
    },
    addPatch: {
      about: 'Adds a thin pane through three points, for glass and other holes in the shell',
      schema: { type: 'object', properties: { points: { type: 'array', items: { type: 'array' }, minItems: 3, maxItems: 3 } }, required: ['points'] },
      run: (a) => {
        if (!Array.isArray(a.points) || a.points.length !== 3) throw new Error('Expected three points');
        const { id, n } = freeId('pane', history.current.entries);
        const [p, q, r] = a.points.map(point3);
        add(buildOrientedPaneFromPoints(p, q, r, { id, label: `Patch ${n}` }));
      }
    },
    select: {
      about: 'Selects a shape',
      schema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      run: (a) => {
        selected = String(a.id);
        corners = null;
        refresh();
      }
    },
    transform: {
      about: 'Moves, turns or resizes a shape',
      schema: {
        type: 'object',
        properties: { id: { type: 'string' }, position: { type: 'array' }, rotation: { type: 'array' }, dimensions: { type: 'array' } }
      },
      run: (a) => {
        const id = a.id ?? selected;
        const { entries } = history.current;
        if (!entries.some((e) => e.id === id)) throw new Error('Select a shape');
        commit({
          entries: entries.map((e) =>
            e.id !== id
              ? e
              : {
                  ...e,
                  position: (a.position ?? e.position) as Vec3,
                  rotation: (a.rotation ?? e.rotation) as Entry['rotation'],
                  dimensions: (a.dimensions ?? e.dimensions) as Vec3
                }
          )
        });
      }
    },
    remove: {
      about: 'Deletes the selected shape',
      run: () => {
        if (selected) commit({ entries: history.current.entries.filter((e) => e.id !== selected) });
      }
    },
    addWater: {
      about: 'Finds the water around a point on it, or starts a round pool where there is none',
      schema: { type: 'object', properties: { at: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 } }, required: ['at'] },
      run: async (a) => {
        const { cloud, shape } = need();
        const at = point3(a.at);
        panel.say('Finding the shore…');
        const mine = turn;
        await busy();
        if (disposed || mine !== turn) return null;
        const { water } = history.current;
        const { id, n } = freeId('water', water);
        const { body: made, found } = startWater(cloud, at, id, `Water ${n}`, shape);
        waterId = id;
        adding = false;
        mark = 'Outline';
        const leans = !found && need().file !== undefined && sameTurn(history.current.turn, UPRIGHT);
        note = found ? '' : `No open water there. Started a pool${leans ? '. If the scan leans, straighten it under Solid' : ''}`;
        commit({ water: [...water, made] });
        return { id, found };
      }
    },
    selectWater: {
      about: 'Selects a body of water',
      schema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      run: (a) => {
        if (!now().water.some((w) => w.id === a.id)) throw new Error('Unknown water');
        waterId = String(a.id);
        adding = false;
        note = '';
        refresh();
      }
    },
    setOutline: {
      about: 'Replaces the outline of the selected water',
      schema: { type: 'object', properties: { outline: { type: 'array', items: { type: 'array' }, minItems: 3 } }, required: ['outline'] },
      run: (a) => commitWater(withOutline(needBody(), (a.outline as unknown[]).map(point2), need().shape.long * 0.004))
    },
    drawOutline: {
      about: 'Draws a line over the selected water: across it cuts a part off, along a bank it becomes the new bank',
      schema: { type: 'object', properties: { stroke: { type: 'array', items: { type: 'array' }, minItems: 2 } }, required: ['stroke'] },
      run: (a) => {
        const { long } = need().shape;
        const it = needBody();
        const stroke = simplifyLine((a.stroke as unknown[]).map(point2), long * 0.002);
        commitWater(withOutline(it, drawOnOutline(it.outline, stroke), long * 0.004));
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
        commitWater(withSpill(cloud, { ...it, outline: outline.length >= 3 ? outline : it.outline }, line, shape));
      }
    },
    markPatch: {
      about: 'Marks a stretch of the spill that was dry when it was scanned, as shares of its length. Its stone goes behind the falls',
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
        commitWater({ ...it, spill: { ...it.spill, dry } });
      }
    },
    markSource: {
      about: 'Lets more water pour in from a point',
      schema: { type: 'object', properties: { at: { type: 'array' } }, required: ['at'] },
      run: (a) => {
        const it = needBody();
        const [x, y, z] = point3(a.at);
        commitWater({ ...it, source: [x, Math.max(y, it.level + need().shape.long * 0.02), z] });
      }
    },
    removeMark: {
      about: 'Deletes a mark of the selected water. Without its outline the water is gone',
      schema: { type: 'object', properties: { mark: { type: 'string', enum: MARKS } }, required: ['mark'] },
      run: (a) => {
        const it = { ...needBody() };
        note = '';
        if (a.mark === 'Outline') {
          const water = history.current.water.filter((w) => w.id !== it.id);
          adding = water.length === 0;
          commit({ water });
          return;
        }
        if (a.mark === 'Spill edge') delete it.spill;
        else if (a.mark === 'Source') delete it.source;
        else if (a.mark === 'Patch' && it.spill) it.spill = { line: it.spill.line };
        commitWater(it);
      }
    },
    setWater: {
      about: 'Level, flow and clarity of the selected water, and whether the scanned water stays',
      schema: {
        type: 'object',
        properties: {
          level: { type: 'number' },
          flow: { type: 'number', minimum: 0, maximum: 1 },
          clarity: { type: 'number', minimum: 0, maximum: 1 },
          scanned: { type: 'string', enum: ['keep', 'remove'] }
        }
      },
      run: (a) => {
        const it = needBody();
        const next = {
          ...it,
          level: 'level' in a ? finite(a.level, 'level', it.floorY) : it.level,
          flow: 'flow' in a ? finite(a.flow, 'flow', 0, 1) : it.flow,
          clarity: 'clarity' in a ? finite(a.clarity, 'clarity', 0, 1) : it.clarity,
          scanned: (a.scanned ?? it.scanned) as WaterBodyV1['scanned']
        };
        commitWater(next);
        tried?.setLevel(next.level);
      }
    },
    setLength: {
      about: 'Real length of the scan in meters. Waves and falls look right only at the right size',
      schema: { type: 'object', properties: { meters: { type: 'number', minimum: LENGTH.min, maximum: LENGTH.max } }, required: ['meters'] },
      run: (a) => commit({ metersPerUnit: finite(a.meters, 'length', LENGTH.min * 0.99, LENGTH.max * 1.01) / need().shape.long })
    },
    dropBall: {
      about: 'Drops a ball in the running water',
      schema: { type: 'object', properties: { kind: { type: 'string', enum: Object.values(BALLS) } }, required: ['kind'] },
      run: (a) => {
        const kind = Object.values(BALLS).find((k) => k === a.kind);
        if (!kind || !tried) throw new Error(kind ? 'The water is not running' : 'Unknown ball');
        tried.drop(kind as BallKind);
        refresh();
      }
    },
    setTry: {
      about: 'Height of the sun, and whether the water stands still',
      schema: { type: 'object', properties: { sun: { type: 'number', minimum: 25, maximum: 85 }, paused: { type: 'boolean' } } },
      run: (a) => {
        if (!tried) throw new Error('The water is not running');
        if ('sun' in a) tried.sun = finite(a.sun, 'sun', 25, 85);
        if (typeof a.paused === 'boolean') tried.paused = a.paused;
        refresh();
      }
    },
    startOver: {
      about: 'Starts the running water over, without balls',
      run: () => {
        tried?.startOver(needBody().level);
        refresh();
      }
    },
    undo: { about: 'Takes the last change back', run: () => travel(() => history.undo()) },
    redo: { about: 'Makes it again', run: () => travel(() => history.redo()) },
    reset: { about: 'Back to the scan as it was opened', run: () => travel(() => history.reset()) },
    openFlight: {
      about: 'Checks a camera path against the solids. Without a document, the newest flight in the Tray',
      schema: { type: 'object', properties: { document: { type: 'object' } } },
      run: async (a) => {
        if (a.document) return openFlight(a.document);
        const file = host.getTrayFiles().find((f) => /flight.*\.json$/i.test(f.name));
        if (!file) throw new Error('No Tray flight');
        const mine = turn;
        const input: unknown = JSON.parse(await file.text());
        if (!disposed && mine === turn) openFlight(input);
      }
    },
    clearFlight: {
      about: 'Drops the camera path',
      run: () => {
        flight = undefined;
        refresh();
      }
    },
    save: {
      about: 'Saves the shell, shapes and water as one file to the File Tray',
      schema: { type: 'object', properties: { download: { type: 'boolean' } } },
      run: (a) => {
        const result = documentNow();
        const file = new File([JSON.stringify(result)], collidersName(need().name), { type: 'application/json' });
        host.addTrayFile(file);
        if (a.download) {
          const link = document.createElement('a');
          link.href = URL.createObjectURL(file);
          link.download = file.name;
          link.click();
          setTimeout(() => URL.revokeObjectURL(link.href), 1000);
        }
        panel.say(`${file.name} → Tray`);
        return structuredClone(result);
      }
    }
  };

  function travel(go: () => void): void {
    need();
    draft = null;
    corners = null;
    note = '';
    go();
    if (step === 'Water') adding = history.current.water.length === 0;
    refresh();
  }

  const registry = createCommandRegistry(
    'physics',
    Object.entries(commands).map(([name, { run, schema, about }]) => ({
      name,
      title: name,
      description: about,
      readOnly: name === 'getState' || name === 'measureWater',
      inputSchema: schema ?? { type: 'object' },
      run: (a) => run(a ?? {})
    }))
  );
  const unregister = host.registerToolCommands('physics', registry);

  function run(name: string, args: Args = {}): void {
    panel.fail('');
    void registry.run(name, args).catch(fail);
  }

  // Buttons, sliders and clicks

  const pickMark = (next: Mark) => {
    adding = false;
    note = '';
    mark = mark === next ? null : next;
    refresh();
  };
  const pickThree = () => {
    corners = corners ? null : [];
    note = '';
    refresh();
  };
  const turnGizmo = (mode: GizmoMode) => {
    solid.gizmo.setMode(mode);
    refresh();
  };
  const showSurface = (next: Surface) => {
    surface = next;
    refresh();
  };
  const actions: Record<string, () => void> = {
    ...Object.fromEntries(Object.keys(DEMOS).map((name) => [name, () => run('openDemo', { name })])),
    ...Object.fromEntries(SHAPES.map((kind) => [kind[0].toUpperCase() + kind.slice(1), () => run('addPrimitive', { kind })])),
    ...Object.fromEntries(SURFACES.map((s) => [s, () => showSurface(s)])),
    ...Object.fromEntries(Object.entries(BALLS).map(([name, kind]) => [name, () => run('dropBall', { kind })])),
    'Tray splat': () => run('openTray'),
    Move: () => turnGizmo('translate'),
    Rotate: () => turnGizmo('rotate'),
    Scale: () => turnGizmo('scale'),
    Delete: () => run('remove'),
    Undo: () => run('undo'),
    Redo: () => run('redo'),
    Reset: () => run('reset'),
    'Tray flight': () => run('openFlight'),
    'Clear flight': () => run('clearFlight'),
    'Add water': () => {
      adding = !adding || now().water.length === 0;
      note = '';
      refresh();
    },
    Outline: () => pickMark('Outline'),
    'Spill edge': () => pickMark('Spill edge'),
    Source: () => pickMark('Source'),
    // Under Solid it closes holes in the shell, under Water it marks dry stone.
    Patch: () => (step === 'Water' ? pickMark('Patch') : pickThree()),
    'Delete mark': () => run('removeMark', { mark: mark ?? 'Outline' }),
    Keep: () => run('setWater', { scanned: 'keep' }),
    Remove: () => run('setWater', { scanned: 'remove' }),
    Pause: () => run('setTry', { paused: !tried?.paused }),
    'Start over': () => run('startOver'),
    'Save to Tray': () => run('save'),
    Download: () => run('save', { download: true })
  };
  const onClick = (ev: MouseEvent) => {
    const b = (ev.target as HTMLElement).closest<HTMLButtonElement>('button');
    if (!b) return;
    panel.fail('');
    if (b.dataset.step) run('setStep', { step: b.dataset.step });
    else if (b.dataset.water) run('selectWater', { id: b.dataset.water });
    else if (b.dataset.action) actions[b.dataset.action]?.();
  };
  studio.addEventListener('click', onClick);
  select.onchange = () => run('select', { id: select.value });

  const lines = panel.get('.ph-lines');
  panel.slide('straighten', 0, '0.0°');
  /** What a slider shows while it moves, and the command it sends when it stops. */
  const sliders: Record<string, { live(v: number): void; done(v: number): void }> = {
    straighten: {
      live: (v) => {
        lines.hidden = false;
        panel.slide('straighten', v, `${v.toFixed(1)}°`);
        stage.tryTurn(null);
        stage.tryTurn(turnAbout(stage.ahead, (v * Math.PI) / 180));
      },
      done: (degrees) => {
        lines.hidden = true;
        stage.tryTurn(null);
        panel.slide('straighten', 0, '0.0°');
        if (degrees !== 0) run('straighten', { degrees });
      }
    },
    detail: {
      live: (v) => panel.slide('detail', v, lengthText((need().shape.long / v) * now().metersPerUnit)),
      done: (v) => run('setShell', { detail: v })
    },
    fill: {
      live: (v) => panel.slide('fill', v, lengthText(need().shape.long * v * now().metersPerUnit)),
      done: (v) => run('setShell', { fill: v })
    },
    level: {
      live: (level) => {
        draftWater({ ...needBody(), level });
        tried?.setLevel(level);
      },
      done: (level) => run('setWater', { level })
    },
    flow: { live: (flow) => draftWater({ ...needBody(), flow }), done: (flow) => run('setWater', { flow }) },
    clarity: { live: (clarity) => draftWater({ ...needBody(), clarity }), done: (clarity) => run('setWater', { clarity }) },
    length: {
      live: (v) => {
        draft = { ...now(), metersPerUnit: 10 ** v / need().shape.long };
        refresh();
      },
      done: (v) => run('setLength', { meters: 10 ** v })
    },
    sun: { live: (sun) => run('setTry', { sun }), done: () => {} }
  };
  for (const input of panel.all<HTMLInputElement>('[data-key]')) {
    const { live, done } = sliders[input.dataset.key!];
    const act = (go: (v: number) => void) => () => {
      try {
        go(input.valueAsNumber);
      } catch (e) {
        fail(e);
      }
    };
    input.oninput = act(live);
    input.onchange = act(done);
  }

  const picker = panel.get<HTMLInputElement>('input[type=file]');
  picker.onchange = () => {
    const file = picker.files?.[0];
    picker.value = '';
    if (!file) return;
    host.addTrayFile(file);
    run('openTray', { name: file.name });
  };

  let pressed: { readonly x: number; readonly y: number; readonly grabbed: boolean } | null = null;
  canvas.addEventListener('pointerdown', (ev) => {
    pressed = ev.button === 0 ? { x: ev.clientX, y: ev.clientY, grabbed: step === 'Solid' && solid.grabbed } : null;
  });
  canvas.addEventListener('pointerup', (ev) => {
    if (!scan || !pressed || pressed.grabbed || Math.hypot(ev.clientX - pressed.x, ev.clientY - pressed.y) > 4) return;
    const ray = stage.ray(ev);
    if (step === 'Try') tried?.splash(ray);
    if (step !== 'Solid') return;
    if (!corners) {
      const id = solid.shapeOn(ray);
      if (id !== selected) run('select', { id });
      return;
    }
    const at = pickAround(scan.cloud, ray.origin.toArray(), ray.direction.toArray());
    if (!at) return fail('Click a surface');
    corners.push(at);
    if (corners.length < 3) return refresh();
    const points = corners;
    corners = null;
    refresh();
    run('addPatch', { points });
  });
  const onKey = (ev: KeyboardEvent) => {
    if (!(ev.metaKey || ev.ctrlKey) || ev.key.toLowerCase() !== 'z' || step === 'Try') return;
    ev.preventDefault();
    run(ev.shiftKey ? 'redo' : 'undo');
  };
  addEventListener('keydown', onKey);

  const ready = stage.start();
  ready.catch(fail);

  // Opened from the Tray, the file is already in it. Otherwise go on where the user left off.
  const handoff = host.takeHandoff?.();
  const begin = async () => {
    if (handoff) return openFile(handoff);
    if (kept) {
      const { file, name, state } = kept;
      return open(file ? { file } : { demo: name }, () => state);
    }
    return open({ demo: DEMOS['SR-22'].file });
  };
  void begin().catch(async (e) => {
    if (!scan && !disposed) await open({ demo: DEMOS['SR-22'].file }).catch(() => {});
    fail(e);
  });

  return () => {
    disposed = true;
    turn++;
    unregister();
    removeEventListener('keydown', onKey);
    studio.removeEventListener('click', onClick);
    tried?.stop();
    marks.dispose();
    solid.dispose();
    void ready.then(() => stage.dispose(), () => {});
    root.replaceChildren();
  };
}
