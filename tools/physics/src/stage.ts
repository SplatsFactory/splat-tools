import * as T from 'three';
import { WebGPURenderer } from 'three/webgpu';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { Quat4, Vec3 } from '@splat-tools/contracts';
import { turnPoint, type ScanExtent } from '@splat-tools/io';
import { railInset } from '@splat-tools/ui';
import { selectAntialias } from '../../play/src/runtime/antialias';
import { OUTDOORS, outdoorBackdrop, type BackdropScene } from '../../play/src/splat/backdrop';
import { WebGPUSplatMesh } from '../../play/src/splat/WebGPUSplatMesh';
import type { GaussianSplatScene } from '../../play/src/splat/types';

const EXPOSURE = 1.04;
/** How long to go on drawing after a change. Splats are put back in order a few frames after the camera moves. */
const SETTLE_MS = 700;

/** The scan on screen, its camera, and when it is drawn. */
export class Stage {
  readonly scene = new T.Scene();
  readonly camera = new T.PerspectiveCamera(45, 1, 0.05, 200);
  readonly renderer: WebGPURenderer;
  readonly orbit: OrbitControls;
  /** Runs before every frame, and keeps frames coming while it is set. */
  onStep: ((dt: number, width: number, height: number) => void) | null = null;
  /** Runs after every frame. */
  onDrawn: (() => void) | null = null;

  private splats: WebGPUSplatMesh | null = null;
  private outdoors = false;
  /** Where the camera stood, seen from the spot in view, before `tryTurn` moved it. */
  private straight: T.Vector3 | null = null;
  private long = 10;
  private until = 0;
  private last = 0;
  private frame = 0;
  private readonly resize: ResizeObserver;
  private readonly raycaster = new T.Raycaster();

  constructor(
    private readonly root: HTMLElement,
    private readonly view: HTMLElement,
    readonly canvas: HTMLCanvasElement
  ) {
    const ratio = Math.min(devicePixelRatio || 1, 2);
    this.renderer = new WebGPURenderer({
      canvas,
      antialias: selectAntialias(location.search, ratio),
      powerPreference: 'high-performance'
    });
    this.renderer.setPixelRatio(ratio);
    this.renderer.toneMapping = T.ACESFilmicToneMapping;
    this.orbit = new OrbitControls(this.camera, canvas);
    this.orbit.enableDamping = true;
    this.orbit.dampingFactor = 0.08;
    this.orbit.addEventListener('change', () => this.wake());
    this.resize = new ResizeObserver(() => this.fit());
  }

  async start(): Promise<void> {
    await this.renderer.init();
    this.resize.observe(this.view);
    this.fit();
    this.frame = requestAnimationFrame(this.tick);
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

  show(scan: GaussianSplatScene, outdoors: boolean): void {
    if (this.splats) this.splats.setScene(scan);
    else {
      this.splats = new WebGPUSplatMesh(scan, { depthBias: 0.00018, renderOrder: 20 });
      this.scene.add(this.splats.mesh);
    }
    this.outdoors = outdoors;
    this.look(outdoors);
    this.wake();
  }

  /** Hides the scan while something else draws it, and hands back a plain backdrop. */
  lend(): void {
    if (this.splats) this.splats.mesh.visible = false;
    this.look(false);
  }

  takeBack(): void {
    if (this.splats) this.splats.mesh.visible = true;
    this.look(this.outdoors);
    this.wake();
  }

  private look(outdoors: boolean): void {
    this.renderer.toneMappingExposure = EXPOSURE * (outdoors ? OUTDOORS.exposure : 1);
    this.scene.background = new T.Color(0x09111e);
    (this.scene as BackdropScene).backgroundNode = outdoors ? outdoorBackdrop(OUTDOORS.sky) : null;
  }

  /** Puts the camera at a spot, and lets it go as far and as near as suits the scan. */
  frameScan({ long }: ScanExtent, eye: readonly number[], target: readonly number[]): void {
    this.long = long;
    this.orbit.target.fromArray(target);
    this.camera.position.fromArray(eye);
    this.setReach(long);
    this.orbit.update();
  }

  private setReach(long: number): void {
    this.camera.near = long * 0.003;
    this.camera.far = long * 6;
    this.orbit.minDistance = long * 0.02;
    this.orbit.maxDistance = long * 2.5;
    this.camera.updateProjectionMatrix();
    this.wake();
  }

  /** The level direction one looks in. */
  get ahead(): Vec3 {
    this.camera.updateMatrixWorld();
    const right = new T.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 0);
    const size = Math.hypot(right.x, right.z) || 1;
    return [right.z / size, 0, -right.x / size];
  }

  /** Shows how the scan would look turned about the spot in view, by moving the camera instead. */
  tryTurn(by: Quat4 | null): void {
    const { position, up } = this.camera;
    this.straight ??= position.clone().sub(this.orbit.target);
    const back: Quat4 = by ? [-by[0], -by[1], -by[2], by[3]] : [0, 0, 0, 1];
    position.fromArray(turnPoint(back, this.straight.toArray())).add(this.orbit.target);
    up.fromArray(turnPoint(back, [0, 1, 0]));
    if (!by) this.straight = null;
    this.orbit.update();
    this.wake();
  }

  /** Keeps the same spot in view, from the same side, when the scan is turned. */
  turnView(by: Quat4): void {
    const { target } = this.orbit;
    const from = this.camera.position.clone().sub(target);
    target.fromArray(turnPoint(by, target.toArray()));
    this.camera.position.copy(target).add(from);
    this.orbit.update();
    this.wake();
  }

  /** Moves the camera along with a scan that is shown bigger or smaller for a while. */
  scaleView(k: number): void {
    this.camera.position.multiplyScalar(k);
    this.orbit.target.multiplyScalar(k);
    this.setReach((this.long *= k));
    this.orbit.update();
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
    const inset = railInset(this.root);
    if (inset) this.camera.setViewOffset(w, h, inset / 2, 0, w, h);
    else this.camera.clearViewOffset();
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h, false);
    this.wake();
  }

  private readonly tick = (now: number) => {
    this.frame = requestAnimationFrame(this.tick);
    this.orbit.update();
    if (!this.onStep && now > this.until) {
      this.last = now;
      return;
    }
    const dt = Math.min(0.05, Math.max(0.001, (now - this.last) / 1000));
    this.last = now;
    const ratio = this.renderer.getPixelRatio();
    const [w, h] = [this.view.clientWidth * ratio, this.view.clientHeight * ratio];
    if (!w || !h) return;
    this.camera.updateMatrixWorld();
    if (this.onStep) this.onStep(dt, w, h);
    else this.splats?.update(this.camera, w, h);
    this.renderer.render(this.scene, this.camera);
    this.onDrawn?.();
  };

  dispose(): void {
    cancelAnimationFrame(this.frame);
    this.resize.disconnect();
    this.orbit.dispose();
    this.splats?.dispose();
    this.renderer.dispose();
  }
}
