import type { WebGPURenderer } from 'three/webgpu';
import type { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { PageCommand } from '@splat-tools/ui';
import type { FramePerf } from './framePerf';

export interface PerfSource {
  readonly perf: FramePerf;
  readonly renderer: WebGPURenderer;
  readonly orbit: OrbitControls;
  readonly splatCount: number | null;
  /** Whether the GPU's compute passes are timed one by one. */
  readonly timesPasses?: boolean;
  /** Optional extra diagnostic fields merged into `getPerf`. */
  readonly extra?: Record<string, unknown>;
}

const backendOf = (renderer: WebGPURenderer) => renderer.backend as unknown as { trackTimestamp?: boolean; isWebGPUBackend?: boolean };

/** What `scripts/perf-baseline.mjs` measures a page with. */
export function perfCommands(source: () => PerfSource): Record<string, PageCommand> {
  return {
    getPerf: {
      about: 'Frame, sort and GPU times in ms since the last reset. GPU times need `?perf=1` in the address.',
      readOnly: true,
      run: () => {
        const { perf, renderer, splatCount, timesPasses = false, extra } = source();
        const { trackTimestamp, isWebGPUBackend } = backendOf(renderer);
        return {
          backendKind: isWebGPUBackend ? 'webgpu' : 'webgl2',
          splatCount,
          gpuPassTimings: timesPasses,
          gpuDrawTimings: trackTimestamp === true,
          msaaSamples: renderer.samples,
          ...extra,
          ...perf.snapshot()
        };
      }
    },
    resetPerf: { about: 'Forgets the times so far', run: () => source().perf.reset() },
    setAutoOrbit: {
      about: 'Turns the camera around the splat. Speed 2 is once in 30 seconds.',
      schema: { type: 'object', properties: { enabled: { type: 'boolean' }, speed: { type: 'number' } }, required: ['enabled'] },
      run: (args) => {
        const { orbit } = source();
        orbit.autoRotate = args.enabled === true;
        if (typeof args.speed === 'number') orbit.autoRotateSpeed = args.speed;
      }
    }
  };
}

/** Call after every frame: adds how long the GPU drew, when the renderer keeps track of that. */
export function drawTimer(renderer: WebGPURenderer, perf: FramePerf): () => void {
  let waiting = false;
  return () => {
    if (waiting || !backendOf(renderer).trackTimestamp) return;
    waiting = true;
    void renderer
      .resolveTimestampsAsync('render')
      .then((ms) => {
        if (typeof ms === 'number') perf.add('gpuDraw', ms);
      })
      .catch(() => {})
      .finally(() => {
        waiting = false;
      });
  };
}
