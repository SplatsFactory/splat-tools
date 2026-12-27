import type { FlightClearanceReport, Vec2, Vec3 } from '@splat-tools/contracts';
import type { GaussianSplatScene } from '../../play/src/splat/types';

/** A spot on the map, and one it points at. */
export interface MapMark {
  readonly spot: Vec2;
  readonly toward: Vec2;
}

export interface FlightMapState {
  /** What the pointer does: draw a new line, move the points of one, or select a view. */
  mode: 'draw' | 'edit' | 'views' | 'still';
  /** The points of a drawn line. */
  points: Vec2[];
  /** What the camera keeps looking at, if it does. */
  lookTarget: Vec3 | null;
  /** The path from above, from 0 to 1. Null when there is none. */
  line: ((s: number) => Vec2) | null;
  loop: boolean;
  /** How many pieces to draw it in. The same as were tested for `clearance`. */
  steps: number;
  camera: MapMark;
  /** Placed views, in order. */
  views: readonly MapMark[];
  selected: number | null;
  /** What was flown so far. */
  trail: readonly Vec2[];
  clearance: FlightClearanceReport | null;
  simplifyStroke: (raw: readonly Vec2[], tolerance?: number, maxPoints?: number) => Vec2[];
}

export interface FlightMapCallbacks {
  onPointsChange: (points: Vec2[]) => void;
  onTargetChange: (target: Vec3) => void;
  /** A view was pressed, or null for a spot without one. */
  onSelect: (view: number | null) => void;
}

/** Size of a view's number, in canvas pixels. */
const VIEW_SIZE = 17;

/**
 * Interactive top-down XZ Draw-a-Flight map showing the actual Gaussian splat footprint
 * (e.g. Cirrus SR-22 wings/fuselage), live green/red camera-clearance ribbon, freehand stroke
 * drawing, draggable waypoints, draggable Look-At reticle, and numbered views to select.
 */
export class FlightMapCanvas {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly cb: FlightMapCallbacks;

  /** Middle of the map, and how far it reaches from there. */
  private center: Vec2 = [0, 0];
  private worldExtent = 7.5;
  private footprintCanvas: HTMLCanvasElement | null = null;
  private state: FlightMapState | null = null;

  private dragKind: 'none' | 'stroke' | 'waypoint' | 'target' = 'none';
  private dragIndex = -1;
  private hoverIndex = -1;
  private rawStroke: Vec2[] = [];

  constructor(canvas: HTMLCanvasElement, cb: FlightMapCallbacks) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d')!;
    this.cb = cb;

