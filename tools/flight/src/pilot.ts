import type { Vec3 } from '@splat-tools/contracts';
import type { Stance } from './viewPath';

/** What the person asks for: -1 to 1 along right, up and forward, and degrees a second to the right and up. */
export interface Stick {
  readonly move: Vec3;
  readonly turn: readonly [number, number];
  readonly fast: boolean;
}

/** A camera on the move. */
export interface Flying extends Stance {
  readonly speed: Vec3;
  /** Radians a second, right and up. */
  readonly spin: readonly [number, number];
  /** Radians still to turn, from dragging. */
  readonly owed: readonly [number, number];
}

export const FASTER = 3;
/** How quickly the camera gets up to speed, starts turning, and follows a drag, per second. */
const PICKUP = 4;
const SPINUP = 8;
const FOLLOW = 14;
const STEEPEST = (85 * Math.PI) / 180;
const RADIANS = Math.PI / 180;

export const atRest = (stance: Stance): Flying => ({ ...stance, speed: [0, 0, 0], spin: [0, 0], owed: [0, 0] });
/** Straight up and straight down, left and right mean nothing. */
const level = (pitch: number, steepest = STEEPEST) => Math.max(-steepest, Math.min(steepest, pitch));

/** One moment later. Forward is where the camera looks, right is level, and up is up. */
export function flyOn(now: Flying, { move, turn, fast }: Stick, dt: number, usual: number): Flying {
  const spin = now.spin.map((v, k) => turn[k] * RADIANS + (v - turn[k] * RADIANS) * Math.exp(-SPINUP * dt)) as [number, number];
  const share = 1 - Math.exp(-FOLLOW * dt);
  const yaw = now.yaw + spin[0] * dt + now.owed[0] * share;
  const pitch = level(now.pitch + spin[1] * dt + now.owed[1] * share, Math.max(STEEPEST, Math.abs(now.pitch)));

  const [sin, cos, ahead] = [Math.sin(yaw), Math.cos(yaw), Math.cos(pitch)];
  const [right, up, forward] = move.map((v) => v / Math.max(1, Math.hypot(...move)));
  const top = usual * (fast ? FASTER : 1);
  const wanted = [right * cos + forward * sin * ahead, up + forward * Math.sin(pitch), right * sin - forward * cos * ahead].map((v) => v * top);
  // The same way at any frame rate.
  const keep = Math.exp(-PICKUP * dt);
  const speed = now.speed.map((v, k) => wanted[k] + (v - wanted[k]) * keep) as Vec3;
  const eye = now.eye.map((v, k) => v + wanted[k] * dt + ((now.speed[k] - wanted[k]) * (1 - keep)) / PICKUP) as Vec3;
  return { eye, yaw, pitch, reach: now.reach, speed, spin, owed: now.owed.map((v) => v * (1 - share)) as [number, number] };
}

/** Whether it moves enough to see. */
export const isMoving = ({ speed, spin, owed }: Flying, usual: number): boolean =>
  Math.hypot(...speed) > usual * 0.03 || Math.hypot(...spin) > 0.02 || Math.hypot(...owed) > 0.003;

const MOVES: Readonly<Record<string, readonly [axis: 0 | 1 | 2, way: number]>> = {
  KeyD: [0, 1],
  KeyA: [0, -1],
  KeyE: [1, 1],
  KeyQ: [1, -1],
  KeyW: [2, 1],
  KeyS: [2, -1]
};
const TURNS: Readonly<Record<string, readonly [axis: 0 | 1, way: number]>> = {
  ArrowRight: [0, 1],
  ArrowLeft: [0, -1],
  ArrowUp: [1, 1],
  ArrowDown: [1, -1]
};
/** Degrees a second for the arrow keys, and degrees for every pixel of a drag or of two fingers on a trackpad. */
const TURN_RATE = 60;
const DRAG = 0.2;
const SWIPE = 0.12;

/** Reads the keys, and dragging on the view. */
export class Pilot {
  /** Whether keys do anything here. */
  moves = false;
  /** Whether dragging turns the camera, and Escape ends the flight. */
  flies = false;

