import type { Quat4, ToolCommandRegistry } from '@splat-tools/contracts';
import type { ExampleId, Look, MountPage, OpenSplat, Page, ToolHost } from '@splat-tools/ui';
import type { Hub } from './hub';
import { load } from './again';
import './style.css';

type PageId = 'merge' | 'sky' | 'collision' | 'water' | 'cloth' | 'squish' | 'camera';
type RouteId = 'home' | PageId;

declare global {
  interface Window {
    splatTools?: Record<string, ToolCommandRegistry>;
  }
}

const SITES = ['splatsviewer.com', 'monroes.space', 'monroes.tech', 'monroes.info'] as const;

/** Id, name, what it does, picture. In the order of the work: put together, clean, make solid, play, film. */
const PAGES: readonly (readonly [PageId, string, string, string])[] = [
  [
    'merge',
    'Merge',
    'Line up two splats of one place and make them one.',
    '<circle cx="84" cy="46" r="24" stroke="#38bdf8" stroke-opacity=".35" stroke-dasharray="3 3"/><circle cx="156" cy="42" r="24" stroke="#e879f9" stroke-opacity=".4" stroke-dasharray="3 3"/><path d="M76 34l72-4M94 48l70-4M80 60l72-4" stroke="#94a3b8" stroke-opacity=".55" stroke-dasharray="2 3"/><g fill="#38bdf8"><circle cx="76" cy="34" r="3"/><circle cx="94" cy="48" r="3"/><circle cx="80" cy="60" r="3"/></g><g fill="#e879f9"><circle cx="148" cy="30" r="3"/><circle cx="164" cy="44" r="3"/><circle cx="152" cy="56" r="3"/></g>'
  ],
  [
    'sky',
    'Sky',
    'Give a splat a clean sky and remove the haze.',
    '<path d="M44 62a76 46 0 0 1 152 0" stroke="#38bdf8" stroke-width="1.6" fill="#38bdf8" fill-opacity=".1"/><path d="M44 62h152" stroke="#94a3b8" stroke-opacity=".5" stroke-dasharray="3 3"/><path d="M60 62l26-16 20 8 28-14 26 22" stroke="#4ade80" stroke-width="1.4" stroke-opacity=".8"/>'
  ],
  [
    'collision',
    'Collision',
    'Make a splat solid, so things can land on it.',
    '<g stroke="#38bdf8" stroke-width="1.5"><path d="M74 30l46-19 46 19v31l-46 17-46-17zM74 30l46 19 46-19M120 49v29"/><path stroke="#4ade80" stroke-dasharray="4 3" d="M74 61l46-19 46 19M120 11v31"/></g>'
  ],
  [
    'water',
    'Water',
    'Real water in a splat, with waves and falls.',
    '<g stroke="#38bdf8" stroke-width="1.6" stroke-linecap="round"><path d="M52 40q17-12 34 0t34 0 34 0 34 0"/><path d="M52 54q17-12 34 0t34 0 34 0 34 0" stroke-opacity=".6"/><path d="M52 68q17-12 34 0t34 0 34 0 34 0" stroke-opacity=".3"/></g><circle cx="120" cy="24" r="9" stroke="#e879f9" stroke-width="1.5"/>'
  ],
  [
    'cloth',
    'Cloth',
    'Drop silk, linen and paper on a splat.',
    '<path d="M52 58Q96 18 122 44T188 34" stroke="#38bdf8" stroke-width="1.6"/><path d="M56 66Q100 30 126 52T186 46" stroke="#e879f9" stroke-width="1.3" stroke-opacity=".65"/><circle cx="120" cy="60" r="12" stroke="#4ade80" stroke-dasharray="3 2" stroke-opacity=".7"/>'
  ],
  [
    'squish',
    'Squish',
    'Turn a splat to rubber and throw it around.',
    '<path d="M78 66c-10-26 12-46 42-46s52 20 42 46c-3 8-81 8-84 0z" stroke="#38bdf8" stroke-width="1.6" fill="#38bdf8" fill-opacity=".1"/><path d="M96 71l12-30 24 0 12 30M108 41l24 30M132 41l-24 30" stroke="#94a3b8" stroke-opacity=".45"/><path d="M60 40v24m-5-6 5 6 5-6M180 40v24m-5-6 5 6 5-6" stroke="#e879f9" stroke-width="1.4" stroke-linecap="round"/>'
  ],
  [
    'camera',
    'Camera',
    'Draw a camera path and film along it.',
    '<ellipse cx="120" cy="46" rx="76" ry="24" stroke="#38bdf8" stroke-opacity=".28"/><path d="M48 53c18 14 78 20 124 8 15-4 24-11 24-17" stroke="#38bdf8" stroke-width="1.6" stroke-linecap="round"/><circle cx="120" cy="46" r="6" fill="#38bdf8" fill-opacity=".2" stroke="#38bdf8" stroke-width="1.4"/><path d="M120 46l48-15" stroke="#94a3b8" stroke-opacity=".55" stroke-dasharray="2 3"/><polygon points="168,31 180,25 180,37" fill="#38bdf8" fill-opacity=".3" stroke="#38bdf8" stroke-width="1.2"/><g fill="#e2e8f0"><circle cx="64" cy="59" r="2.5"/><circle cx="118" cy="69" r="2.5"/></g>'
  ]
];

