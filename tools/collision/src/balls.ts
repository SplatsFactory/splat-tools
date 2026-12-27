import * as T from 'three';
import type { ColliderEntryV1 } from '@splat-tools/contracts';
import type { ExtractedCollisionHull } from '@splat-tools/io';
import type { SplatView } from '../../play/src/splat/SplatView';
import { bounce, Ground, resting, type Ball } from './bounce';
import { OVER } from './solid';

const MOST = 24;
const COLORS = [0xf97316, 0xfacc15, 0xe879f9, 0x4ade80, 0xf87171, 0xf1f5f9];

/** Balls that show where the splat is solid. They are as big as suits the splat, whatever its real size. */
export class Balls {
  paused = false;
  private balls: Ball[] = [];
  private readonly meshes = new Map<Ball, T.Mesh>();
  private readonly group = new T.Group();
  private ground: Ground | null = null;
  private long = 10;
  private form = new T.SphereGeometry(1, 32, 20);
  private dropped = 0;

  constructor(
    private readonly view: SplatView,
    /** Tells that the last ball has come to rest, or that one fell off. */
    private readonly changed: () => void
  ) {
    view.scene.add(this.group);
  }

  get count(): number {
    return this.balls.length;
  }

  private get radius(): number {
    return this.long * 0.017;
  }

  /** What there is to land on. Balls that lie still start to move again. */
  land(hull: ExtractedCollisionHull, shapes: readonly ColliderEntryV1[], long: number): void {
    this.long = long;
    this.ground = new Ground(hull.positions, hull.indices, this.radius * 2.5, shapes);
    for (const ball of this.balls) ball.still = 0;
    this.go();
  }

  /** Drops a ball over the middle of the view. */
  drop(): void {
    const { target } = this.view.orbit;
    const n = this.dropped++;
    const away = this.long * 0.045 * Math.sqrt(n % 7);
    const ball: Ball = {
      at: [target.x + Math.cos(n * 2.4) * away, target.y + this.long * 0.24, target.z + Math.sin(n * 2.4) * away],
      speed: [0, 0, 0],
      still: 0
    };
    this.balls.push(ball);
    const mesh = new T.Mesh(this.form, new T.MeshLambertMaterial({ color: COLORS[n % COLORS.length], transparent: true }));
    mesh.scale.setScalar(this.radius);
    mesh.renderOrder = OVER + 3;
    this.meshes.set(ball, mesh);
    this.group.add(mesh);
    if (this.balls.length > MOST) this.remove(this.balls.shift()!);
    this.paused = false;
    this.place();
    this.go();
  }

  clear(): void {
    this.balls.forEach((b) => this.remove(b));
    this.balls = [];
    this.dropped = 0;
    this.paused = false;
    this.view.onStep = null;
    this.view.wake();
  }

  private go(): void {
    if (!this.balls.length) return;
    this.view.onStep = (dt) => {
      if (this.paused || !this.ground) return;
      const before = this.balls;
      // The same fall takes as long in a small splat as in a big one.
      this.balls = bounce(before, this.ground, this.radius, this.long * 1.5, dt);
      this.place();
      if (this.balls.length < before.length) {
        before.filter((b) => !this.balls.includes(b)).forEach((b) => this.remove(b));
        this.changed();
      }
      if (resting(this.balls)) {
        this.view.onStep = null;
        this.view.wake();
      }
    };
  }

  private place(): void {
    for (const ball of this.balls) this.meshes.get(ball)!.position.fromArray(ball.at);
  }

  private remove(ball: Ball): void {
    const mesh = this.meshes.get(ball);
    if (!mesh) return;
    this.meshes.delete(ball);
    this.group.remove(mesh);
    (mesh.material as T.Material).dispose();
  }

  dispose(): void {
    this.clear();
    this.form.dispose();
    this.view.scene.remove(this.group);
  }
}
