import * as T from 'three';
import { WebGPURenderer } from 'three/webgpu';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { Quat4 } from '@splat-tools/contracts';
import { isOutdoors, turnPoint, type ScanExtent } from '@splat-tools/io';
import { railInset, wantsPerf, type Look, type PageCommand } from '@splat-tools/ui';
import { selectAntialias } from '../runtime/antialias';
import { FramePerf } from '../runtime/framePerf';
import { drawTimer, perfCommands } from '../runtime/perfCommands';
import { OUTDOORS, outdoorBackdrop, type BackdropScene } from './backdrop';
import { enlargeCamera } from './enlarge';
import { WebGPUSplatMesh, type SplatShading } from './WebGPUSplatMesh';
import type { GaussianSplatScene } from './types';
import { homeLook, type Shown } from './work';

const EXPOSURE = 1.04;
/** How long to go on drawing after a change. Splats are put back in order a few frames after the camera moves. */
const SETTLE_MS = 700;
/** How long the camera has to rest before all pixels are drawn again. */
const REST_MS = 200;

export interface SplatViewOptions {
  readonly shading?: SplatShading;
  /** Nothing but splats is drawn. They have no hard edges to smooth, which costs a lot. */
  readonly splatsOnly?: boolean;
  /** The most pixels to draw while the camera moves. */
  readonly movingPixels?: number;
}

/** What draws the splat in place of the view, such as running water. */
export interface Guest {
  /** How much bigger than the splat it draws. */
  readonly scale: number;
  /** Runs right before every frame, with a camera that stands in the bigger splat. */
  frame(dt: number, camera: T.PerspectiveCamera, width: number, height: number): void;
}

/** The open splat on screen, its camera, and when it is drawn. Everything here is in the splat's own size. */
export class SplatView {
  readonly scene = new T.Scene();
  /** For what a page draws over the splat, in the splat's own size. Water doesn't mirror it. */
  readonly over = new T.Group();
  readonly camera = new T.PerspectiveCamera(45, 1, 0.05, 200);
  readonly renderer: WebGPURenderer;
  readonly orbit: OrbitControls;
  readonly perf = new FramePerf();
  /** Runs before every frame, and keeps frames coming while it is set. */
  onStep: ((dt: number, width: number, height: number) => void) | null = null;
  /** Keeps drawing while Record films the canvas. */
  filming = false;
  /** Runs after every frame. */
  onDrawn: (() => void) | null = null;
  /** Called if the graphics device is lost unexpectedly (not during `dispose`). */
  onDeviceLost: ((message: string) => void) | null = null;
  /** Overrides `splatCount` in `getPerf` while a lent mode (such as Water) draws its own splats. */
  splatCountOverride: (() => number | null) | null = null;
  /** Extra diagnostic fields merged into `getPerf`. */
  extraPerf: (() => Record<string, unknown>) | null = null;

  private guest: Guest | null = null;
  private readonly bigger = new T.PerspectiveCamera();
  private splats: WebGPUSplatMesh | null = null;
  private sky: WebGPUSplatMesh | null = null;
  /** How far one has to see for all of the sky to show. */
  private skyReach = 0;
  private outdoors = false;
  /** Where the camera stood, seen from the spot in view, before `tryTurn` moved it. */
  private straight: T.Vector3 | null = null;
  private until = 0;
  private last = 0;
  /** Pixels per CSS pixel while the camera rests, and when it last moved. */
  private readonly sharp: number;
  private qualityScale = 1;
  private qualityMaxRatio = 2;
  private qualityMaxPixels = Infinity;
  private moved = -Infinity;
  private frame = 0;
  private disposed = false;
  private deviceLost = false;
  private readonly onWebGlLost = (ev: Event) => {
    ev.preventDefault();
    this.notifyLost('The graphics device stopped.');
  };
  private readonly timeDrawing: () => void;
  private readonly resize: ResizeObserver;
  private readonly raycaster = new T.Raycaster();

