import type { Quat4 } from '@splat-tools/contracts';
import { byteSourceFromBlob, sameTurn, streamTurnedPlyChunks, turnBoth, writeSplat } from '@splat-tools/io';
import { errorText, type OpenSplat, type SaveItem } from '@splat-tools/ui';
import { turnScene } from '../../../tools/play/src/splat/loaders';
import { isTurned, loadFlat } from '../../../tools/play/src/splat/openSplat';
import { documentOf, showOpen } from '../../../tools/play/src/splat/work';
import type { Hub } from './hub';
import { download, fileName } from './files';
import { popover } from './popover';
import './menus.css';

/** A splat as a file that looks here, and in other viewers, the way it is shown now. */
async function splatFile(splat: OpenSplat, usual: Quat4): Promise<File> {
  const { file, turn } = splat;
  if (file && sameTurn(turn, usual)) return file;
  const [x, y, z, w] = usual;
  const by = turnBoth([-x, -y, -z, w], turn);
  const name = (extension: string) => fileName(splat, isTurned(splat) ? 'straight' : '', extension);
  if (file && /\.ply$/i.test(file.name)) {
    try {
      const parts: BlobPart[] = [];
      for await (const part of streamTurnedPlyChunks(byteSourceFromBlob(file), by)) parts.push(part as BlobPart);
      return new File(parts, name('ply'));
    } catch (error) {
      // Not every PLY can be turned row by row.
      console.warn(error);
    }
  }
  return new File([writeSplat(turnScene(await loadFlat(splat), by)) as BlobPart], name('splat'));
}

const json = (splat: OpenSplat, what: string, data: unknown) =>
  new File([JSON.stringify(data, null, 2)], fileName(splat, '', `${what}.json`), { type: 'application/json' });

/** The menu under Save: the splat, and what was made for it. */
export function mountSaveMenu(hub: Hub, opener: HTMLButtonElement) {
  const { element, toggle } = popover(opener, 'ui save-menu glass ph-no-capture', 'Save', 'right', paint);
  let writing = '';

  function items(): SaveItem[] {
    const { splat, page } = hub;
    if (!splat) return [];
    const { solids, path } = splat.work;
    const solid = async (wet: boolean) => {
      const shown = await showOpen(splat);
      const state = shown.solids.current;
      return json(splat, wet ? 'water' : 'colliders', documentOf(shown, wet ? state : { ...state, water: [] }));
    };
    return [
      { name: 'Splat', make: () => splatFile(splat, hub.usual) },
      ...(page?.saves?.() ?? []),
      { name: 'Collision', make: () => solid(false) },
      { name: 'Water', make: solids?.current.water.length ? () => solid(true) : null },
      { name: 'Camera Path', make: path ? () => json(splat, 'flight', path) : null }
    ];
  }

  function paint(): void {
    element.innerHTML =
      items()
        .map(({ name, make }) => `<button type="button" data-what="${name}"${make && !writing ? '' : ' disabled'}>${name}<small>${writing === name ? 'Writing…' : make ? '' : 'None yet'}</small></button>`)
        .join('') + `<small class="ui-note" role="alert"></small>`;
  }

  async function save(what: string, keep = true): Promise<File> {
    const item = items().find(({ name }) => name === what);
    if (!item?.make) throw new Error(item ? `There is no ${what.toLowerCase()} yet.` : `Save has ${items().map((i) => i.name).join(', ') || 'nothing, open a splat first'}.`);
    const made = await item.make();
    const file = item.splat ? await splatFile({ ...hub.splat!, file: made }, hub.usual) : made;
    if (keep) download(file);
    return file;
  }

  element.addEventListener('click', async (e) => {
    const { what } = (e.target as Element).closest<HTMLElement>('button')?.dataset ?? {};
    if (!what || writing) return;
    writing = what;
    paint();
    // Lets the menu say so before a slow part.
    await new Promise((done) => setTimeout(done, 30));
    let wrong = '';
    try {
      await save(what);
      toggle(false);
    } catch (error) {
      wrong = errorText(error);
    }
    writing = '';
    paint();
    element.querySelector('[role=alert]')!.textContent = wrong;
  });
  return { toggle, save };
}
