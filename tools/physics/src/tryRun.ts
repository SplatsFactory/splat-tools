import type * as T from 'three';
import type { ColliderDocumentV1, WaterBodyV1 } from '@splat-tools/contracts';
import { scanExtent } from '@splat-tools/io';
import type { WaterRun } from '../../play/src/modes/water/WaterRun';
import type { GaussianSplatScene } from '../../play/src/splat/types';
import type { Stage } from './stage';

export const BALLS = { 'Beach ball': 'beach', Buoy: 'buoy', 'Steel ball': 'steel' } as const;
export type BallKind = (typeof BALLS)[keyof typeof BALLS];

/** Runs one body of water the way Play does, on the camera of the editor. */
export class TryRun {
  private constructor(
    private readonly stage: Stage,
    private readonly run: WaterRun,
    private readonly body: WaterBodyV1,
    /** The scan is shown this much bigger while its water runs. */
    private readonly scale: number,
    private readonly steepest: number
  ) {}

  /** Starts the water. Returns null when `wanted` says the user has moved on. */
  static async start(
    stage: Stage,
    scan: GaussianSplatScene,
    name: string,
    document: ColliderDocumentV1,
    which: number,
    wanted: () => boolean
  ): Promise<TryRun | null> {
    const { device } = stage;
    if (!device) throw new Error('Running water needs WebGPU (Chrome, or Safari 26 and later)');
    const [{ WaterRun }, { fileWaterSetup, waterScale }] = await Promise.all([
      import('../../play/src/modes/water/WaterRun'),
      import('../../play/src/modes/water/fileWater')
    ]);
    // Let the page show that it is busy before the slow part.
    await new Promise((done) => setTimeout(done, 30));
    if (!wanted()) return null;
    const setup = fileWaterSetup(name, scan, document, which);
    if (!setup) throw new Error('Mark some water first');
    const scale = waterScale(scanExtent(scan));
    stage.lend();
    const run = new WaterRun(stage.renderer, device, stage.scene);
    run.show(setup);
    stage.scaleView(scale);
    const steepest = stage.orbit.maxPolarAngle;
    // From under the water there is nothing to see.
    stage.orbit.maxPolarAngle = Math.PI * 0.49;
    stage.onStep = (dt, w, h) => run.frame(dt, stage.camera, w, h);
    return new TryRun(stage, run, document.water![which], scale, steepest);
  }

  get paused(): boolean {
    return this.run.paused;
  }

  set paused(value: boolean) {
    this.run.paused = value;
  }

  get sun(): number {
    return this.run.sunDeg;
  }

  set sun(degrees: number) {
    this.run.setSun(degrees);
  }

  get balls(): number {
    return this.run.sim.ballCount;
  }

  /** Height of the still water, in the scan's own units. */
  setLevel(level: number): void {
    this.run.setDepth((level - this.body.floorY) * this.scale);
  }

  drop(kind: BallKind): void {
    this.run.dropBall(kind);
  }

  startOver(level: number): void {
    this.run.startOver();
    this.setLevel(level);
  }

  splash(ray: T.Ray): void {
    const at = this.run.under(ray);
    if (at) this.run.splash(at.x, at.z);
  }

  /** Where the water stands and what floats in it, read back from the graphics card. */
  measure(): ReturnType<WaterRun['sim']['measure']> {
    return this.run.sim.measure();
  }

  stop(): void {
    const { stage } = this;
    stage.onStep = null;
    this.run.dispose();
    stage.orbit.maxPolarAngle = this.steepest;
    stage.scaleView(1 / this.scale);
    stage.takeBack();
  }
}