  constructor(
    private readonly root: HTMLElement,
    private readonly view: HTMLElement,
    readonly canvas: HTMLCanvasElement,
    private readonly options: SplatViewOptions = {}
  ) {
    const ratio = Math.min(devicePixelRatio || 1, 2);
    this.sharp = ratio;
    this.renderer = new WebGPURenderer({
      canvas,
      antialias: selectAntialias(location.search, options.splatsOnly ? Infinity : ratio),
      powerPreference: 'high-performance',
      trackTimestamp: wantsPerf()
    });
    this.timeDrawing = drawTimer(this.renderer, this.perf);
    this.renderer.setPixelRatio(ratio);
    this.renderer.toneMapping = T.ACESFilmicToneMapping;
    this.orbit = new OrbitControls(this.camera, canvas);
    this.orbit.enableDamping = true;
    this.orbit.dampingFactor = 0.08;
    this.orbit.addEventListener('change', () => {
      this.moved = performance.now();
      this.wake();
    });
    this.resize = new ResizeObserver(() => this.fit());
    this.scene.add(this.over);
  }

  async start(): Promise<void> {
    await this.renderer.init();
    if (this.disposed) return;
    this.camera.coordinateSystem = this.renderer.coordinateSystem;
    const dev = this.device;
    if (dev) {
      void dev.lost.then((info) => {
        if (this.disposed || info.reason === 'destroyed') return;
        this.notifyLost(info.message || 'The graphics device stopped.');
      });
    }
    this.renderer.onDeviceLost = (info: { reason?: string | null; message?: string }) => {
      if (this.disposed || info?.reason === 'destroyed') return;
      this.notifyLost(info?.message || 'The graphics device stopped.');
    };
    this.canvas.addEventListener('webglcontextlost', this.onWebGlLost, false);
    this.resize.observe(this.view);
    this.fit();
    this.frame = requestAnimationFrame(this.tick);
  }

  private notifyLost(message: string): void {
    if (this.disposed || this.deviceLost) return;
    this.deviceLost = true;
    cancelAnimationFrame(this.frame);
    this.onDeviceLost?.(message);
  }

  /** Scales canvas pixel density smoothly for adaptive quality without rebuilding the renderer. */
  setQualityScale(scale: number, maxRatio = 2, maxPixels = Infinity): void {
    this.qualityScale = Math.max(0.35, Math.min(1, scale));
    this.qualityMaxRatio = Math.max(0.5, maxRatio);
    this.qualityMaxPixels = maxPixels;
    this.wake();
  }

  /** The device, when the browser has one that can compute. */
  get device(): GPUDevice | null {
    const { device, isWebGPUBackend } = this.renderer.backend as unknown as { device?: GPUDevice; isWebGPUBackend?: boolean };
    return isWebGPUBackend ? (device ?? null) : null;
  }

  /** Draws again, and until everything has settled. */
  wake(): void {
    this.until = performance.now() + SETTLE_MS;
  }

  /** Draws the open splat. With `look` the camera goes there, without one it goes to where the splat looks good. */
  open(shown: Shown, look: Look | null): void {
    this.show(shown.cloud, isOutdoors(shown.shape));
    const { eye, target } = look ?? homeLook(shown);
    this.frameScan(shown.shape, eye, target);
  }

  /** With `plain` a landscape gets its light, but not the sky that is drawn behind splats without one. */
  show(cloud: GaussianSplatScene, outdoors: boolean, plain = false): void {
    if (this.splats) this.splats.setScene(cloud);
    else {
      this.splats = new WebGPUSplatMesh(cloud, { depthBias: 0.00018, renderOrder: 20, shading: this.options.shading });
      this.splats.onSort = (ms, bytes, thread) => {
        this.perf.add(thread === 'worker' ? 'sortWorker' : 'sort', ms);
        this.perf.count('sorts');
        this.perf.count('sortUploadBytes', bytes);
      };
      this.scene.add(this.splats.mesh);
    }
    this.showSky(cloud.sky);
    this.outdoors = outdoors;
    this.light(outdoors, plain);
    this.wake();
  }

