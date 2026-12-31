import { createCommandRegistry, validateColliderDocument, validateFlightDocument, type Bounds3, type Quat4, type Vec3 } from '@splat-tools/contracts';
import { fromDocument, History, sameTurn, turnAbout, turnBoth, turnIn, turnPath, turnPoint, turnSolids, DETAIL, FILL, type SolidState } from '@splat-tools/io';
import { button, errorText, slider, title, type ExampleId, type Look } from '@splat-tools/ui';
import { splatFacts } from '../../../tools/play/src/splat/openSplat';
import { shellOf, showOpen } from '../../../tools/play/src/splat/work';
import type { Hub } from './hub';
import { sizeText } from './files';
import { popover } from './popover';
import './menus.css';

/** Whether two shells fill the same box, give or take a cell. */
function sameBox(a: Bounds3, b: Bounds3): boolean {
  const near = 0.02 * Math.max(...b.max.map((v, k) => v - b.min[k]));
  return b.max.every((v, k) => Math.abs(a.max[k] - v) < near && Math.abs(a.min[k] - b.min[k]) < near);
}

const WATER_FIRST = 'Remove the water before you turn the splat.';

/** The menu under the splat's name: open another, or set this one straight. */
export function mountSplatMenu(hub: Hub, opener: HTMLButtonElement, input: HTMLInputElement) {
  const { element, toggle } = popover(opener, 'ui splat-menu glass', 'Splat', 'left', paint);

  function paint(): void {
    const { splat } = hub;
    const rows = hub.examples.map(
      ([id, name]) =>
        `<button type="button" class="example" data-example="${id}" aria-pressed="${id === splat?.id}"><img src="/previews/example-${id}.webp" width="52" height="52" alt="">${name}</button>`
    );
    element.innerHTML =
      `<button type="button" class="primary" data-action="open">Open Splat</button><small class="ui-note" role="alert"></small>` +
      `<section>${title('Examples')}<div class="examples">${rows.join('')}</div></section>` +
      (splat
        ? `<section>${title('This Splat')}<dl><dt>Splats</dt><dd data-count></dd><dt>Size</dt><dd data-size></dd></dl>` +
          `${slider('straighten', 'Straighten', -45, 45, 0.1)}${button('Flip')}</section>`
        : '');
    if (!splat) return;
    show(0);
    const wet = Boolean(splat.work.solids?.current.water.length);
    for (const e of element.querySelectorAll<HTMLInputElement>('[data-key], [data-action=Flip]')) {
      e.disabled = wet;
      e.title = wet ? WATER_FIRST : '';
    }
    splatFacts(splat).then(
      ({ count, bytes }) => {
        if (hub.splat !== splat) return;
        for (const [key, text] of [['count', count.toLocaleString('en-US')], ['size', sizeText(bytes)]]) {
          const e = element.querySelector(`[data-${key}]`);
          if (e) e.textContent = text;
        }
      },
      (error) => fail(errorText(error))
    );
  }

  function show(degrees: number): void {
    const slide = element.querySelector<HTMLInputElement>('[data-key=straighten]')!;
    slide.value = String(degrees);
    slide.previousElementSibling!.textContent = `${degrees.toFixed(1)}°`;
  }

  function fail(text: string): void {
    toggle(true);
    element.querySelector('[role=alert]')!.textContent = text;
  }

  /** The level direction one looks in. A splat is turned about it, as one would a picture. */
  function ahead(look: Look | null | undefined): Vec3 {
    const [x, z] = look ? [look.target[0] - look.eye[0], look.target[2] - look.eye[2]] : [0, -1];
    const size = Math.hypot(x, z);
    return size > 1e-6 ? [x / size, 0, z / size] : [0, 0, -1];
  }

  function turn(radians: number): void {
    const { splat } = hub;
    if (!splat) throw new Error('Open a splat first.');
    const { work } = splat;
    if (work.solids?.current.water.length) throw new Error(WATER_FIRST);
    const look = hub.page?.look?.() ?? null;
    const by = turnAbout(ahead(look), radians);
    const both = turnBoth(by, splat.turn);
    const size = Math.hypot(...both);
    splat.turn = both.map((v) => v / size) as Quat4;
    if (work.solids) work.solids = turnSolids(work.solids, by);
    if (work.path) work.path = turnPath(work.path, by);
    hub.turned(by, look && sameSpot(look, by));
  }

  /** The same spot in view, from the same side. */
  function sameSpot({ eye, target }: Look, by: Quat4): Look {
    const to = turnPoint(by, target);
    return { target: to, eye: eye.map((v, k) => to[k] + v - target[k]) as Vec3 };
  }

  /** Opens splats, and files made for the splat that is open. One that was `chosen` in the menu becomes the open splat. */
  async function add(files: readonly File[], chosen = false): Promise<void> {
    try {
      const splats = files.filter((f) => /\.(ply|splat)$/i.test(f.name));
      const made = files.filter((f) => /\.json$/i.test(f.name));
      if (!splats.length && !made.length) throw new Error('Splat Tools opens .ply and .splat files.');
      const mine = chosen && splats.length === 1;
      if (splats.length && (mine || !hub.page?.dropped?.(splats))) hub.open(splats[0]);
      for (const file of made) await apply(file);
      toggle(false);
    } catch (error) {
      fail(errorText(error));
    }
  }

  /** Puts saved collision, water or a camera path back on the splat. */
  async function apply(file: File): Promise<void> {
    const { splat } = hub;
    if (!splat) throw new Error(`Open the splat first, then ${file.name}.`);
    const data: unknown = JSON.parse(await file.text());
    const path = validateFlightDocument(data);
    const solids = validateColliderDocument(data);
    if (path.ok) splat.work.path = path.value;
    else if (solids.ok) {
      const state = fromDocument(solids.value, { detail: DETAIL.usual, fill: FILL.usual });
      const made = turnIn(solids.value);
      const bounds = solids.value.scene?.bounds;
      // The splat may be the one that was saved straight. Then it already lies right.
      const { from } = (solids.value._shell ?? {}) as { from?: unknown };
      const straight = made && bounds && splat.file?.name !== from && sameBox(shellOf(await showOpen(splat), state.settings).hull.bounds, bounds);
      const turn = straight ? splat.turn : (made ?? splat.usual);
      // A file with collision only says nothing about the water, so that stays.
      const water = state.water.length || !sameTurn(turn, splat.turn) ? state.water : (splat.work.solids?.current.water ?? []);
      splat.turn = turn;
      splat.work.solids = new History<SolidState>({ ...state, entries: [], water: [] });
      splat.work.solids.push({ ...state, water });
    } else if (hub.route === 'merge' && window.splatTools?.merge) {
      await window.splatTools.merge.run('import_session', { session: data });
      return;
    } else throw new Error(`${file.name} is not a camera path or collision file: ${(data as { track?: unknown }).track ? path.errors[0] : solids.errors[0]}`);
    hub.restart();
  }

  element.addEventListener('click', (e) => {
    const { example, action } = (e.target as Element).closest<HTMLElement>('button')?.dataset ?? {};
    if (example) {
      toggle(false);
      hub.example(example as ExampleId);
    } else if (action === 'open') input.click();
    else if (action === 'Flip') attempt(() => turn(Math.PI));
  });
  element.addEventListener('input', (e) => {
    const degrees = Number((e.target as HTMLInputElement).value);
    show(degrees);
    hub.page?.tryTurn?.(degrees ? turnAbout(ahead(tried), radians(degrees)) : null);
  });
  // The camera moves while the slider does, so the direction is taken when it starts.
  let tried: Look | null | undefined;
  element.addEventListener('pointerdown', () => (tried = hub.page?.look?.()));
  element.addEventListener('keydown', () => (tried ??= hub.page?.look?.()));
  element.addEventListener('change', (e) => {
    const degrees = Number((e.target as HTMLInputElement).value);
    hub.page?.tryTurn?.(null);
    tried = undefined;
    if (degrees) attempt(() => turn(radians(degrees)));
    show(0);
  });

  const radians = (degrees: number) => (degrees * Math.PI) / 180;
  const attempt = (act: () => void) => {
    try {
      act();
    } catch (error) {
      fail(errorText(error));
    }
  };
  const state = () => {
    const { splat, route } = hub;
    const solids = splat?.work.solids?.current;
    return {
      page: route,
      splat: splat && {
        id: splat.id,
        name: splat.name,
        turn: splat.turn,
        shapes: solids?.entries.length ?? 0,
        water: solids?.water.length ?? 0,
        path: Boolean(splat.work.path)
      }
    };
  };
  hub.register(
    'hub',
    createCommandRegistry('hub', [
      {
        name: 'getState',
        title: 'What Is Open',
        description: 'The page, the open splat, and what was made for it.',
        readOnly: true,
        agent: true,
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        run: state
      },
      {
        name: 'openExample',
        title: 'Open an Example',
        description: 'Opens one of the splats that come with the site.',
        agent: true,
        inputSchema: { type: 'object', properties: { id: { type: 'string', enum: hub.examples.map(([id]) => id) } }, required: ['id'], additionalProperties: false },
        run({ id } = {}) {
          if (!hub.examples.some(([e]) => e === id)) throw new Error(`No example "${String(id)}"`);
          hub.example(id as ExampleId);
          return state();
        }
      },
      {
        name: 'go',
        title: 'Go to a Page',
        description: 'Opens a page with the splat that is open.',
        agent: true,
        inputSchema: { type: 'object', properties: { page: { type: 'string' } }, required: ['page'], additionalProperties: false },
        run({ page } = {}) {
          hub.go(String(page));
          return state();
        }
      },
      {
        name: 'straighten',
        title: 'Straighten the Splat',
        description: 'Turns the splat clockwise about the level direction the camera looks in.',
        agent: true,
        inputSchema: { type: 'object', properties: { degrees: { type: 'number', minimum: -180, maximum: 180 } }, required: ['degrees'], additionalProperties: false },
        run({ degrees } = {}) {
          turn(radians(Number(degrees)));
          return state();
        }
      },
      {
        name: 'save',
        title: 'Save',
        description: 'Writes the splat or something made for it to a file, and downloads it.',
        agent: true,
        inputSchema: { type: 'object', properties: { what: { type: 'string' }, download: { type: 'boolean' } }, required: ['what'], additionalProperties: false },
        async run({ what, download } = {}) {
          const { name, size } = await hub.save(String(what), download !== false);
          return { name, size };
        }
      },
      {
        name: 'setRecording',
        title: 'Record',
        description: 'Starts or stops filming the view. The film downloads when it stops.',
        agent: true,
        inputSchema: { type: 'object', properties: { on: { type: 'boolean' } }, required: ['on'], additionalProperties: false },
        run: async ({ on } = {}) => void (await hub.record(on === true))
      }
    ])
  );
  return { toggle, add, fail };
}