const EXAMPLES: Hub['examples'] = [
  ['dam', 'Lake Summit Dam'],
  ['sr22', 'Cirrus SR-22'],
  ['bear', 'Teddy Bear'],
  ['atelier', 'Atelier Room'],
  // Its water is still being worked on, and its files are not hosted: local builds only.
  ...(import.meta.env.DEV ? [['spring', 'Cedar Mountain Spring'] as const] : [])
];

/** The example a page shows until someone picks a splat. Merge starts empty. */
const FIRST: Partial<Record<RouteId, ExampleId>> = { sky: 'dam', collision: 'sr22', water: 'dam', cloth: 'sr22', squish: 'bear', camera: 'sr22' };

/** Every page loads through a dynamic import; nothing here is in the hub entry. */
const LOADERS: Record<PageId, () => Promise<MountPage>> = {
  merge: () => import('@splat-tools/merge').then((m) => m.mountMerge),
  sky: () => import('../../../tools/sky/src/index').then((m) => m.mountSky),
  collision: () => import('../../../tools/collision/src/index').then((m) => m.mountCollision),
  water: () => import('../../../tools/water/src/index').then((m) => m.mountWater),
  cloth: () => import('@splat-tools/play').then((m) => m.mountCloth),
  squish: () => import('@splat-tools/play').then((m) => m.mountSquish),
  camera: () => import('@splat-tools/flight').then((m) => m.mountCamera)
};

const SAME: Quat4 = [0, 0, 0, 1];
/** Splats come out of training upside down. */
const UPRIGHT: Quat4 = [1, 0, 0, 0];

const isPage = (id: string): id is PageId => Object.hasOwn(LOADERS, id);
const isExample = (id: string | null): id is ExampleId => EXAMPLES.some(([e]) => e === id);

const examples = new Map<ExampleId, OpenSplat>();
function example(id: ExampleId): OpenSplat {
  let splat = examples.get(id);
  if (!splat) examples.set(id, (splat = { id, name: EXAMPLES.find(([e]) => e === id)![1], usual: SAME, turn: SAME, work: {} }));
  return splat;
}

/** What the person chose. Until then every page shows its own example. */
let picked: OpenSplat | null = null;
let splat: OpenSplat | null = null;
let look: Look | null = null;
/** Whether someone moved the camera here. If not, the next page may start from where it looks best. */
let moved = false;
let page: Page | null = null;
let route: RouteId = 'home';
let epoch = 0;

const analytics = import('./analytics')
  .then((m) => (m.initAnalytics(), m))
  .catch(() => null);

function register(toolId: string, registry: ToolCommandRegistry): () => void {
  const tools = (window.splatTools ??= {});
  tools[toolId] = registry;
  return () => {
    if (tools[toolId] === registry) delete tools[toolId];
  };
}

