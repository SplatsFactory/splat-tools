import * as T from 'three';
import type { Vec3, WaterBodyV1 } from '@splat-tools/contracts';
import { insideOutline, pointAtShare, type Point2, type ScanExtent } from '@splat-tools/io';
import type { SplatView } from '../../play/src/splat/SplatView';

/** What a click or a drag marks. */
export const MARKS = ['Outline', 'Spill Edge', 'Source', 'Dry Patch', 'Steps', 'Slope'] as const;
export type Mark = (typeof MARKS)[number];
const OF_A_LAKE: readonly Mark[] = ['Outline', 'Spill Edge', 'Source', 'Dry Patch'];
const OF_A_POOL: readonly Mark[] = ['Outline', 'Steps', 'Slope'];
export const marksOf = (body: WaterBodyV1): readonly Mark[] => (body.pool ? OF_A_POOL : OF_A_LAKE);

const BLUE = '#22c1f1';
const PALE = '#8fdcf5';
const ORANGE = '#ff6a00';
const DRY = '#f1f5f9';
/** Pixels around a handle that still grab it. */
const GRAB = 13;
/** Pixels around the outline where a drag draws on the water instead of turning the camera. */
const NEAR = 34;
/** Pixels a pointer may slip during a click. */
const SLIP = 5;

export interface MarksView {
  readonly bodies: readonly WaterBodyV1[];
  readonly selected: WaterBodyV1 | null;
  readonly mark: Mark | null;
  /** The next click says where new water is. */
  readonly adding: boolean;
  readonly extent: ScanExtent;
}

/** What the marks ask for. Points on the water are `[x, z]`. */
export interface MarksAsk {
  addWater(ray: T.Ray): void;
  movePoint(index: number, to: Point2, done: boolean): void;
  draw(stroke: Point2[]): void;
  spill(from: Point2, to: Point2): void;
  dry(from: number, to: number): void;
  source(ray: T.Ray): void;
  steps(from: Point2, to: Point2): void;
  slope(from: Point2, to: Point2): void;
}

interface Spot {
  readonly x: number;
  readonly y: number;
}

type Drag =
  | { readonly kind: 'point'; readonly index: number }
  | { readonly kind: 'stroke'; readonly points: Point2[] }
  | { readonly kind: 'end'; readonly fixed: Point2 };

/** The part of a line between two shares of its length. */
function between(line: readonly Vec3[], from: number, to: number): Vec3[] {
  const steps = 40;
  return Array.from({ length: steps + 1 }, (_, k) => pointAtShare(line, from + ((to - from) * k) / steps));
}

/** Draws the marks of every body of water over the splat, and turns clicks and drags into changes. */
export class Marks {
  private view: MarksView | null = null;
  private readonly pen: CanvasRenderingContext2D;
  private readonly water = new T.Group();
  private down: { readonly x: number; readonly y: number; readonly id: number; drag: Drag | null; moved: boolean } | null = null;
  /** First of the two clicks that mark a spill, a dry stretch, steps or a slope. */
  private first: { readonly at: Point2; readonly share: number } | null = null;
  private hover: Spot | null = null;

  constructor(
    private readonly stage: SplatView,
    private readonly host: HTMLElement,
    private readonly sheet: HTMLCanvasElement,
    private readonly ask: MarksAsk
  ) {
    this.pen = sheet.getContext('2d')!;
    this.water.name = 'MarkedWater';
    stage.scene.add(this.water);
    // On the way down to the canvas, so a drag on the water never reaches the camera controls.
    host.addEventListener('pointerdown', this.onDown, true);
    host.addEventListener('pointermove', this.onMove, true);
    host.addEventListener('pointerup', this.onUp, true);
    host.addEventListener('pointercancel', this.onUp, true);
    addEventListener('keydown', this.onKey);
  }

  /** Whether the first of two clicks is made. */
  get halfway(): boolean {
    return this.first !== null;
  }

