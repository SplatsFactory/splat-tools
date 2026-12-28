import type { Args, Look, OpenSplat } from '@splat-tools/ui';
import type { PlayRuntime } from './playRuntime';

/** `drop` puts fabric on the open splat, `hang` hangs a cloth where the open splat has a place for one, `squish` makes the splat soft. */
export type PlayModeId = 'drop' | 'hang' | 'squish';

export interface PlayModeHost {
  readonly runtime: PlayRuntime;
  readonly splat: OpenSplat;
  /** Where the camera stood on the page before. */
  readonly look: Look | null;
  /** True once something else was started or the page was left. */
  isCancelled(): boolean;
  /** Tells what is being loaded or made. */
  say(text: string): void;
  /** `getState()` has something new to show. */
  changed(): void;
}

/** One thing to play with. It draws and moves; the page around it has the buttons. */
export interface PlayModeController {
  readonly modeId: PlayModeId;
  /** Moves everything on and encodes GPU work, right before the frame is drawn. */
  stepFrame(dt: number, viewportWidth: number, viewportHeight: number): void;
  /** What the panel shows, and more for scripts. Always has `paused`. */
  getState(): Readonly<Record<string, unknown>>;
  /** Does one of the page's commands. Throws when it can't. */
  run(command: string, args: Args): unknown;
  setPaused(paused: boolean): void;
  /** Back to how it started. */
  reset(): void;
  /** Where the camera stands, seen in the splat's own size. Null when the splat is not shown in its place. */
  look(): Look | null;
  /** Where everything is, read back from the GPU. */
  readTelemetry(): Promise<{ bodies: unknown[]; diagnostics: unknown }>;
  dispose(): void;
}

export type PlayModeLoader = (host: PlayModeHost) => Promise<PlayModeController>;

/** What a mode hands back when it was no longer wanted by the time it had loaded. */
export function createCancelledController(modeId: PlayModeId): PlayModeController {
  return {
    modeId,
    stepFrame() {},
    getState: () => ({ paused: false, cancelled: true }),
    run() {},
    setPaused() {},
    reset() {},
    look: () => null,
    readTelemetry: async () => ({ bodies: [], diagnostics: null }),
    dispose() {}
  };
}
