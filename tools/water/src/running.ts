import * as T from 'three';
import type { Vec3 } from '@splat-tools/contracts';
import type { Look, OpenSplat } from '@splat-tools/ui';
import { SplatWater, type OpenWater } from '../../play/src/modes/water/openWater';
import { FULL_WATER_BUDGET, type WaterStartupBudget } from '../../play/src/modes/water/waterQuality';
import type { BallKind } from '../../play/src/modes/water/WaterSim';
import type { SplatView } from '../../play/src/splat/SplatView';

/** From under the water there is nothing to see. */
const LOWEST_LOOK = Math.PI * 0.47;
/** Degrees of the scene from top to bottom. */
const FOV = 45;
/** A view narrower than this for its height shows more up and down instead of less to the sides. */
const NARROW = 0.8;

/** Water that runs in the view of the page, and the hand in it. */
export class Running extends SplatWater {
  /** Drags press the water down instead of turning the camera. */
  stirring = false;

  private press: { readonly x: number; readonly y: number; readonly id: number } | null = null;

  constructor(
    view: SplatView,
    device: GPUDevice,
    water: OpenWater,
    left: OpenSplat['work']['water'],
    /** Where to look from. Without it from where the water looks good. */
    look: Look | null,
    budget: WaterStartupBudget = FULL_WATER_BUDGET
  ) {
    super(view, device, water, left, budget);
    const { setup, scale } = water;
    const own = (v: readonly number[]) => v.map((n) => n / scale) as unknown as Vec3;
    const { bed, size: [w, d] } = this.run.sim;
    const span = Math.max(w, d);
    const target = setup.target ?? [bed.x0 + w / 2, bed.floorY + 0.3, bed.z0 + d / 2];
    const eye = setup.eye ?? [target[0] + span * 0.5, target[1] + span * 0.3, target[2] + span * 0.5];
    view.aim(look ?? { eye: own(eye), target: own(target) }, {
      near: 0.05 / scale,
      far: (setup.far ?? 60) / scale,
      minDistance: 0.6 / scale,
      maxDistance: (setup.maxDistance ?? 14) / scale,
      maxPolarAngle: LOWEST_LOOK
    });
    view.onStep = (_, width, height) => {
      const { camera } = view;
      const fov = 2 * T.MathUtils.radToDeg(Math.atan(Math.tan(T.MathUtils.degToRad(FOV / 2)) * Math.max(1, (NARROW * height) / width)));
      if (Math.abs(camera.fov - fov) > 0.01) {
        camera.fov = fov;
        camera.updateProjectionMatrix();
      }
    };
    const { canvas } = view;
    canvas.addEventListener('pointerdown', this.onDown);
    canvas.addEventListener('pointermove', this.onMove);
    canvas.addEventListener('pointerup', this.onUp);
    canvas.addEventListener('pointercancel', this.onUp);
  }

  get paused(): boolean {
    return this.run.paused;
  }

  set paused(value: boolean) {
    this.run.paused = value;
  }

  get balls(): number {
    return this.run.sim.ballCount;
  }

  /** One line on how the water stands. Lengths are real ones. */
  status(): string {
    const { run, setup } = this;
    if (setup.spring) return `${(run.depth * setup.spring.shape.litersPerSecond).toFixed(1)} liters a second`;
    if (!run.floorFound) return 'No level floor here. Use Edit Water to show where the water is.';
    if (setup.lipY !== undefined) {
      const over = (run.stillLevel() - setup.lipY) * setup.metersPerUnit;
      return over > 0 ? `${over.toFixed(1)} m of water over the edge` : `Water ${(-over).toFixed(1)} m below the edge`;
    }
    return setup.lake ? '' : `${run.poured.toFixed(1)} m³ of water`;
  }

  drop(kind: BallKind): number {
    return this.run.dropBall(kind);
  }

  splash(x?: number, z?: number): void {
    const [hx, hz] = this.run.sim.hose;
    this.run.splash(x ?? hx, z ?? hz);
  }

  startOver(): void {
    this.run.startOver();
    this.run.paused = false;
  }

  /** Where the water stands and what floats in it, read back from the graphics card. */
  async measure() {
    const { run } = this;
    // Read these first: water keeps pouring while the card answers.
    const asked = { poured: run.poured, stillLevel: run.stillLevel(), floorY: run.sim.bed.floorY, floorFound: run.floorFound };
    return { ...(await run.sim.measure()), ...asked };
  }

  private under(e: PointerEvent): T.Vector3 | null {
    const ray = this.view.ray(e);
    ray.origin.multiplyScalar(this.scale);
    return this.run.under(ray);
  }

  private readonly onDown = (e: PointerEvent) => {
    if (e.button !== 0 || !e.isPrimary) return;
    this.press = { x: e.clientX, y: e.clientY, id: e.pointerId };
    const at = this.stirring && this.under(e);
    if (!at) return;
    this.view.orbit.enabled = false;
    this.view.canvas.setPointerCapture(e.pointerId);
    this.run.press(at.x, at.z);
  };

  private readonly onMove = (e: PointerEvent) => {
    if (!this.run.pressed || this.press?.id !== e.pointerId) return;
    const at = this.under(e);
    if (at) this.run.press(at.x, at.z);
  };

  private readonly onUp = (e: PointerEvent) => {
    const { press, run } = this;
    if (press?.id !== e.pointerId) return;
    this.press = null;
    if (run.pressed) {
      run.letGo();
      this.view.orbit.enabled = true;
      return;
    }
    // A click splashes; a drag turned the camera.
    if (Math.hypot(e.clientX - press.x, e.clientY - press.y) > 5 || e.type === 'pointercancel') return;
    const at = this.under(e);
    if (at) run.splash(at.x, at.z);
  };

  override stop(): void {
    const { view } = this;
    const { canvas } = view;
    canvas.removeEventListener('pointerdown', this.onDown);
    canvas.removeEventListener('pointermove', this.onMove);
    canvas.removeEventListener('pointerup', this.onUp);
    canvas.removeEventListener('pointercancel', this.onUp);
    view.orbit.enabled = true;
    view.onStep = null;
    super.stop();
  }
}