  /** The sky a splat was given hangs behind everything else. */
  private showSky(cloud: GaussianSplatScene | undefined): void {
    this.skyReach = cloud ? cloud.bounds.radius * 2.5 : 0;
    this.camera.far = Math.max(this.camera.far, this.skyReach);
    this.camera.updateProjectionMatrix();
    if (!this.sky) {
      if (!cloud) return;
      this.sky = new WebGPUSplatMesh(cloud, { renderOrder: 19 });
      this.scene.add(this.sky.mesh);
    } else if (cloud && cloud !== this.sky.sceneData) this.sky.setScene(cloud);
    this.sky.mesh.visible = cloud !== undefined;
  }

  /** Where the camera stands. */
  look(): Look {
    return { eye: this.camera.position.toArray(), target: this.orbit.target.toArray() };
  }

  /** Hides the splat while something else draws it, on a plain backdrop. The camera stays where it is. */
  lend(guest: Guest): void {
    this.guest = guest;
    this.over.scale.setScalar(guest.scale);
    for (const splats of [this.splats, this.sky]) if (splats) splats.mesh.visible = false;
    this.light(false);
  }

  takeBack(): void {
    this.guest = null;
    this.over.scale.setScalar(1);
    if (this.splats) this.splats.mesh.visible = true;
    if (this.sky) this.sky.mesh.visible = this.skyReach > 0;
    this.light(this.outdoors);
    this.wake();
  }

  private light(outdoors: boolean, plain = false): void {
    this.renderer.toneMappingExposure = EXPOSURE * (outdoors ? OUTDOORS.exposure : 1);
    this.scene.background = new T.Color(0x09111e);
    (this.scene as BackdropScene).backgroundNode = outdoors && !plain ? outdoorBackdrop(OUTDOORS.sky) : null;
  }

  /** Puts the camera at a spot, and lets it go as far and as near as suits the splat. */
  frameScan({ long }: ScanExtent, eye: readonly number[], target: readonly number[]): void {
    this.orbit.maxPolarAngle = Math.PI;
    this.orbit.target.fromArray(target);
    this.camera.position.fromArray(eye);
    this.setReach(long);
    this.orbit.update();
  }

  /** Puts the camera at a spot with limits of its own. */
  aim({ eye, target }: Look, limits: { near: number; far: number; minDistance: number; maxDistance: number; maxPolarAngle?: number }): void {
    this.orbit.target.fromArray(target);
    this.camera.position.fromArray(eye);
    this.orbit.minDistance = limits.minDistance;
    this.orbit.maxDistance = limits.maxDistance;
    this.orbit.maxPolarAngle = limits.maxPolarAngle ?? Math.PI;
    this.camera.near = limits.near;
    this.camera.far = limits.far;
    this.camera.updateProjectionMatrix();
    this.orbit.update();
    this.wake();
  }

  private setReach(long: number): void {
    this.camera.near = long * 0.003;
    this.camera.far = Math.max(long * 6, this.skyReach);
    this.orbit.minDistance = long * 0.02;
    this.orbit.maxDistance = long * 2.5;
    this.camera.updateProjectionMatrix();
    this.wake();
  }

  /** Shows how the splat would look turned about the spot in view, by moving the camera instead. */
  tryTurn(by: Quat4 | null): void {
    const { position, up } = this.camera;
    this.straight ??= position.clone().sub(this.orbit.target);
    const back: Quat4 = by ? [-by[0], -by[1], -by[2], by[3]] : [0, 0, 0, 1];
    position.fromArray(turnPoint(back, this.straight.toArray())).add(this.orbit.target);
    up.fromArray(turnPoint(back, [0, 1, 0]));
    if (!by) this.straight = null;
    // Level lines to set it straight by.
    this.view.classList.toggle('leveling', by !== null);
    this.orbit.update();
    this.wake();
  }

