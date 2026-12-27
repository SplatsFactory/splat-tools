import type { ColliderEntryV1 as Entry, Vec3 } from '@splat-tools/contracts';
import { DETAIL, FILL, freeId, lengthText, pickAround, SHAPES, type SolidState } from '@splat-tools/io';
import {
  errorText,
  finite,
  Frame,
  pageCommands,
  point3,
  row,
  section,
  slider,
  type Page,
  type ToolHost
} from '@splat-tools/ui';
import { SplatView } from '../../play/src/splat/SplatView';
import { commit, documentOf, shellOf, showOpen, type Shown } from '../../play/src/splat/work';
import { buildOrientedPaneFromPoints } from '../../play/src/stage/manualPanes';
import { Balls } from './balls';
import { Solid, SURFACES, type GizmoMode, type Surface } from './solid';

const GIZMOS: Readonly<Record<string, GizmoMode>> = { Move: 'translate', Rotate: 'rotate', Scale: 'scale' };
const capital = (word: string) => word[0].toUpperCase() + word.slice(1);

const PANEL =
  section('Shell', slider('detail', 'Detail', DETAIL.min, DETAIL.max, 1), slider('fill', 'Fill Gaps', FILL.min, FILL.max, 0.001), row(...SURFACES)) +
  section(
    'Shapes',
    row('Patch', 'Box', 'Sphere'),
    row('Cylinder', 'Capsule'),
    `<div data-shape hidden><select aria-label="Shape"></select>${row('Move', 'Rotate')}${row('Scale', 'Delete')}</div>`,
    row('Undo', 'Redo')
  );

