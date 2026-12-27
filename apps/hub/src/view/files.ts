import { validateColliderDocument, type Quat4 } from '@splat-tools/contracts';
import { DETAIL, FILL, fromDocument, History, type SolidState } from '@splat-tools/io';
import type { OpenSplat } from '@splat-tools/ui';
import { parseSplatFile } from '../../../../tools/play/src/splat/loaders';
import { keepFlat } from '../../../../tools/play/src/splat/openSplat';
import { isPacked, PackedSplat } from '../../../../tools/play/src/splat/packed';
import { readDeviceHints, selectWaterBudget } from '../../../../tools/play/src/modes/water/waterQuality';
import { ASSETS } from './address';

/** How a file is shown when nobody has turned it, as in the hub. */
const UPRIGHT: Quat4 = [1, 0, 0, 0];
const MISSING = 'The splat could not be loaded. Check the connection.';

async function get(path: string): Promise<Response> {
  const answer = await fetch(ASSETS + path, { credentials: 'omit' }).catch(() => null);
  if (!answer?.ok || !answer.body) throw new Error(MISSING);
  return answer;
}

/** Streams a file. When it is a capped packed splat, stops downloading as soon as the requested steps arrive. */
async function loadScene(
  path: string,
  name: string,
  onShare: (share: number) => void
): Promise<ReturnType<typeof parseSplatFile>> {
  const { maxPackedSplats } = selectWaterBudget(readDeviceHints());
  const controller = new AbortController();
  const answer = await fetch(ASSETS + path, { credentials: 'omit', signal: controller.signal }).catch(() => null);
  if (!answer?.ok || !answer.body) throw new Error(MISSING);
  const size = Number(answer.headers.get('content-length')) || 0;
  const reader = answer.body.getReader();
  let room = new Uint8Array(size > 0 && size <= 1 << 24 ? size : 1 << 18);
  let length = 0;
  let packed: PackedSplat | null = null;
  let checked = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const limit = packed?.neededBytes ?? null;
    const take = limit !== null ? Math.min(value.length, Math.max(0, limit - length)) : value.length;
    if (take > 0) {
      if (length + take > room.length) {
        const target =
          limit !== null ? Math.min(limit, Math.max(room.length * 2, length + take)) : Math.max(room.length * 2, length + take);
        const more = new Uint8Array(target);
        more.set(room.subarray(0, length));
        room = more;
      }
      room.set(take === value.length ? value : value.subarray(0, take), length);
      length += take;
    }
    const bytes = room.subarray(0, length);
    if (!checked && length >= 128) {
      checked = true;
      if (isPacked(bytes)) packed = new PackedSplat(name, 'dry', maxPackedSplats);
    }
    if (packed) {
      packed.read(bytes);
      const total = packed.neededBytes ?? size;
      onShare(total ? Math.min(1, length / total) : 0);
      if (packed.whole) {
        controller.abort();
        void reader.cancel().catch(() => {});
        return packed.scene;
      }
    } else {
      onShare(size ? Math.min(1, length / size) : 0);
    }
  }
  const bytes = room.subarray(0, length);
  if (!checked && isPacked(bytes)) packed = new PackedSplat(name, 'dry', maxPackedSplats);
  if (packed) {
    packed.read(bytes);
    if (!packed.whole) throw new Error(MISSING);
    return packed.scene;
  }
  return parseSplatFile(bytes.slice().buffer, name);
}

/** A splat from the gallery's host with the water that goes with it, as if someone had opened both in Splat Tools. */
export async function openFiles(files: { readonly splat: string; readonly water: string }, onShare: (share: number) => void): Promise<OpenSplat> {
  const name = files.splat.split('/').pop()!;
  const [scene, saved] = await Promise.all([loadScene(files.splat, name, onShare), get(files.water).then((answer) => answer.json() as Promise<unknown>)]);
  const water = validateColliderDocument(saved);
  if (!water.ok || !water.value.water?.length) throw new Error('The water file is not one that Splat Tools can read.');
  const splat: OpenSplat = {
    id: 'file',
    name: 'Splat',
    file: new File([], name),
    usual: UPRIGHT,
    turn: water.value.scene?.rotation ?? UPRIGHT,
    work: { solids: new History<SolidState>(fromDocument(water.value, { detail: DETAIL.usual, fill: FILL.usual })) }
  };
  keepFlat(splat, scene);
  return splat;
}