  sync(view: MarksView | null): void {
    const { view: old } = this;
    if (view?.mark !== old?.mark || view?.selected?.id !== old?.selected?.id || !view) this.first = null;
    if (view?.bodies !== old?.bodies || view?.extent !== old?.extent) this.fillWater(view);
    this.view = view;
    this.stage.canvas.style.cursor = '';
    if (!view) this.pen.clearRect(0, 0, this.sheet.width, this.sheet.height);
    this.stage.wake();
  }

  /** Flat water where the scanned water will be taken out. */
  private fillWater(view: MarksView | null): void {
    for (const mesh of [...this.water.children] as T.Mesh[]) {
      mesh.geometry.dispose();
      (mesh.material as T.Material).dispose();
      this.water.remove(mesh);
    }
    for (const body of view?.bodies ?? []) {
      if (body.scanned !== 'remove') continue;
      const flat = new T.ShapeGeometry(new T.Shape(body.outline.map(([x, z]) => new T.Vector2(x, -z)))).rotateX(-Math.PI / 2);
      const color = new T.Color(0.02, 0.11, 0.12).lerp(new T.Color(0.07, 0.36, 0.42), body.clarity);
      const mesh = new T.Mesh(flat, new T.MeshBasicMaterial({ color, side: T.DoubleSide }));
      // A little over the scanned surface, whose splats would show through otherwise.
      mesh.position.y = body.level + view!.extent.long * 0.0015;
      this.water.add(mesh);
    }
  }

  // Screen and water

  private seen([x, y, z]: Vec3): T.Vector3 {
    return new T.Vector3(x, y, z).applyMatrix4(this.stage.camera.matrixWorldInverse);
  }

  private flatten(p: T.Vector3): Spot {
    const q = p.clone().applyMatrix4(this.stage.camera.projectionMatrix);
    const { clientWidth: w, clientHeight: h } = this.stage.canvas;
    return { x: ((q.x + 1) / 2) * w, y: ((1 - q.y) / 2) * h };
  }

  /** Where a point shows, or null behind the camera. */
  private spot(p: Vec3): Spot | null {
    const at = this.seen(p);
    return at.z < -this.stage.camera.near ? this.flatten(at) : null;
  }

  private onWater(ev: { clientX: number; clientY: number }, body: WaterBodyV1): Point2 | null {
    const hit = this.stage.ray(ev).intersectPlane(new T.Plane(new T.Vector3(0, 1, 0), -body.level), new T.Vector3());
    if (!hit || !this.view) return null;
    // Near the horizon a pixel spans half the lake. Stay on the splat.
    const { min, max, long } = this.view.extent;
    const hold = (v: number, axis: 0 | 2) => Math.min(max[axis] + long * 0.1, Math.max(min[axis] - long * 0.1, v));
    return [hold(hit.x, 0), hold(hit.z, 2)];
  }

  /** The place on a line that shows nearest to the pointer: its distance in pixels, point and share of the length. */
  private nearestOn(line: readonly Vec3[], to: Spot): { away: number; at: Point2; share: number } {
    let best = { away: Infinity, at: [line[0][0], line[0][2]] as Point2, share: 0 };
    const lengths = line.slice(1).map((p, k) => Math.hypot(p[0] - line[k][0], p[2] - line[k][2]));
    const total = Math.max(1e-9, lengths.reduce((a, b) => a + b, 0));
    let along = 0;
    lengths.forEach((length, k) => {
      const pieces = Math.max(1, Math.min(24, Math.ceil((length / total) * 160)));
      for (let n = 0; n <= pieces; n++) {
        const t = n / pieces;
        const p = line[k].map((v, c) => v + (line[k + 1][c] - v) * t) as Vec3;
        const s = this.spot(p);
        const away = s ? Math.hypot(s.x - to.x, s.y - to.y) : Infinity;
        if (away < best.away) best = { away, at: [p[0], p[2]], share: (along + length * t) / total };
      }
      along += length;
    });
    return best;
  }