    this.canvas.addEventListener('pointerdown', this.onPointerDown);
    this.canvas.addEventListener('pointermove', this.onPointerMove);
    this.canvas.addEventListener('pointerup', this.onPointerUp);
    this.canvas.addEventListener('pointercancel', this.onPointerUp);
    this.canvas.addEventListener('contextmenu', this.onContextMenu);
  }

  /** How far the map reaches from its middle, or 0 before the splat is on it. */
  public get extent(): number {
    return this.footprintCanvas ? this.worldExtent : 0;
  }

  /** Draws the splat from above, once. `low` is how high the ground reaches, which is drawn fainter. */
  public setSplatFootprint(scene: GaussianSplatScene, center: Vec2, extent: number, low: number): void {
    this.center = center;
    this.worldExtent = extent;
    const { width: size } = this.canvas;
    const off = document.createElement('canvas');
    off.width = size;
    off.height = size;
    const octx = off.getContext('2d')!;
    const { count, positions, colors, opacities } = scene;

    const invSpan = size / (this.worldExtent * 2);
    const step = Math.max(1, Math.floor(count / 45_000));
    for (let i = 0; i < count; i += step) {
      const op = opacities[i];
      if (op < 0.16) continue;
      const x = positions[i * 3];
      const y = positions[i * 3 + 1];
      const z = positions[i * 3 + 2];
      const px = (x - center[0] + extent) * invSpan;
      const py = (z - center[1] + extent) * invSpan;
      if (px < 0 || px >= size || py < 0 || py >= size) continue;

      const r = Math.min(255, Math.round(colors[i * 3] * 255));
      const g = Math.min(255, Math.round(colors[i * 3 + 1] * 255));
      const b = Math.min(255, Math.round(colors[i * 3 + 2] * 255));
      const elevated = y > low;
      octx.fillStyle = `rgba(${r},${g},${b},${elevated ? 0.55 : 0.16})`;
      const dot = (elevated ? 2.2 : 1.4) * (size / 420);
      octx.fillRect(px - dot * 0.5, py - dot * 0.5, dot, dot);
    }

    this.footprintCanvas = off;
    this.render();
  }

  public updateState(state: FlightMapState): void {
    this.state = state;
    this.render();
  }

  private worldToCanvas(x: number, z: number): [number, number] {
    const w = this.canvas.width;
    const h = this.canvas.height;
    const scale = Math.min(w, h) / (this.worldExtent * 2);
    return [w * 0.5 + (x - this.center[0]) * scale, h * 0.5 + (z - this.center[1]) * scale];
  }

  private canvasToWorld(clientX: number, clientY: number): Vec2 {
    const rect = this.canvas.getBoundingClientRect();
    const cx = ((clientX - rect.left) / rect.width) * this.canvas.width;
    const cy = ((clientY - rect.top) / rect.height) * this.canvas.height;
    const scale = Math.min(this.canvas.width, this.canvas.height) / (this.worldExtent * 2);
    return [
      Number((this.center[0] + (cx - this.canvas.width * 0.5) / scale).toPrecision(5)),
      Number((this.center[1] + (cy - this.canvas.height * 0.5) / scale).toPrecision(5))
    ];
  }

  private hitTestHandle(clientX: number, clientY: number): { kind: 'target' | 'waypoint' | 'none'; index: number } {
    if (!this.state) return { kind: 'none', index: -1 };
    const rect = this.canvas.getBoundingClientRect();
    const px = ((clientX - rect.left) / rect.width) * this.canvas.width;
    const py = ((clientY - rect.top) / rect.height) * this.canvas.height;
    const hitRadius = 15 * (this.canvas.width / Math.max(1, rect.width));

    if (this.state.lookTarget) {
      const [tx, ty] = this.worldToCanvas(this.state.lookTarget[0], this.state.lookTarget[2]);
      if (Math.hypot(px - tx, py - ty) <= hitRadius) {
        return { kind: 'target', index: 0 };
      }
    }

    for (let i = 0; i < this.state.points.length; i++) {
      const [wx, wy] = this.worldToCanvas(this.state.points[i][0], this.state.points[i][1]);
      if (Math.hypot(px - wx, py - wy) <= hitRadius) {
        return { kind: 'waypoint', index: i };
      }
    }
    return { kind: 'none', index: -1 };
  }

  /** The nearest view under a pointer. Of views one above the other, each press gets the next. */
  private viewAt(ev: PointerEvent): number | null {
    const { views, selected } = this.state!;
    const rect = this.canvas.getBoundingClientRect();
    const scale = this.canvas.width / Math.max(1, rect.width);
    const near = views
      .map(({ spot }, i) => {
        const [x, y] = this.worldToCanvas(...spot);
        return { i, away: Math.hypot((ev.clientX - rect.left) * scale - x, (ev.clientY - rect.top) * scale - y) / scale };
      })
      .filter(({ away }) => away < 20);
    const least = Math.min(...near.map(({ away }) => away));
    const stack = near.filter(({ away }) => away < least + 5).map(({ i }) => i);
    const last = selected === null ? -1 : stack.indexOf(selected);
    return stack[(last + 1) % stack.length] ?? null;
  }

  private onPointerDown = (ev: PointerEvent): void => {
    if (!this.state || ev.button !== 0 || this.state.mode === 'still') return;
    if (this.state.mode === 'views') return this.cb.onSelect(this.viewAt(ev));
    const hit = this.hitTestHandle(ev.clientX, ev.clientY);
    if (hit.kind === 'target') {
      this.dragKind = 'target';
      this.canvas.setPointerCapture(ev.pointerId);
      return;
    }
    if (hit.kind === 'waypoint' && this.state.mode === 'edit') {
      this.dragKind = 'waypoint';
      this.dragIndex = hit.index;
      this.canvas.setPointerCapture(ev.pointerId);
      return;
    }

    if (this.state.mode === 'draw') {
      this.dragKind = 'stroke';
      this.rawStroke = [this.canvasToWorld(ev.clientX, ev.clientY)];
      this.canvas.setPointerCapture(ev.pointerId);
      this.render();
      return;
    }

    // In Edit mode, clicking near a segment inserts a new waypoint!
    const worldPt = this.canvasToWorld(ev.clientX, ev.clientY);
    const pts = this.state.points;
    let bestEdge = 0;
    let bestDist = Infinity;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      const d = distPointToSeg(worldPt, a, b);
      if (d < bestDist) {
        bestDist = d;
        bestEdge = i;
      }
    }
    if (bestDist < this.worldExtent * 0.1) {
      const next = [...pts];
      next.splice(bestEdge + 1, 0, worldPt);
      this.cb.onPointsChange(next);
      this.dragKind = 'waypoint';
      this.dragIndex = bestEdge + 1;
      this.canvas.setPointerCapture(ev.pointerId);
    }
  };

  private onPointerMove = (ev: PointerEvent): void => {
    if (!this.state) return;
    if (this.state.mode === 'still' || this.state.mode === 'views') {
      this.canvas.style.cursor = this.state.mode === 'views' && this.viewAt(ev) !== null ? 'pointer' : 'default';
      return;
    }
    if (this.dragKind === 'stroke') {
      const pt = this.canvasToWorld(ev.clientX, ev.clientY);
      const prev = this.rawStroke[this.rawStroke.length - 1];
      if (!prev || Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) >= this.worldExtent * 0.016) {
        this.rawStroke.push(pt);
        this.render();
      }
      return;
    }
    if (this.dragKind === 'waypoint' && this.dragIndex >= 0) {
      const pt = this.canvasToWorld(ev.clientX, ev.clientY);
      const next = this.state.points.map((p, i) => (i === this.dragIndex ? pt : p));
      this.cb.onPointsChange(next);
      return;
    }
    if (this.dragKind === 'target' && this.state.lookTarget) {
      const pt = this.canvasToWorld(ev.clientX, ev.clientY);
      this.cb.onTargetChange([pt[0], this.state.lookTarget[1], pt[1]]);
      return;
    }

    const hit = this.hitTestHandle(ev.clientX, ev.clientY);
    const nextHover = hit.kind === 'waypoint' ? hit.index : -1;
    this.canvas.style.cursor =
      hit.kind !== 'none' ? 'grab' : this.state.mode === 'draw' ? 'crosshair' : 'pointer';
    if (nextHover !== this.hoverIndex) {
      this.hoverIndex = nextHover;
      this.render();
    }
  };

  private onPointerUp = (ev: PointerEvent): void => {
    if (this.canvas.hasPointerCapture(ev.pointerId)) {
      this.canvas.releasePointerCapture(ev.pointerId);
    }
    if (this.dragKind === 'stroke' && this.state) {
      if (this.rawStroke.length >= 4) {
        const simplified = this.state.simplifyStroke(this.rawStroke, this.worldExtent * 0.037, 20);
        if (simplified.length >= 3) {
          this.cb.onPointsChange(simplified);
        }
      }
      this.rawStroke = [];
    }
    this.dragKind = 'none';
    this.dragIndex = -1;
    this.render();
  };

  private onContextMenu = (ev: MouseEvent): void => {
    ev.preventDefault();
    if (!this.state || this.state.points.length <= 3) return;
    const hit = this.hitTestHandle(ev.clientX, ev.clientY);
    if (hit.kind === 'waypoint') {
      const next = this.state.points.filter((_, i) => i !== hit.index);
      this.cb.onPointsChange(next);
    }
  };

  public render(): void {
    const ctx = this.ctx;
    const w = this.canvas.width;
    const h = this.canvas.height;
    ctx.clearRect(0, 0, w, h);

    // Background and grid
    ctx.fillStyle = '#070b13';
    ctx.fillRect(0, 0, w, h);

    ctx.lineWidth = 1;
    const cell = this.worldExtent / 7;
    for (let m = -7; m <= 7; m++) {
      const [gx, gy] = this.worldToCanvas(this.center[0] + m * cell, this.center[1] + m * cell);
      ctx.strokeStyle = m ? 'rgba(148,163,184,0.11)' : 'rgba(148,163,184,0.22)';
      ctx.beginPath();
      ctx.moveTo(gx, 0);
      ctx.lineTo(gx, h);
      ctx.moveTo(0, gy);
      ctx.lineTo(w, gy);
      ctx.stroke();
    }

    // Splat top-down footprint
    if (this.footprintCanvas) {
      const size = Math.min(w, h);
      ctx.drawImage(this.footprintCanvas, (w - size) * 0.5, (h - size) * 0.5, size, size);
    }

    if (!this.state) return;

    // Violation S lookup for color-coding ribbon segments
    const violationBins = new Set<number>();
    const { steps: samples, line, loop, camera } = this.state;
    if (this.state.clearance && !this.state.clearance.ok) {
      for (const v of this.state.clearance.violations) {
        const bin = Math.floor((((v.s % 1) + 1) % 1) * samples);
        violationBins.add(bin);
        // Only a loop goes on past its ends.
        if (loop || bin > 0) violationBins.add((bin + samples - 1) % samples);
        if (loop || bin < samples - 1) violationBins.add((bin + 1) % samples);
      }
    }

    // Smooth flight curve
    if (line) {
      for (let i = 0; i < samples; i++) {
        const s0 = i / samples;
        const s1 = (i + 1) / samples;
        const p0 = line(s0);
        const p1 = line(s1);
        const [x0, y0] = this.worldToCanvas(p0[0], p0[1]);
        const [x1, y1] = this.worldToCanvas(p1[0], p1[1]);
        const isHit = violationBins.has(i);
        ctx.strokeStyle = isHit ? '#f87171' : '#38bdf8';
        ctx.lineWidth = isHit ? 3.4 : 2.6;
        ctx.beginPath();
        ctx.moveTo(x0, y0);
        ctx.lineTo(x1, y1);
        ctx.stroke();
      }
    }

    if (this.state.trail.length > 1) {
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 2.6;
      ctx.beginPath();
      for (const spot of this.state.trail) ctx.lineTo(...this.worldToCanvas(...spot));
      ctx.stroke();
    }

    // Direction arrow & live camera playhead
    const [px, py] = this.worldToCanvas(...camera.spot);
    const [ax, ay] = this.worldToCanvas(...camera.toward);
    const angle = Math.atan2(ay - py, ax - px);

    // Sightline from camera to Look-At target
    if (this.state.lookTarget) {
      const [tx, ty] = this.worldToCanvas(this.state.lookTarget[0], this.state.lookTarget[2]);
      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = 'rgba(250,204,21,0.55)';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(px, py);
      ctx.lineTo(tx, ty);
      ctx.stroke();
      ctx.restore();
    }

    ctx.save();
    ctx.translate(px, py);
    ctx.rotate(angle);
    ctx.fillStyle = '#4ade80';
    ctx.strokeStyle = '#052e16';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(10, 0);
    ctx.lineTo(-7, -6);
    ctx.lineTo(-4, 0);
    ctx.lineTo(-7, 6);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();

    this.drawViews();

    // Active freehand stroke preview
    if (this.rawStroke.length > 1) {
      ctx.strokeStyle = '#e879f9';
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      this.rawStroke.forEach((p, idx) => {
        const [sx, sy] = this.worldToCanvas(p[0], p[1]);
        if (idx === 0) ctx.moveTo(sx, sy);
        else ctx.lineTo(sx, sy);
      });
      ctx.stroke();
    }

    // Waypoint handles
    this.state.points.forEach((pt, idx) => {
      const [wx, wy] = this.worldToCanvas(pt[0], pt[1]);
      const active = idx === this.dragIndex || idx === this.hoverIndex;
      ctx.fillStyle = active ? '#e0f2fe' : '#0f172a';
      ctx.strokeStyle = active ? '#38bdf8' : '#7dd3fc';
      ctx.lineWidth = active ? 2.4 : 1.6;
      ctx.beginPath();
      ctx.arc(wx, wy, active ? 6.5 : 5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    });

    // Look-At target crosshair (when in subject mode)
    if (this.state.lookTarget) {
      const [tx, ty] = this.worldToCanvas(this.state.lookTarget[0], this.state.lookTarget[2]);
      ctx.strokeStyle = '#facc15';
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.arc(tx, ty, 7, 0, Math.PI * 2);
      ctx.moveTo(tx - 11, ty);
      ctx.lineTo(tx + 11, ty);
      ctx.moveTo(tx, ty - 11);
      ctx.lineTo(tx, ty + 11);
      ctx.stroke();
    }
  }

  /** Placed views: a number, and which way each one looks. */
  private drawViews(): void {
    const { ctx } = this;
    const { views, selected } = this.state!;
    const numbered = views.map((view, i) => ({ ...view, i }));
    // The selected one on top.
    for (const { spot, toward, i } of [...numbered.filter(({ i }) => i !== selected), ...numbered.filter(({ i }) => i === selected)]) {
      const [x, y] = this.worldToCanvas(...spot);
      const [tx, ty] = this.worldToCanvas(...toward);
      const chosen = i === selected;
      ctx.save();
      ctx.translate(x, y);
      ctx.fillStyle = ctx.strokeStyle = chosen ? '#ffffff' : '#7dd3fc';
      ctx.save();
      ctx.rotate(Math.atan2(ty - y, tx - x));
      ctx.beginPath();
      ctx.moveTo(VIEW_SIZE + 11, 0);
      ctx.lineTo(VIEW_SIZE - 1, -9);
      ctx.lineTo(VIEW_SIZE - 1, 9);
      ctx.fill();
      ctx.restore();
      ctx.beginPath();
      ctx.arc(0, 0, VIEW_SIZE, 0, Math.PI * 2);
      ctx.lineWidth = 2.6;
      ctx.stroke();
      ctx.fillStyle = chosen ? '#0284c7' : '#0f172a';
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.font = `600 ${i < 9 ? 20 : 17}px system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(i + 1), 0, 1);
      ctx.restore();
    }
  }

  public dispose(): void {
    this.canvas.removeEventListener('pointerdown', this.onPointerDown);
    this.canvas.removeEventListener('pointermove', this.onPointerMove);
    this.canvas.removeEventListener('pointerup', this.onPointerUp);
    this.canvas.removeEventListener('pointercancel', this.onPointerUp);
    this.canvas.removeEventListener('contextmenu', this.onContextMenu);
  }
}

function distPointToSeg(p: Vec2, a: Vec2, b: Vec2): number {
  const vx = b[0] - a[0];
  const vy = b[1] - a[1];
  const wx = p[0] - a[0];
  const wy = p[1] - a[1];
  const lenSq = vx * vx + vy * vy;
  const t = lenSq > 1e-8 ? Math.max(0, Math.min(1, (wx * vx + wy * vy) / lenSq)) : 0;
  return Math.hypot(p[0] - (a[0] + t * vx), p[1] - (a[1] + t * vy));
}