/** Makes the open splat solid: a shell around it, and shapes for what the shell misses. */
export function mountCollision(root: HTMLElement, host: ToolHost): Page {
  const splat = host.splat!;
  const frame = new Frame(root, { panel: PANEL, bar: `${row('Pause', 'Reset', 'Drop Ball')}` }, { press, slide });
  const view = new SplatView(frame.stage, frame.view, frame.canvas);
  const solid = new Solid(view);
  const balls = new Balls(view, () => refresh());
  const select = frame.get<HTMLSelectElement>('select');

  let gone = false;
  let shown: Shown | null = null;
  let built: ReturnType<typeof shellOf> | null = null;
  /** What the balls land on now. */
  let ground: { readonly hull: unknown; readonly entries: unknown } | null = null;
  let selected = '';
  let surface: Surface = 'Wire';
  /** Spots clicked so far for a patch. */
  let corners: Vec3[] | null = null;

  const need = (): Shown => {
    if (!shown) throw new Error('The splat is still loading');
    return shown;
  };
  const state = (): SolidState => need().solids.current;
  const fail = (error: unknown) => {
    if (!gone) frame.fail(errorText(error));
  };

  function change(next: Partial<SolidState>): void {
    corners = null;
    try {
      commit(need().solids, next);
    } finally {
      refresh();
    }
  }

  function refresh(): void {
    if (!shown || gone) return;
    const { shape, solids } = shown;
    const { entries, settings, metersPerUnit } = solids.current;
    const shell = shellOf(shown, settings);
    if (shell !== built) solid.build((built = shell).hull, shape.long);
    if (balls.count && (ground?.hull !== shell.hull || ground.entries !== entries)) {
      ground = { hull: shell.hull, entries };
      balls.land(shell.hull, entries, shape.long);
    }
    if (!entries.some((e) => e.id === selected)) selected = '';
    select.replaceChildren(new Option('Select a shape', ''), ...entries.map((e) => new Option(e.label, e.id)));
    select.value = selected;
    frame.show('[data-shape]', entries.length > 0);
    frame.slide('detail', settings.detail, lengthText((shape.long / settings.detail) * metersPerUnit));
    frame.slide('fill', settings.fill, lengthText(shape.long * settings.fill * metersPerUnit));
    frame.choose(SURFACES, surface);
    frame.press('Patch', corners !== null);
    for (const [name, mode] of Object.entries(GIZMOS)) {
      frame.press(name, selected !== '' && solid.gizmo.mode === mode);
      frame.enable(name, selected !== '');
    }
    frame.enable('Delete', selected !== '');
    frame.enable('Undo', solids.canUndo);
    frame.enable('Redo', solids.canRedo);
    frame.enable('Pause', balls.count > 0);
    frame.enable('Reset', balls.count > 0);
    frame.rename('Pause', balls.paused ? 'Resume' : 'Pause');
    solid.sync({ entries, selected, surface, corners });
    frame.say(corners ? `Click three corners of the hole: ${corners.length} of 3` : '');
  }

  function add(entry: Entry): void {
    selected = entry.id;
    change({ entries: [...state().entries, entry] });
  }

  const commands = pageCommands(
    host,
    'collision',
    {
      ...view.commands(),
      getState: {
        about: 'The collision file as it would be saved, and what is selected',
        readOnly: true,
        run: () => {
          const { solids } = need();
          return { document: documentOf(need()), selected, surface, balls: balls.count, canUndo: solids.canUndo, canRedo: solids.canRedo };
        }
      },
      setShell: {
        about: 'Blocks along the longest side of the splat, and the gap to close as a share of that side',
        schema: {
          type: 'object',
          properties: {
            detail: { type: 'number', minimum: DETAIL.min, maximum: DETAIL.max },
            fill: { type: 'number', minimum: FILL.min, maximum: FILL.max }
          }
        },
        run: (a) => {
          const { detail, fill } = state().settings;
          change({ settings: { detail: finite(a.detail ?? detail, 'detail', DETAIL.min, DETAIL.max), fill: finite(a.fill ?? fill, 'fill', FILL.min, FILL.max) } });
        }
      },
      setSurface: {
        about: 'How the shell is drawn',
        schema: { type: 'object', properties: { surface: { type: 'string', enum: SURFACES } }, required: ['surface'] },
        run: (a) => {
          const next = SURFACES.find((s) => s === a.surface);
          if (!next) throw new Error('Unknown surface');
          surface = next;
          refresh();
        }
      },
      addShape: {
        about: 'Adds a shape in the middle of the view',
        schema: { type: 'object', properties: { kind: { type: 'string', enum: SHAPES } }, required: ['kind'] },
        run: (a) => {
          const kind = SHAPES.find((k) => k === a.kind);
          if (!kind) throw new Error('Unknown shape');
          const { id, n } = freeId(kind, state().entries);
          const size = need().shape.long * 0.035;
          add({
            kind,
            id,
            label: `${capital(kind)} ${n}`,
            position: view.orbit.target.toArray(),
            dimensions: kind === 'box' ? [size, size, size] : kind === 'sphere' ? [size, 0, 0] : [size * 0.55, size * 1.1, 0]
          });
        }
      },
      addPatch: {
        about: 'Adds a thin pane through three points, for glass and other holes in the shell',
        schema: { type: 'object', properties: { points: { type: 'array', items: { type: 'array' }, minItems: 3, maxItems: 3 } }, required: ['points'] },
        run: (a) => {
          if (!Array.isArray(a.points) || a.points.length !== 3) throw new Error('Expected three points');
          const { id, n } = freeId('pane', state().entries);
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
          const { entries } = state();
          if (!entries.some((e) => e.id === id)) throw new Error('Select a shape');
          const { position, rotation, dimensions } = a as Partial<Entry>;
          change({
            entries: entries.map((e) =>
              e.id !== id ? e : { ...e, ...(position && { position }), ...(rotation && { rotation }), ...(dimensions && { dimensions }) }
            )
          });
        }
      },
      remove: {
        about: 'Deletes the selected shape',
        run: () => {
          if (selected) change({ entries: state().entries.filter((e) => e.id !== selected) });
        }
      },
      undo: { about: 'Takes the last change back', run: () => travel('undo') },
      redo: { about: 'Makes it again', run: () => travel('redo') },
      dropBall: {
        about: 'Drops a ball on the splat, over the middle of the view',
        run: () => {
          const { shape } = need();
          const { entries, settings } = state();
          const { hull } = shellOf(need(), settings);
          if (ground?.hull !== hull || ground.entries !== entries) {
            ground = { hull, entries };
            balls.land(hull, entries, shape.long);
          }
          balls.drop();
          refresh();
        }
      },
      setPaused: {
        about: 'Holds the balls where they are',
        schema: { type: 'object', properties: { paused: { type: 'boolean' } }, required: ['paused'] },
        run: (a) => {
          balls.paused = a.paused === true;
          view.wake();
          refresh();
        }
      },
      reset: {
        about: 'Takes the balls away',
        run: () => {
          balls.clear();
          refresh();
        }
      }
    },
    fail
  );

  function travel(way: 'undo' | 'redo'): void {
    corners = null;
    need().solids[way]();
    refresh();
  }

  function run(name: string, args = {}): void {
    frame.fail('');
    commands.run(name, args);
  }
  solid.onMoved = (id, to) => run('transform', { id, ...to });

  function press(name: string): void {
    const kind = SHAPES.find((s) => capital(s) === name);
    if (kind) return run('addShape', { kind });
    if ((SURFACES as readonly string[]).includes(name)) return run('setSurface', { surface: name });
    if (name in GIZMOS) {
      solid.gizmo.setMode(GIZMOS[name]);
      return refresh();
    }
    if (name === 'Patch') {
      corners = corners ? null : [];
      frame.fail('');
      return refresh();
    }
    if (name === 'Pause') return run('setPaused', { paused: !balls.paused });
    const command = { Undo: 'undo', Redo: 'redo', Delete: 'remove', Reset: 'reset', 'Drop Ball': 'dropBall' }[name];
    if (command) run(command);
  }

  function slide(key: string, value: number, done: boolean): void {
    if (!shown) return;
    if (done) return run('setShell', { [key]: value });
    const { long } = shown.shape;
    frame.slide(key, value, lengthText((key === 'detail' ? long / value : long * value) * state().metersPerUnit));
  }

  select.onchange = () => run('select', { id: select.value });

  let pressed: { readonly x: number; readonly y: number; readonly grabbed: boolean } | null = null;
  frame.canvas.addEventListener('pointerdown', (e) => {
    pressed = e.button === 0 ? { x: e.clientX, y: e.clientY, grabbed: solid.grabbed } : null;
  });
  frame.canvas.addEventListener('pointerup', (e) => {
    if (!shown || !pressed || pressed.grabbed || Math.hypot(e.clientX - pressed.x, e.clientY - pressed.y) > 4) return;
    const ray = view.ray(e);
    if (!corners) {
      const id = solid.shapeOn(ray);
      if (id !== selected) run('select', { id });
      return;
    }
    const at = pickAround(shown.cloud, ray.origin.toArray(), ray.direction.toArray());
    if (!at) return fail('Click a surface');
    corners.push(at);
    frame.fail('');
    if (corners.length < 3) return refresh();
    run('addPatch', { points: corners });
  });
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && corners) press('Patch');
    if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'z') return;
    e.preventDefault();
    run(e.shiftKey ? 'redo' : 'undo');
  };
  addEventListener('keydown', onKey);

  /** Counts loads, so a slow one cannot replace a newer one. */
  let loads = 0;
  const ready = view.start();
  async function load(place: boolean): Promise<void> {
    const mine = ++loads;
    const [next] = await Promise.all([showOpen(splat), ready]);
    if (gone || mine !== loads) return;
    shown = next;
    if (place) view.open(next, host.look);
    else view.show(next.cloud, next.shape.floor === null);
    // Let the splat appear before the slow part.
    await new Promise((done) => setTimeout(done, 30));
    if (!gone && mine === loads) refresh();
  }
  for (const name of ['Pause', 'Reset']) frame.enable(name, false);
  frame.say(`Loading ${splat.name}…`);
  load(true).catch((error) => {
    frame.say('');
    fail(error);
  });

  return {
    canvas: () => frame.canvas,
    recording: (on) => {
      view.filming = on;
    },
    look: () => view.look(),
    tryTurn: (by) => view.tryTurn(by),
    turned(by) {
      balls.clear();
      view.turnView(by);
      load(false).catch(fail);
      return true;
    },
    unmount() {
      gone = true;
      commands.unregister();
      removeEventListener('keydown', onKey);
      balls.dispose();
      solid.dispose();
      void ready.then(() => view.dispose(), () => {});
      root.replaceChildren();
    }
  };
}