  private readonly rim = (body: WaterBodyV1): Vec3[] => [...body.outline, body.outline[0]].map(([x, z]): Vec3 => [x, body.level, z]);

  /** Outline points that can be dragged. Those along the spill follow the wall and stay put. */
  private loosePoints(body: WaterBodyV1): number[] {
    const onSpill = new Set((body.spill?.line ?? []).slice(1, -1).map(([x, , z]) => `${x},${z}`));
    return body.outline.map((_, k) => k).filter((k) => !onSpill.has(body.outline[k].join()));
  }

  private at(ev: PointerEvent): Spot {
    const box = this.stage.canvas.getBoundingClientRect();
    return { x: ev.clientX - box.left, y: ev.clientY - box.top };
  }

  private grabAt(to: Spot): Drag | null {
    const { view } = this;
    const body = view?.selected;
    if (!body || view.adding) return null;
    const near = (p: Vec3) => {
      const s = this.spot(p);
      return s ? Math.hypot(s.x - to.x, s.y - to.y) : Infinity;
    };
    if (view.mark === 'Outline') {
      const [index, away] = this.loosePoints(body)
        .map((k) => [k, near([body.outline[k][0], body.level, body.outline[k][1]])] as const)
        .reduce((a, b) => (b[1] < a[1] ? b : a), [-1, Infinity]);
      return away <= GRAB ? { kind: 'point', index } : null;
    }
    if (view.mark === 'Spill Edge' && body.spill && !this.first) {
      const { line } = body.spill;
      const ends = [line[0], line[line.length - 1]];
      const k = near(ends[0]) < near(ends[1]) ? 0 : 1;
      const other = ends[1 - k];
      return near(ends[k]) <= GRAB ? { kind: 'end', fixed: [other[0], other[2]] } : null;
    }
    return null;
  }

  /** Whether a drag from here draws on the water. Elsewhere it turns the camera. */
  private drawsFrom(ev: PointerEvent, to: Spot): Point2 | null {
    const body = this.view?.selected;
    if (!body || this.view!.mark !== 'Outline' || this.view!.adding) return null;
    const p = this.onWater(ev, body);
    return p && (insideOutline(body.outline, ...p) || this.nearestOn(this.rim(body), to).away <= NEAR) ? p : null;
  }

  // Pointer

  private readonly onDown = (ev: PointerEvent) => {
    if (!this.view || ev.button !== 0 || !ev.isPrimary) return;
    const to = this.at(ev);
    let drag = this.grabAt(to);
    if (!drag) {
      const p = this.drawsFrom(ev, to);
      if (p) drag = { kind: 'stroke', points: [p] };
    }
    this.down = { ...to, id: ev.pointerId, drag, moved: false };
    if (!drag) return;
    ev.stopPropagation();
    this.stage.canvas.setPointerCapture(ev.pointerId);
  };

  private readonly onMove = (ev: PointerEvent) => {
    const { view, down } = this;
    if (!view) return;
    const to = this.at(ev);
    this.hover = to;
    if (!down) {
      const grab = this.grabAt(to);
      const { canvas } = this.stage;
      canvas.style.cursor = grab ? 'grab' : view.adding || (view.mark && view.mark !== 'Outline') || this.drawsFrom(ev, to) ? 'crosshair' : '';
      if (this.first) this.stage.wake();
      return;
    }
    if (down.id !== ev.pointerId) return;
    if (Math.hypot(to.x - down.x, to.y - down.y) > SLIP) down.moved = true;
    const body = view.selected;
    if (!down.drag || !body) return;
    ev.stopPropagation();
    if (!down.moved) return;
    const p = this.onWater(ev, body);
    if (down.drag.kind === 'point' && p) this.ask.movePoint(down.drag.index, p, false);
    if (down.drag.kind === 'stroke' && p) down.drag.points.push(p);
    this.stage.wake();
  };

