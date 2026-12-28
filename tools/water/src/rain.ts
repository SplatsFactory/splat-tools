import * as T from 'three';
import type { Node } from 'three/webgpu';
import { abs, float, mix, smoothstep, texture, uniform, vec3 } from 'three/tsl';
import type { PlacedSplat } from '../../play/src/splat/WebGPUSplatMesh';
import { LENGTH, lengthText } from '@splat-tools/io';
import { button, finite, row, section, slider, type Args, type Frame, type OpenSplat } from '@splat-tools/ui';
import type { SplatView } from '../../play/src/splat/SplatView';
import type { Shown } from '../../play/src/splat/work';
import { Runoff, type RainGrid } from './runoff';

export const SPEEDS = [60, 300, 900];
export const RAIN_BAR = '<div class="ui-row wt-speed" hidden>' + SPEEDS.map((v) => button(v + '×')).join('') + '</div>';
export const RAIN_PANEL =
  '<div data-for="rain" hidden>' +
  section('Rain', slider('mmPerHour', 'Intensity', 0, 200, 1), slider('minutes', 'Duration', 5, 360, 5),
    slider('meters', 'Assumed Length', Math.log10(LENGTH.min), Math.log10(LENGTH.max), 0.002)) +
  section('Culvert', row('Mark Ends', 'Clear'), row('Open', 'Blocked')) +
  section('Estimated Depth', '<div class="wt-scale"></div>', '<div class="ui-row between ui-note"><span>0 cm</span><span>50 cm+</span></div>',
    '<output class="ui-note" data-depth></output>') + '</div>';