const root = document.getElementById('app')!;
root.innerHTML =
  `<header class="hub-bar"><div class="hub-left"><a class="brand" href="/" data-route="home" aria-label="Splat Tools home"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="7.5" stroke="#38bdf8" stroke-width="1.6" stroke-opacity=".85"/><circle cx="12" cy="12" r="2.6" fill="#38bdf8"/><path d="M12 2v3.5M12 18.5V22M2 12h3.5M18.5 12H22" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-opacity=".7"/></svg><span>Splat Tools</span></a>` +
  // A file's name is nobody else's business: `ph-no-capture` keeps analytics off it.
  `<button type="button" class="bar-btn splat-btn ph-no-capture" aria-haspopup="dialog" aria-expanded="false"><span></span><i aria-hidden="true"></i></button><input id="splat-file" type="file" multiple hidden accept=".ply,.splat,.json"></div>` +
  `<nav class="hub-nav" aria-label="Pages">${PAGES.map(([id, name]) => `<a href="/${id}" data-route="${id}">${name}</a>`).join('')}</nav>` +
  `<div class="hub-right"><button type="button" class="bar-btn rec-btn"><i aria-hidden="true"></i><span>Record</span></button><button type="button" class="bar-btn save-btn" aria-haspopup="menu" aria-expanded="false">Save</button></div></header>` +
  `<main class="hub-main"></main>`;

const find = <E extends HTMLElement>(selector: string) => root.querySelector<E>(selector)!;
const stage = find('.hub-main');
const splatButton = find<HTMLButtonElement>('.splat-btn');
const recordButton = find<HTMLButtonElement>('.rec-btn');
const saveButton = find<HTMLButtonElement>('.save-btn');
const input = find<HTMLInputElement>('#splat-file');

const hub: Hub = {
  get splat() {
    return splat;
  },
  get page() {
    return page;
  },
  get route() {
    return route;
  },
  usual: UPRIGHT,
  examples: EXAMPLES,
  example: (id) => pick(example(id)),
  open(file, keep) {
    pick({ id: 'file', usual: UPRIGHT, turn: UPRIGHT, work: {}, ...(keep && splat), name: file.name, file }, keep);
  },
  turned(by, from) {
    picked = splat;
    moved = true;
    if (page?.turned?.(by)) return;
    void mount(route, from);
  },
  restart() {
    picked = splat;
    void mount(route);
  },
  go: (to) => navigate(`/${to}`),
  save: (what, download) => loadSave().then((m) => m.save(what, download)),
  record: (on) => loadRecorder().then((m) => m.on !== on && m.toggle()),
  register
};

const host: ToolHost = {
  get splat() {
    return splat;
  },
  get look() {
    return look;
  },
  open: hub.open,
  go: hub.go,
  registerToolCommands: register
};

const loadMenu = once(() => import('./splatMenu').then((m) => m.mountSplatMenu(hub, splatButton, input)));
const loadSave = once(() => import('./saveMenu').then((m) => m.mountSaveMenu(hub, saveButton)));
const loadRecorder = once(() => import('./recorder').then((m) => m.mountRecorder(hub, recordButton)));

function once<T>(part: () => Promise<T>): () => Promise<T> {
  let loaded: Promise<T> | undefined;
  return () => (loaded ??= load(part));
}

const stand = (): Look | null => (moved && page?.look?.()) || look;

function pick(next: OpenSplat, keep = false): void {
  look = keep ? stand() : null;
  moved = false;
  picked = splat = next;
  showBar();
  if (route !== 'home' && !page?.changed?.()) void mount(route, look);
}

function showBar(): void {
  splatButton.firstElementChild!.textContent = splat?.name ?? 'Open Splat';
  recordButton.disabled = !page?.canvas;
  saveButton.disabled = !splat;
  for (const a of root.querySelectorAll<HTMLAnchorElement>('.hub-nav a')) {
    const active = a.dataset.route === route;
    a.classList.toggle('active', active);
    if (active) {
      a.setAttribute('aria-current', 'page');
      // On a phone the menu is wider than the screen.
      a.scrollIntoView({ block: 'nearest', inline: 'center' });
    } else a.removeAttribute('aria-current');
  }
}

function renderHome(): void {
  const cards = PAGES.map(
    ([id, name, what, svg]) =>
      `<a class="tool-card" href="/${id}" data-route="${id}"><div class="tool-art"><svg viewBox="0 0 240 88" fill="none" aria-hidden="true">${svg}</svg></div><div class="tool-body"><strong>${name}</strong><p>${what}</p></div></a>`
  ).join('');
  const sites = SITES.map((s) => `<a href="https://${s}" target="_blank" rel="noreferrer">${s}<span aria-hidden="true">↗</span></a>`).join('');
  stage.innerHTML =
    `<section class="hub-home"><div class="hero"><div><h1>Splat Tools</h1><p>Files stay in this browser.</p></div><label class="drop" for="splat-file"><strong>Open Splat</strong>or drop one anywhere <code>.ply</code><code>.splat</code></label></div>` +
    `<div class="tool-cards">${cards}</div><nav class="net-links" aria-label="Monroe network">${sites}</nav></section>`;
}