  private readonly onUp = (ev: PointerEvent) => {
    const { view, down } = this;
    if (!view || down?.id !== ev.pointerId) return;
    this.down = null;
    const { drag, moved } = down;
    const body = view.selected;
    const to = this.at(ev);
    if (drag && body) {
      ev.stopPropagation();
      const stopped = ev.type === 'pointercancel';
      if (!moved) return;
      if (drag.kind === 'point') {
        const p = stopped ? body.outline[drag.index] : this.onWater(ev, body);
        this.ask.movePoint(drag.index, p ?? body.outline[drag.index], true);
      } else if (!stopped) {
        if (drag.kind === 'stroke') this.ask.draw(drag.points);
        else this.ask.spill(drag.fixed, this.nearestOn(this.rim(body), to).at);
      }
      this.stage.wake();
      return;
    }
    // A drag turned the camera. Only a click marks something.
    if (moved || ev.type === 'pointercancel') return;
    if (view.adding) this.ask.addWater(this.stage.ray(ev).clone());
    else if (!body) return;
    else if (view.mark === 'Source') this.ask.source(this.stage.ray(ev).clone());
    else if (view.mark === 'Spill Edge') {
      const { at } = this.nearestOn(this.rim(body), to);
      const { first } = this;
      this.first = first ? null : { at, share: 0 };
      if (first) this.ask.spill(first.at, at);
    } else if (view.mark === 'Steps') {
      const { at } = this.nearestOn(this.rim(body), to);
      const { first } = this;
      this.first = first ? null : { at, share: 0 };
      if (first) this.ask.steps(first.at, at);
    } else if (view.mark === 'Slope') {
      const at = this.onWater(ev, body);
      const { first } = this;
      if (!at) return;
      this.first = first ? null : { at, share: 0 };
      if (first) this.ask.slope(first.at, at);
    } else if (view.mark === 'Dry Patch' && body.spill) {
      const { at, share } = this.nearestOn(body.spill.line, to);
      const { first } = this;
      this.first = first ? null : { at, share };
      if (first) this.ask.dry(Math.min(first.share, share), Math.max(first.share, share));
    }
    this.stage.wake();
  };

  private readonly onKey = (ev: KeyboardEvent) => {
    if (ev.key !== 'Escape' || !this.first) return;
    this.first = null;
    this.stage.wake();
  };

  // Drawing

  private line(points: readonly Vec3[], color: string, width: number, dash: number[] = []): void {
    const { pen, stage } = this;
    const near = -stage.camera.near;
    pen.beginPath();
    let last = points.length ? this.seen(points[0]) : null;
    let open = false;
    for (const p of points.slice(1)) {
      const next = this.seen(p);
      const [a, b] = [last!, next];
      last = next;
      if (a.z >= near && b.z >= near) {
        open = false;
        continue;
      }
      // Cut the piece that runs behind the camera.
      const cut = (from: T.Vector3, to: T.Vector3) => (from.z < near ? from : from.clone().lerp(to, (near * 1.001 - from.z) / (to.z - from.z)));
      const [s, e] = [this.flatten(cut(a, b)), this.flatten(cut(b, a))];
      if (!open || a.z >= near) pen.moveTo(s.x, s.y);
      pen.lineTo(e.x, e.y);
      open = b.z < near;
    }
    pen.setLineDash(dash);
    pen.strokeStyle = color;
    pen.lineWidth = width;
    pen.stroke();
    pen.setLineDash([]);
  }

  private dot(p: Vec3, color: string, size: number): void {
    const s = this.spot(p);
    if (!s) return;
    this.pen.beginPath();
    this.pen.arc(s.x, s.y, size, 0, Math.PI * 2);
    this.pen.fillStyle = color;
    this.pen.fill();
    this.pen.lineWidth = 1.5;
    this.pen.strokeStyle = '#04131c';
    this.pen.stroke();
  }