type Settings = NonNullable<OpenSplat['work']['rain']>;
const duration = (min: number) => min % 60 ? `${min} min` : `${min / 60} h`;
const clock = (s: number) => [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map((v) => String(v).padStart(2, '0')).join(':');

/** Shade the actual ground splats. A transparent mesh drawn last would paint over trees and roofs. */
export class RainTint {
  private readonly origin = uniform(new T.Vector3());
  private readonly cell = uniform(1);
  private readonly size = uniform(new T.Vector2(1, 1));
  private readonly field = texture(this.make(1, 1));
  private readonly off = this.field.value;

  private make(w: number, h: number) {
    const map = new T.DataTexture(new Uint16Array(w * h * 4), w, h, T.RGBAFormat, T.HalfFloatType);
    map.minFilter = map.magFilter = T.LinearFilter;
    map.needsUpdate = true;
    return map;
  }

  set({ x0, z0, dx, nx, nz, bed }: RainGrid, low: number): void {
    this.origin.value.set(x0, low, z0);
    this.cell.value = dx;
    this.size.value.set(nx + 2, nz + 2);
    // One dry texel around the footprint so clamped samples beyond it stay dry.
    const map = this.make(nx + 2, nz + 2);
    const data = map.image.data!;
    for (let i = 0; i < bed.length; i++) {
      if (!Number.isFinite(bed[i])) continue;
      const k = this.texel(i, nx);
      data[k] = T.DataUtils.toHalfFloat((bed[i] - low) / dx);
      data[k + 2] = T.DataUtils.toHalfFloat(1);
    }
    this.field.value = map;
  }

  private texel(i: number, nx: number): number {
    return 4 * ((1 + Math.floor(i / nx)) * (nx + 2) + 1 + i % nx);
  }

  place({ center, color, ...rest }: PlacedSplat): PlacedSplat {
    const p = center.sub(this.origin).div(this.cell);
    const uv = p.xz.add(1).div(this.size);
    const sample = (this.field.sample(uv).level(float(0)) as unknown as Node<'vec4'>).toVar();
    const ground = sample.x.div(sample.z.max(0.001));
    const near = smoothstep(0.3, 1.35, abs(p.y.sub(ground))).oneMinus();
    const h = sample.y;
    const wet = h.div(h.add(0.009)).mul(near).mul(sample.z).mul(0.94);
    const blue = vec3(0.004, float(1).sub(h.mul(2).min(1)).pow(4).mul(1.3).add(0.012), 1.8);
    return { center, ...rest, color: mix(color!, blue, wet) };
  }

  draw({ nx }: RainGrid, depths: Float64Array): void {
    const map = this.field.value as T.DataTexture;
    for (let i = 0; i < depths.length; i++) {
      map.image.data![this.texel(i, nx) + 1] = T.DataUtils.toHalfFloat(Math.min(1, depths[i]));
    }
    map.needsUpdate = true;
  }

  clear(): void {
    this.field.value.dispose();
    this.field.value = this.off;
  }

  dispose(): void {
    this.off.dispose();
  }
}

/** Invisible terrain for picking, not the storm surface. A mark must stay put as water rises. */
function surface({ nx, nz, dx, x0, z0, bed }: RainGrid) {
  const geometry = new T.BufferGeometry();
  const points = new T.BufferAttribute(new Float32Array(bed.length * 3), 3);
  const indices: number[] = [];
  const face = (a: number, b: number, c: number) => {
    if (Number.isFinite(bed[a] + bed[b] + bed[c])) indices.push(a, b, c);
  };
  for (let i = 0; i < bed.length; i++) {
    const u = i % nx, v = Math.floor(i / nx);
    points.setXYZ(i, x0 + (u + 0.5) * dx, Number.isFinite(bed[i]) ? bed[i] : 0, z0 + (v + 0.5) * dx);
    if (u + 1 < nx && v + 1 < nz) {
      face(i, i + nx, i + 1);
      face(i + 1, i + nx, i + nx + 1);
    }
  }
  geometry.setIndex(indices);
  geometry.setAttribute('position', points);
  return { mesh: new T.Mesh(geometry, new T.MeshBasicMaterial()), points };
}

/** Rain shares the page's splat, orbit controls and clock buttons, not the lake's target level. */
export class Rain {
  private readonly layer: ReturnType<typeof surface>;
  private readonly settings: Settings;
  private sim: Runoff;
  private first: number | null = null;
  private down: PointerEvent | null = null;
  private peak = 0;
  private last = 0;
  paused = false;
  marking = false;

  constructor(
    private readonly view: SplatView,
    private readonly frame: Frame,
    private readonly shown: Shown,
    private readonly grid: RainGrid,
    private readonly tint: RainTint,
    private readonly pick: (cell: number) => void
  ) {
    const { splat, shape, solids } = shown;
    const { work, turn } = splat;
    if (!work.rain || work.rain.turn !== turn) {
      work.rain = {
        turn, mmPerHour: 25, minutes: 120, speed: 300, blocked: false,
        meters: Math.max(LENGTH.min, Math.min(LENGTH.max, shape.long * solids.current.metersPerUnit))
      };
    }
    this.settings = work.rain;
    this.sim = this.newStorm();
    this.layer = surface(grid);
    tint.set(grid, shape.min[1]);
    view.canvas.addEventListener('pointerdown', this.onDown);
    view.canvas.addEventListener('pointerup', this.onUp);
    this.update();
  }

  private newStorm() {
    const { mmPerHour, minutes, meters, culvert } = this.settings;
    return new Runoff(this.grid, { mmPerHour, minutes, metersPerUnit: meters / this.shown.shape.long }, culvert);
  }

  state() {
    const { mmPerHour, minutes, meters, speed, blocked, culvert } = this.settings;
    const { nx, nz, dx } = this.grid;
    return {
      mmPerHour, minutes, meters, speed, blocked, culvert, nx, nz, cellMeters: dx * this.sim.storm.metersPerUnit,
      seconds: this.sim.seconds, raining: this.raining, marking: this.marking, first: this.first,
      peakMeters: this.peak, ...this.sim.measure(blocked),
      ends: culvert?.map((i) => ({ open: this.sim.depth(false)[i], blocked: this.sim.depth(true)[i] }))
    };
  }

  configure(a: Args): void {
    const s = this.settings;
    const mmPerHour = finite(a.mmPerHour ?? s.mmPerHour, 'intensity', 0, 200);
    const minutes = finite(a.minutes ?? s.minutes, 'duration', 5, 360);
    const meters = finite(a.meters ?? s.meters, 'length', LENGTH.min, LENGTH.max);
    const speed = finite(a.speed ?? s.speed, 'speed');
    if (!SPEEDS.includes(speed)) throw new Error('Unknown rain speed');
    if ('blocked' in a && !s.culvert) throw new Error('Mark a culvert first');
    const restart = mmPerHour !== s.mmPerHour || minutes !== s.minutes || meters !== s.meters;
    Object.assign(s, { mmPerHour, minutes, meters, speed });
    if (typeof a.blocked === 'boolean') s.blocked = a.blocked;
    if (typeof a.paused === 'boolean') this.paused = a.paused;
    if (restart) this.sim = this.newStorm();
    this.update();
  }

  mark(on: boolean): void {
    this.down = null;
    this.marking = on;
    this.first = null;
  }

  end(cell: number): void {
    if (!this.marking || !Number.isInteger(cell) || !Number.isFinite(this.grid.bed[cell])) throw new Error('Pick a point on the ground');
    if (this.first === null) this.first = cell;
    else {
      if (this.first === cell) throw new Error('Pick a different cell');
      this.crossing([this.first, cell]);
    }
  }

  crossing(ends?: readonly [number, number]): void {
    this.mark(false);
    this.settings.culvert = ends;
    this.settings.blocked = false;
    this.sim = this.newStorm();
    this.update();
  }

  reset(): void {
    this.mark(false);
    this.sim.reset();
    this.update();
  }

  slide(key: string, value: number): number {
    const n = key === 'meters' ? Math.min(LENGTH.max, 10 ** value) : value;
    this.frame.slide(key, value, key === 'meters' ? lengthText(n) : key === 'minutes' ? duration(n) : `${n} mm/h`);
    return n;
  }

  refresh(): void {
    const { frame, settings: s } = this;
    this.slide('mmPerHour', s.mmPerHour);
    this.slide('minutes', s.minutes);
    this.slide('meters', Math.log10(s.meters));
    frame.press('Mark Ends', this.marking);
    frame.enable('Clear', !!s.culvert || this.marking);
    for (const name of ['Open', 'Blocked']) frame.enable(name, !!s.culvert);
    frame.choose(['Open', 'Blocked'], s.culvert ? (s.blocked ? 'Blocked' : 'Open') : null);
    frame.choose(SPEEDS.map((n) => n + '×'), s.speed + '×');
    this.view.canvas.style.cursor = this.marking ? 'crosshair' : '';
    this.last = performance.now();
    this.view.onStep = this.paused || this.marking ? null : this.tick;
    this.status();
  }

  private get raining(): boolean {
    return this.settings.mmPerHour > 0 && this.sim.seconds < this.settings.minutes * 60;
  }

  private status(): void {
    const { culvert, blocked } = this.settings;
    const state = this.paused ? 'Paused' : this.raining ? 'Raining' : this.settings.mmPerHour ? 'Draining' : 'Dry';
    const action = this.first === null ? 'Pick first end' : 'Pick second end';
    this.frame.say(`${this.marking ? action : state} · ${clock(this.sim.seconds)}`);
    const cm = (h: number) => (h * 100).toFixed(1) + ' cm';
    const depth = this.sim.depth(blocked);
    this.frame.get('[data-depth]').textContent = culvert
      ? `A ${cm(depth[culvert[0]])} · B ${cm(depth[culvert[1]])}`
      : `Max ${cm(this.peak)}`;
  }

  private readonly tick = () => {
    const now = performance.now();
    const before = this.sim.seconds;
    // Do not try to catch up a whole night after a tab has slept.
    this.sim.advance(Math.min(0.1, (now - this.last) / 1000) * this.settings.speed);
    this.last = now;
    if (this.sim.seconds !== before) this.update();
  };

  private update(): void {
    const h = this.sim.depth(this.settings.blocked);
    this.peak = 0;
    for (let i = 0; i < h.length; i++) this.peak = Math.max(this.peak, h[i]);
    this.tint.draw(this.grid, h);
    this.status();
    this.view.wake();
  }

  private readonly onDown = (e: PointerEvent) => {
    if (this.marking && e.isPrimary && e.button === 0) this.down = e;
  };

  private readonly onUp = (e: PointerEvent) => {
    const down = this.down;
    this.down = null;
    if (!this.marking || down?.pointerId !== e.pointerId || Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) > 5) return;
    const ray = this.view.ray(e);
    const hit = new T.Raycaster(ray.origin, ray.direction).intersectObject(this.layer.mesh)[0];
    if (!hit?.face) return this.pick(-1);
    const { a, b, c } = hit.face;
    const dist = (i: number) => new T.Vector3().fromBufferAttribute(this.layer.points, i).distanceToSquared(hit.point);
    this.pick([a, b, c].sort((i, j) => dist(i) - dist(j))[0]);
  };

  /** Reuse Edit Water's cleared canvas, in CSS pixels. */
  paint(sheet: HTMLCanvasElement): void {
    const ends = this.first !== null ? [this.first] : this.settings.culvert;
    if (!ends) return;
    const pen = sheet.getContext('2d')!;
    const points = ends.map((i) => new T.Vector3().fromBufferAttribute(this.layer.points, i).project(this.view.camera));
    if (points.some((p) => p.z < 0 || p.z > 1)) return;
    pen.save();
    pen.strokeStyle = this.settings.blocked ? '#ffaf53' : '#83f6ff';
    pen.lineWidth = 2;
    pen.shadowColor = '#000';
    pen.shadowBlur = 4;
    pen.beginPath();
    pen.setLineDash([4, 4]);
    for (const p of points) {
      p.x = (p.x + 1) * sheet.clientWidth / 2;
      p.y = (1 - p.y) * sheet.clientHeight / 2;
      pen.lineTo(p.x, p.y);
    }
    pen.stroke();
    pen.setLineDash([]);
    pen.fillStyle = '#0a1523';
    pen.font = 'bold 12px system-ui';
    pen.textAlign = 'center';
    points.forEach(({ x, y }, i) => {
      pen.beginPath();
      pen.arc(x, y, 10, 0, 2 * Math.PI);
      pen.fill();
      pen.stroke();
      pen.fillStyle = '#fff';
      pen.fillText(i ? 'B' : 'A', x, y + 4);
      pen.fillStyle = '#0a1523';
    });
    pen.restore();
  }

  stop(): void {
    this.view.onStep = null;
    this.view.canvas.removeEventListener('pointerdown', this.onDown);
    this.view.canvas.removeEventListener('pointerup', this.onUp);
    this.view.canvas.style.cursor = '';
    const { mesh } = this.layer;
    this.tint.clear();
    mesh.material.dispose();
    mesh.geometry.dispose();
  }
}