  /** Keeps the same spot in view, from the same side, when the splat is turned. */
  turnView(by: Quat4): void {
    const { target } = this.orbit;
    const from = this.camera.position.clone().sub(target);
    target.fromArray(turnPoint(by, target.toArray()));
    this.camera.position.copy(target).add(from);
    this.orbit.update();
    this.wake();
  }

  /** Line of sight through a pointer. */
  ray(at: { readonly clientX: number; readonly clientY: number }): T.Ray {
    const box = this.canvas.getBoundingClientRect();
    const spot = new T.Vector2(((at.clientX - box.left) / box.width) * 2 - 1, 1 - ((at.clientY - box.top) / box.height) * 2);
    this.raycaster.setFromCamera(spot, this.camera);
    return this.raycaster.ray;
  }

  private fit(): void {
    const { clientWidth: w, clientHeight: h } = this.view;
    if (!w || !h) return;
    this.camera.aspect = w / h;
    // The view runs under the panel. Shift it, so the middle of the scene is the middle of what shows.
    const inset = railInset(this.root, this.view);
    if (inset) this.camera.setViewOffset(w, h, inset / 2, 0, w, h);
    else this.camera.clearViewOffset();
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h, false);
    this.wake();
  }

  /** Pixels per CSS pixel for this frame. */
  private ratioAt(now: number): number {
    if (this.filming) return this.sharp;
    const area = Math.max(1, this.view.clientWidth * this.view.clientHeight);
    let ratio = Math.min(this.sharp, this.qualityMaxRatio, this.sharp * this.qualityScale);
    if (Number.isFinite(this.qualityMaxPixels)) ratio = Math.min(ratio, Math.sqrt(this.qualityMaxPixels / area));
    const { movingPixels = Infinity } = this.options;
    if (now - this.moved <= REST_MS) ratio = Math.min(ratio, Math.sqrt(movingPixels / area));
    return Math.max(0.5, ratio);
  }

  private readonly tick = (now: number) => {
    if (this.disposed || this.deviceLost) return;
    this.frame = requestAnimationFrame(this.tick);
    this.orbit.update();
    const { guest } = this;
    if (!this.onStep && !guest && !this.filming && now > this.until) {
      this.last = now;
      return;
    }
    const dt = Math.min(0.05, Math.max(0.001, (now - this.last) / 1000));
    this.last = now;
    this.perf.frame(now);
    const from = performance.now();
    const ratio = this.ratioAt(now);
    if (ratio !== this.renderer.getPixelRatio()) this.renderer.setPixelRatio(ratio);
    const [w, h] = [this.view.clientWidth * ratio, this.view.clientHeight * ratio];
    if (!w || !h) return;
    this.camera.updateMatrixWorld();
    this.onStep?.(dt, w, h);
    const camera = guest && guest.scale !== 1 ? enlargeCamera(this.camera, guest.scale, this.bigger) : this.camera;
    if (guest) {
      this.over.visible = false;
      guest.frame(dt, camera, w, h);
      this.over.visible = true;
    }
    for (const splats of [this.sky, this.splats]) if (splats?.mesh.visible) splats.update(camera, w, h);
    const stepped = performance.now();
    this.renderer.render(this.scene, camera);
    const drawn = performance.now();
    this.perf.add('step', stepped - from);
    this.perf.add('render', drawn - stepped);
    this.perf.add('cpu', drawn - from);
    this.timeDrawing();
    this.onDrawn?.();
  };

  /** Commands every page with this view has. */
  commands(): Record<string, PageCommand> {
    return perfCommands(() => ({
      perf: this.perf,
      renderer: this.renderer,
      orbit: this.orbit,
      splatCount: this.splatCountOverride ? this.splatCountOverride() : (this.splats?.sceneData.count ?? null),
      extra: {
        pixelRatio: +this.renderer.getPixelRatio().toFixed(2),
        ...this.extraPerf?.()
      }
    }));
  }

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.frame);
    this.canvas.removeEventListener('webglcontextlost', this.onWebGlLost);
    this.resize.disconnect();
    this.orbit.dispose();
    this.splats?.dispose();
    this.sky?.dispose();
    this.renderer.dispose();
  }
}
