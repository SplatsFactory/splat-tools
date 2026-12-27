import type { Sim3Transform } from '@splat-tools/contracts';
import { byteSourceFromBlob, readPlyHeader, requireFloat32BinaryPly, streamMergedPlyChunks, withoutSky, writePly } from '@splat-tools/io';
import type { OpenSplat } from '@splat-tools/ui';
import { loadFlat, plyOf } from '../../play/src/splat/openSplat';

/** Browsers don't read more than this at once. */
const BIGGEST = 2 ** 31 - 1;
/** What every splat has. A mesh has none of it. */
const FIELDS = ['x', 'opacity', 'scale_0', 'rot_0'];
/** Bytes to keep in memory before they are handed to the browser, which may put them on disk. */
const FOLD = 64 * 1024 * 1024;

export const stem = (name: string): string => name.replace(/\.(ply|splat)$/i, '');

let last: OpenSplat | null = null;

/** The second splat, as the pages know the open one. Splats come out of training upside down. */
export function asSplat(file: File): OpenSplat {
  if (last?.file !== file) last = { id: 'file', name: file.name, file, usual: [1, 0, 0, 0], turn: [1, 0, 0, 0], work: {} };
  return last;
}

/** Throws in plain words when a file is no splat, or too big. */
export async function checkSplat(file: File): Promise<void> {
  if (file.size > BIGGEST) throw new Error(`${file.name} is too big to open here. Splat Tools opens files up to 2 GB.`);
  try {
    if (!/\.splat$/i.test(file.name)) {
      const { properties } = await readPlyHeader(byteSourceFromBlob(file));
      if (!FIELDS.every((f) => properties.includes(f))) throw new Error('No splats in it');
    }
    const { count, positions } = await loadFlat(asSplat(file));
    let wild = 0;
    for (const v of positions) if (!(Math.abs(v) < 1e6)) wild++;
    if (!count || wild > count * 0.01) throw new Error('No splats in it');
  } catch (error) {
    console.warn(error);
    throw new Error(`${file.name} isn’t a splat.`);
  }
}

/** A splat as a file that can be merged row by row, without a sky: that would end up between the two. */
async function rows(splat: OpenSplat): Promise<File> {
  const file = splat.work.sky?.applied?.source ?? (await withoutSky(await plyOf(splat)));
  try {
    requireFloat32BinaryPly(await readPlyHeader(byteSourceFromBlob(file)), file.size);
    return file;
  } catch {
    return new File([writePly(await loadFlat(splat)) as BlobPart], file.name);
  }
}

/** Writes both splats into one file, in the coordinates of the first. `first` is what went into it. */
export async function writeMerged(open: OpenSplat, second: File, transform: Sim3Transform, onProgress: (share: number) => void) {
  const [first, other] = [await rows(open), await rows(asSplat(second))];
  let parts: Blob[] = [];
  let loose: BlobPart[] = [];
  let size = 0;
  const fold = () => {
    parts = [...parts, new Blob(loose)];
    [loose, size] = [[], 0];
  };
  for await (const chunk of streamMergedPlyChunks(byteSourceFromBlob(first), byteSourceFromBlob(other), transform, { onProgress })) {
    loose.push(chunk as BlobPart);
    if ((size += chunk.byteLength) > FOLD) fold();
  }
  fold();
  return { first, merged: new File(parts, `${stem(first.name).replace(/-merged$/, '')}-merged.ply`) };
}
