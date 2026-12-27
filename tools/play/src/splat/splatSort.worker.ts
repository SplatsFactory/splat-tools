import { createSplatOrderScratch, sortSplatOrder, type SplatOrderScratch } from './splatOrderSort';

/** Messages the page sends to the sort worker. */
export type SplatSortRequest =
  | { type: 'init'; positions: ArrayBuffer; count: number }
  | {
      type: 'sort';
      id: number;
      forward: [number, number, number];
      camPos: [number, number, number];
      scanLimit: number;
      tailStart: number;
      /** Reused `Uint32Array` storage for the result, handed back and forth by transfer. */
      buffer: ArrayBuffer;
    };

export interface SplatSortResult {
  type: 'sorted';
  id: number;
  active: number;
  buffer: ArrayBuffer;
  /** Time the sort took in the worker, in ms. */
  ms: number;
}

const scope = self as unknown as {
  onmessage: ((ev: MessageEvent<SplatSortRequest>) => void) | null;
  postMessage(message: SplatSortResult, transfer: Transferable[]): void;
};

let positions: Float32Array | null = null;
let count = 0;
let scratch: SplatOrderScratch | null = null;

scope.onmessage = (ev) => {
  const msg = ev.data;
  if (msg.type === 'init') {
    positions = new Float32Array(msg.positions);
    count = msg.count;
    scratch = createSplatOrderScratch(count);
    return;
  }
  const start = performance.now();
  let active = count;
  if (positions && scratch) {
    active = sortSplatOrder(
      positions,
      count,
      msg.forward,
      msg.camPos,
      scratch,
      new Uint32Array(msg.buffer),
      msg.scanLimit,
      msg.tailStart
    );
  }
  scope.postMessage(
    { type: 'sorted', id: msg.id, active, buffer: msg.buffer, ms: performance.now() - start },
    [msg.buffer]
  );
};
