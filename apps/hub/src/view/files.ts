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

/** Reads a file, and tells `onShare` how much of it is there, from 0 to 1. */
async function read(path: string, onShare: (share: number) => void): Promise<Uint8Array<ArrayBuffer>> {
  const answer = await get(path);
  const size = Number(answer.headers.get('content-length')) || 0;
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let length = 0;
  for (const reader = answer.body!.getReader(); ; ) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    length += value.length;
    onShare(size ? Math.min(1, length / size) : 0);
  }
  const all = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }
  return all;
}

/** A splat from the gallery's host with the water that goes with it, as if someone had opened both in Splat Tools. */
export async function openFiles(files: { readonly splat: string; readonly water: string }, onShare: (share: number) => void): Promise<OpenSplat> {
  const [bytes, saved] = await Promise.all([read(files.splat, onShare), get(files.water).then((answer) => answer.json() as Promise<unknown>)]);
  const water = validateColliderDocument(saved);
  if (!water.ok || !water.value.water?.length) throw new Error('The water file is not one that Splat Tools can read.');
  const name = files.splat.split('/').pop()!;
  let scene;
  if (isPacked(bytes)) {
    // The version with its water taken out, like the dam. A file with one version has it as both.
    const { maxPackedSplats } = selectWaterBudget(readDeviceHints());
    const packed = new PackedSplat(name, 'dry', maxPackedSplats);
    packed.read(bytes);
    if (!packed.whole) throw new Error(MISSING);
    scene = packed.scene;
  } else scene = parseSplatFile(bytes.buffer, name);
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