async function mount(next: RouteId, from = stand()): Promise<void> {
  const mine = ++epoch;
  const before = splat;
  // Work on an example is a choice too: it comes along to the next page.
  if (!picked && splat && (splat.work.path || splat.work.solids?.canUndo)) picked = splat;
  page?.unmount();
  page = null;
  route = next;
  moved = false;
  const first = FIRST[next];
  splat = picked ?? (first ? example(first) : null);
  look = splat === before ? from : null;
  stage.dataset.route = next;
  const name = PAGES.find(([id]) => id === next)?.[1];
  document.title = name ? `${name} · Splat Tools` : 'Splat Tools';
  showBar();
  if (next === 'home') return renderHome();

  void analytics.then((m) => m?.trackToolMounted(next));
  stage.innerHTML = `<div class="loading-shell">Loading ${name}…</div>`;
  try {
    const start = await load(LOADERS[next]);
    if (mine !== epoch) return;
    page = start(stage, host);
    showBar();
  } catch (error) {
    console.error(error);
    if (mine === epoch) stage.innerHTML = `<div class="loading-shell">Could not load ${name}. <a href="/${next}">Try again</a></div>`;
  }
}

/** Where a link leads. Old addresses still work, and `?scene=` opens an example. */
function follow(): void {
  const { pathname } = location;
  const query = new URLSearchParams(location.search);
  const [scene, mode] = [query.get('scene'), query.get('mode')];
  let name = pathname.split('/')[1];
  if (name === 'play') name = mode === 'water' ? 'water' : mode === 'tet' || mode === 'squish' ? 'squish' : 'cloth';
  else if (name === 'physics' || name === 'colliders') name = 'collision';
  else if (name === 'flight') name = 'camera';
  if (isExample(scene)) picked = example(scene);
  const next = isPage(name) ? name : 'home';
  query.delete('scene');
  query.delete('mode');
  const rest = query.size ? `?${query}` : '';
  const path = next === 'home' ? '/' : `/${next}`;
  if (pathname !== path || location.search !== rest) history.replaceState({}, '', path + rest);
  void mount(next);
  if (name === 'inspect') void loadMenu().then((m) => m.toggle(true));
}

function navigate(path: string): void {
  if (location.pathname !== path) history.pushState({}, '', path);
  follow();
}

splatButton.addEventListener('click', () => void loadMenu().then((m) => m.toggle()));
saveButton.addEventListener('click', () => void loadSave().then((m) => m.toggle()));
recordButton.addEventListener('click', () => void loadRecorder().then((m) => m.toggle()));
input.addEventListener('change', () => {
  const files = [...(input.files ?? [])];
  input.value = '';
  void loadMenu().then((m) => m.add(files));
});
setTimeout(loadMenu, 1200);

stage.addEventListener('wheel', (e) => (moved ||= e.target instanceof HTMLCanvasElement), { passive: true });
stage.addEventListener('pointermove', (e) => (moved ||= e.buttons > 0 && e.target instanceof HTMLCanvasElement));

let dragging = 0;
addEventListener('dragover', (e) => {
  e.preventDefault();
  if (!e.dataTransfer?.types.includes('Files')) return;
  root.classList.add('dragging');
  clearTimeout(dragging);
  dragging = window.setTimeout(() => root.classList.remove('dragging'), 500);
});
addEventListener('drop', (e) => {
  e.preventDefault();
  root.classList.remove('dragging');
  const files = [...(e.dataTransfer?.files ?? [])];
  if (files.length) void loadMenu().then((m) => m.add(files));
});
root.addEventListener('click', (e) => {
  const link = (e.target as HTMLElement).closest<HTMLAnchorElement>('a[data-route]');
  if (!link || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  navigate(link.getAttribute('href')!);
});
addEventListener('popstate', follow);

follow();