  /** Draws the marks. Runs after every frame, because they move with the camera. */
  paint(): void {
    const { pen, sheet, view, stage } = this;
    const { clientWidth: w, clientHeight: h } = stage.canvas;
    const ratio = Math.min(devicePixelRatio || 1, 2);
    if (sheet.width !== Math.round(w * ratio) || sheet.height !== Math.round(h * ratio)) {
      sheet.width = Math.round(w * ratio);
      sheet.height = Math.round(h * ratio);
    }
    pen.setTransform(ratio, 0, 0, ratio, 0, 0);
    pen.clearRect(0, 0, w, h);
    if (!view) return;
    pen.lineJoin = pen.lineCap = 'round';
    for (const body of view.bodies) this.paintBody(body, body === view.selected);
    this.paintDraft(view);
  }

  private paintBody(body: WaterBodyV1, on: boolean): void {
    const { mark } = this.view!;
    this.line(this.rim(body), on ? BLUE : PALE, on ? 3 : 1.5);
    if (body.spill) {
      const { line, dry } = body.spill;
      this.line(line, ORANGE, on ? 5 : 3);
      if (dry) this.line(between(line, ...dry), DRY, on ? 5 : 3, [1, 9]);
      if (on) for (const end of [line[0], line[line.length - 1]]) this.dot(end, ORANGE, mark === 'Spill Edge' ? 8 : 6);
    }
    if (body.source) {
      const [x, , z] = body.source;
      this.line([body.source, [x, body.level, z]], BLUE, 2, [4, 6]);
      this.dot(body.source, BLUE, 7);
    }
    const { slope, steps = [] } = body.pool ?? {};
    const flat = ([x, z]: Point2): Vec3 => [x, body.level, z];
    for (const { line } of steps) {
      const [a, b] = line.map(flat);
      this.line([a, b], ORANGE, on ? 3 : 2);
      if (on) for (const end of [a, b]) this.dot(end, ORANGE, mark === 'Steps' ? 7 : 5);
    }
    if (slope && on) {
      const [a, b] = slope.map(([x, , z]) => flat([x, z]));
      this.line([a, b], DRY, 2, [4, 6]);
      this.dot(a, DRY, 4);
      this.dot(b, DRY, 7);
    }
    if (!on || mark !== 'Outline') return;
    for (const k of this.loosePoints(body)) this.dot([body.outline[k][0], body.level, body.outline[k][1]], BLUE, 5);
  }

  private paintDraft({ selected: body, mark }: MarksView): void {
    if (!body) return;
    const flat = ([x, z]: Point2): Vec3 => [x, body.level, z];
    const drag = this.down?.drag;
    if (drag?.kind === 'stroke') this.line(drag.points.map(flat), '#ffffff', 3);
    if (drag?.kind === 'end' && this.hover) {
      this.dot(flat(this.nearestOn(this.rim(body), this.hover).at), ORANGE, 9);
    }
    const { first, hover } = this;
    if (!first) return;
    if (mark === 'Slope') {
      this.dot(flat(first.at), DRY, 4);
      return;
    }
    const line = mark === 'Dry Patch' && body.spill ? body.spill.line : this.rim(body);
    const color = mark === 'Dry Patch' ? DRY : ORANGE;
    this.dot(flat(first.at), color, 7);
    if (hover) this.dot(flat(this.nearestOn(line, hover).at), color, 7);
  }

  dispose(): void {
    this.sync(null);
    this.host.removeEventListener('pointerdown', this.onDown, true);
    this.host.removeEventListener('pointermove', this.onMove, true);
    this.host.removeEventListener('pointerup', this.onUp, true);
    this.host.removeEventListener('pointercancel', this.onUp, true);
    removeEventListener('keydown', this.onKey);
  }
}
