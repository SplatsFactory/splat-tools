import type { ToolCommandRegistry } from '@splat-tools/contracts';
import type { OpenSplat, Page, ToolHost } from '@splat-tools/ui';
import { load } from '../again';
import { readAddress } from './address';
import './view.css';

/**
 * The Water page without the bar and the panel, for a frame in the gallery at monroes.space. Nothing here counts
 * visits: the gallery has counted this one already.
 *
 * It tells the gallery how it goes with `{ type: 'splat-tools:view', state }`:
 * `loading` (with `share`, 0 to 1, when that is known), `ready` when the water is on screen, `failed` (with `reason`:
 * `webgpu` or `error`), `touched` when someone first touches the scene, and `escape` for that key.
 */
type State = 'loading' | 'ready' | 'failed' | 'touched' | 'escape';

const root = document.getElementById('view')!;

/** `_headers` decides who may show this page, and there is nothing private in it, so any parent may read it. */
const tell = (state: State, more: { share?: number; reason?: 'webgpu' | 'error' } = {}) => {
  if (parent !== window) parent.postMessage({ type: 'splat-tools:view', state, ...more }, '*');
};

function fail(text: string, reason: 'webgpu' | 'error'): void {
  root.classList.remove('running');
  root.classList.add('failed');
  let note = root.querySelector('[role=alert]');
  if (!note) {
    note = root.appendChild(document.createElement('p'));
    note.setAttribute('role', 'alert');
  }
  note.textContent = text;
  tell('failed', { reason });
}

const register = (toolId: string, registry: ToolCommandRegistry): (() => void) => {
  (window.splatTools ??= {})[toolId] = registry;
  return () => {
    delete window.splatTools?.[toolId];
  };
};

async function start(): Promise<Page | null> {
  const asked = readAddress(location.search);
  tell('loading');
  if (!(await navigator.gpu?.requestAdapter())) {
    fail('Moving water needs WebGPU: Chrome, or Safari 26 and later.', 'webgpu');
    return null;
  }
  const { example, files, look } = asked;
  const still: OpenSplat['turn'] = [0, 0, 0, 1];
  const [mountWater, splat] = await Promise.all([
    load(() => import('../../../../tools/water/src/index').then((m) => m.mountWater)),
    example
      ? { id: example, name: 'Splat', usual: still, turn: still, work: {} }
      : load(() => import('./files')).then((m) => m.openFiles(files!, (share) => tell('loading', { share })))
  ]);
  const host: ToolHost = {
    splat,
    look,
    open() {},
    go() {},
    registerToolCommands: register,
    onStart(problem) {
      if (problem) return fail(problem instanceof Error ? problem.message : String(problem), 'error');
      root.classList.add('running');
      // The first frame is drawn in the next one, and on screen in the one after.
      requestAnimationFrame(() => requestAnimationFrame(() => tell('ready')));
    }
  };
  return mountWater(root, host);
}

addEventListener('pointerdown', () => tell('touched'), { once: true });
addEventListener('keydown', ({ key }) => {
  if (key === 'Escape') tell('escape');
});

start().catch((error) => {
  console.error(error);
  fail(error instanceof Error ? error.message : String(error), 'error');
});
