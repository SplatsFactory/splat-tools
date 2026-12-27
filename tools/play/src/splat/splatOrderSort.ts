/**
 * Back-to-front splat ordering: a 16-bit counting sort over view-space depth.
 * Pure TypeScript with no DOM or GPU types, shared by the sort worker and the main-thread fallback.
 */

export interface SplatOrderScratch {
  readonly depths: Float32Array;
  readonly buckets: Uint16Array;
  readonly histogram: Uint32Array;
}

export function createSplatOrderScratch(count: number): SplatOrderScratch {
  return {
    depths: new Float32Array(count),
    buckets: new Uint16Array(count),
    histogram: new Uint32Array(65536)
  };
}

/**
 * Writes splat indices into `order`, farthest first, by distance along `forward` from `camPos`.
 * Splats in the same depth bucket keep their original relative order.
 *
 * When `scanLimit < tailStart`, only indices `[0 .. scanLimit)` and `[tailStart .. count)` are sorted,
 * writing `scanLimit + (count - tailStart)` entries to the front of `order`.
 *
 * @param positions xyz per splat.
 * @param forward Camera forward unit vector in world space (pointing into the scene).
 */
export function sortSplatOrder(
  positions: Float32Array,
  count: number,
  forward: readonly [number, number, number],
  camPos: readonly [number, number, number],
  scratch: SplatOrderScratch,
  order: Uint32Array,
  scanLimit = count,
  tailStart = count
): number {
  const head = Math.max(0, Math.min(scanLimit, tailStart, count));
  const tail = Math.max(head, Math.min(tailStart, count));
  const active = head + (count - tail);
  if (active === 0) return 0;
  const [fx, fy, fz] = forward;
  const [px, py, pz] = camPos;
  const { depths, buckets, histogram } = scratch;

  let minD = Infinity;
  let maxD = -Infinity;
  const measureRange = (from: number, to: number) => {
    for (let i = from; i < to; i++) {
      const i3 = i * 3;
      const d =
        (positions[i3] - px) * fx + (positions[i3 + 1] - py) * fy + (positions[i3 + 2] - pz) * fz;
      depths[i] = d;
      if (d < minD) minD = d;
      if (d > maxD) maxD = d;
    }
  };
  if (head === tail) {
    measureRange(0, count);
  } else {
    measureRange(0, head);
    measureRange(tail, count);
  }

  // Largest depth lands in bucket 0, so ascending buckets are back-to-front.
  histogram.fill(0);
  const span = maxD - minD;
  const invSpan = span > 1e-6 ? 65535 / span : 0;
  const bucketRange = (from: number, to: number) => {
    for (let i = from; i < to; i++) {
      const b = Math.min(65535, Math.max(0, ((maxD - depths[i]) * invSpan) | 0));
      buckets[i] = b;
      histogram[b]++;
    }
  };
  if (head === tail) {
    bucketRange(0, count);
  } else {
    bucketRange(0, head);
    bucketRange(tail, count);
  }

  let sum = 0;
  for (let b = 0; b < 65536; b++) {
    const c = histogram[b];
    histogram[b] = sum;
    sum += c;
  }

  if (head === tail) {
    for (let i = 0; i < count; i++) order[histogram[buckets[i]]++] = i;
  } else {
    for (let i = 0; i < head; i++) order[histogram[buckets[i]]++] = i;
    for (let i = tail; i < count; i++) order[histogram[buckets[i]]++] = i;
  }
  return active;
}
