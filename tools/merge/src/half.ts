import type { Vec3 } from '@splat-tools/contracts';
import { pickSurface } from '@splat-tools/io';
import { SplatView } from '../../play/src/splat/SplatView';
import type { GaussianSplatScene } from '../../play/src/splat/types';
import type { SplatShading } from '../../play/src/splat/WebGPUSplatMesh';
import type { Shown } from '../../play/src/splat/work';
import { Pins } from './pins';

/** Pixels a pointer may move and still click. A finger is less steady. */
const STILL = { mouse: 4, touch: 10 };
/** How near a number one has to click to choose it. */
const NEAR = { mouse: 13, touch: 22 };
/** Edges and thin things are easy to miss by a hair. What is in front this many pixels beside the pointer counts. */
const HAIR = 2;
/** Something is in front when it is this much nearer. */
const FRONT = 0.97;
/** Turning a wheel is one zoom until it rests this long, in milliseconds. */
const REST = 250;
/** Both splats together are a lot to draw. While the camera moves, this many pixels are enough. */
const MOVING_PIXELS = 1_750_000;

type Ray = ReturnType<SplatView['ray']>;
type Point = { readonly clientX: number; readonly clientY: number };

/** Someone clicked: on the number of a spot, on the splat, or beside it. */
export type Click = { readonly id: string } | { readonly at: Vec3 } | null;

/** One of the two views: a splat, the numbers on it, and what is clicked. */
export class Half {
  readonly view: SplatView;
  readonly pins: Pins;
  readonly started: Promise<void>;
  /** The splat that belongs here. */
  shown: Shown | null = null;
  /** What is drawn, which is what a click lands on. */
  cloud: GaussianSplatScene | null = null;

  constructor(
    stage: HTMLElement,
    readonly element: HTMLElement,
    canvas: HTMLCanvasElement,
    on: { click(what: Click): void; drawn(half: Half): void },
    shading?: SplatShading
  ) {
    element.prepend(canvas);
    this.view = new SplatView(stage, element, canvas, { shading, splatsOnly: true, movingPixels: MOVING_PIXELS });
    this.view.orbit.zoomToCursor = true;
    this.pins = new Pins(element.querySelector('.spot-marks')!, this.view);
    this.view.onDrawn = () => {
      this.pins.place();
      on.drawn(this);
    };
    this.started = this.view.start();
    this.listen(on.click);
  }

  /** Where a line of sight meets the splat. */
  private meet({ origin, direction }: Ray): Vec3 | null {
    return this.cloud && pickSurface(this.cloud, origin.toArray(), direction.toArray());
  }

  /** What someone aims at, seen along the first of these rays. The others go just beside it. */
  private aimed([ray, ...beside]: readonly Ray[]): Vec3 | null {
    const away = (spot: Vec3 | null) => (spot ? ray.origin.distanceTo(ray.origin.clone().fromArray(spot)) : Infinity);
    const at = this.meet(ray);
    const near = Math.min(...beside.map((r) => away(this.meet(r))));
    return near < away(at) * FRONT ? ray.at(near, ray.origin.clone()).toArray() : at;
  }

  /** Turns and zooms about what is under the pointer from now on, however far that is. So one can go right up to it. */
  private reachFor(at: Point): void {
    const { camera, orbit } = this.view;
    const ray = this.view.ray(at);
    const spot = this.meet(ray);
    if (!spot) return;
    const ahead = camera.getWorldDirection(ray.direction.clone());
    const depth = ray.origin.clone().fromArray(spot).sub(camera.position).dot(ahead);
    orbit.target.copy(camera.position).addScaledVector(ahead, Math.max(orbit.minDistance, depth));
  }

  /** Tells a click from a turn of the camera. */
  private listen(click: (what: Click) => void): void {
    const { element, view } = this;
    const fingers = new Map<number, PointerEvent>();
    /** Where the person aimed when the button went down. The camera may move a little before it goes up. */
    let aim: { readonly from: PointerEvent; readonly rays: readonly Ray[] } | null = null;
    const raysAt = ({ clientX, clientY }: Point) =>
      [[0, 0], [HAIR, 0], [-HAIR, 0], [0, HAIR], [0, -HAIR]].map(([x, y]) => view.ray({ clientX: clientX + x, clientY: clientY + y }).clone());
    const kind = (e: PointerEvent) => (e.pointerType === 'touch' ? 'touch' : 'mouse');
    element.addEventListener('pointerdown', (e) => {
      if (e.target !== view.canvas) return;
      fingers.set(e.pointerId, e);
      const [a, b] = fingers.values();
      aim = !b && e.button === 0 && !e.ctrlKey ? { from: e, rays: raysAt(e) } : null;
      if (b) this.reachFor({ clientX: (a.clientX + b.clientX) / 2, clientY: (a.clientY + b.clientY) / 2 });
    });
    element.addEventListener('pointermove', (e) => {
      if (aim && Math.hypot(e.clientX - aim.from.clientX, e.clientY - aim.from.clientY) > STILL[kind(e)]) aim = null;
    });
    for (const type of ['pointerup', 'pointercancel'] as const)
      element.addEventListener(type, (e) => {
        fingers.delete(e.pointerId);
        const clicked = type === 'pointerup' ? aim : null;
        aim = null;
        if (!clicked) return;
        const id = this.pins.under(e.clientX, e.clientY, NEAR[kind(e)]);
        const at = id ? null : this.aimed(clicked.rays);
        click(id ? { id } : at && { at });
      });
    let last = -Infinity;
    const wheel = (e: WheelEvent) => {
      if (e.timeStamp - last > REST) this.reachFor(e);
      last = e.timeStamp;
    };
    element.addEventListener('wheel', wheel, { capture: true, passive: true });
  }
}