  private readonly keys = new Set<string>();
  private dragged: [number, number] = [0, 0];
  private drag: { readonly id: number; x: number; y: number } | null = null;
  private held: Stick | null = null;
  private readonly off = new AbortController();

  /** `wake` is called when there is something to do. */
  constructor(
    private readonly canvas: HTMLElement,
    private readonly wake: () => void,
    private readonly land: () => void
  ) {
    const { signal } = this.off;
    addEventListener('keydown', this.down, { signal });
    addEventListener('keyup', (e) => this.keys.delete(e.code), { signal });
    addEventListener('blur', () => this.release(), { signal });
    canvas.addEventListener('pointerdown', this.grab, { signal });
    canvas.addEventListener('pointermove', this.pull, { signal });
    for (const type of ['pointerup', 'pointercancel'] as const) canvas.addEventListener(type, (e) => e.pointerId === this.drag?.id && (this.drag = null), { signal });
    canvas.addEventListener('wheel', this.swipe, { signal, passive: false });
  }

  /** Whether the controls are held. */
  get busy(): boolean {
    return this.held !== null || this.keys.size > 0;
  }

  /** Holds the controls for a script. Null lets go. */
  hold(stick: Stick | null): void {
    this.held = stick;
    this.wake();
  }

  release(): void {
    this.keys.clear();
    this.drag = this.held = null;
    this.dragged = [0, 0];
  }

  stick(): Stick {
    if (this.held) return this.held;
    const move: Vec3 = [0, 0, 0];
    const turn: [number, number] = [0, 0];
    for (const key of this.keys) {
      if (key in MOVES) move[MOVES[key][0]] += MOVES[key][1];
      else if (key in TURNS) turn[TURNS[key][0]] += TURNS[key][1] * TURN_RATE;
    }
    return { move, turn, fast: this.keys.has('ShiftLeft') || this.keys.has('ShiftRight') };
  }

  /** Radians dragged since the last time. */
  take(): [number, number] {
    const { dragged } = this;
    this.dragged = [0, 0];
    return dragged;
  }

  dispose(): void {
    this.off.abort();
  }

  private readonly down = (e: KeyboardEvent) => {
    // The Mac doesn't tell when a key comes up while Command is down.
    if (e.metaKey || e.ctrlKey || e.altKey) return this.keys.clear();
    const { tagName, type } = e.target as HTMLInputElement;
    const turning = e.code in TURNS;
    // Arrow keys move a slider, and text belongs in its field.
    if (!this.moves || tagName === 'SELECT' || tagName === 'TEXTAREA' || (tagName === 'INPUT' && (type !== 'range' || turning))) return;
    if (e.code === 'Escape' && this.flies) return this.land();
    if (e.code.startsWith('Shift')) return void this.keys.add(e.code);
    if (!(e.code in MOVES) && !turning) return;
    e.preventDefault();
    this.keys.add(e.code);
    this.wake();
  };

  private readonly grab = (e: PointerEvent) => {
    if (!this.flies || this.drag || (e.pointerType === 'mouse' && e.button !== 0)) return;
    this.drag = { id: e.pointerId, x: e.clientX, y: e.clientY };
    this.canvas.setPointerCapture(e.pointerId);
  };

  private readonly pull = (e: PointerEvent) => {
    if (!this.flies || e.pointerId !== this.drag?.id) return;
    this.look(e.clientX - this.drag.x, e.clientY - this.drag.y, DRAG);
    this.drag.x = e.clientX;
    this.drag.y = e.clientY;
  };

  private readonly swipe = (e: WheelEvent) => {
    if (!this.flies) return;
    e.preventDefault();
    // With Control it is a pinch.
    if (!e.ctrlKey) this.look(-e.deltaX, -e.deltaY, SWIPE * (e.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1));
  };

  /** The way the hand goes is the way the camera turns. */
  private look(right: number, down: number, degrees: number): void {
    this.dragged[0] += right * degrees * RADIANS;
    this.dragged[1] -= down * degrees * RADIANS;
    this.wake();
  }
}
