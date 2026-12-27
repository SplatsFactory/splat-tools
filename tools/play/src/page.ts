import type { JsonSchemaProperty } from '@splat-tools/contracts';
import {
  errorText,
  Frame,
  pageCommands,
  railInset,
  row,
  wantsPerf,
  type Args,
  type Page,
  type PageCommand,
  type ToolHost
} from '@splat-tools/ui';
import { SPLAT_PASS_SERIES, type SplatPassSlot } from './runtime/gpuPassTimer';
import { PlayModeManager } from './runtime/modeManager';
import type { PlayModeController, PlayModeId, PlayModeLoader } from './runtime/modeTypes';
import { drawTimer, perfCommands } from './runtime/perfCommands';
import { PlayRuntime } from './runtime/playRuntime';

export type State = Readonly<Record<string, unknown>>;

/** What sets one page with physics apart from another. */
export interface PlayPage {
  readonly id: string;
  readonly panel: string;
  readonly modes: Readonly<Partial<Record<PlayModeId, PlayModeLoader>>>;
  readonly first: PlayModeId;
  /** The mode that also works in browsers without WebGPU. */
  readonly plain?: PlayModeId;
  /** What it can do besides what every page with physics can. Without `mode` it goes to the one that is open. */
  readonly commands: Readonly<Record<string, Omit<PageCommand, 'run'> & { readonly mode?: PlayModeId }>>;
  /** Buttons, and the command each one gives. */
  readonly press: Readonly<Record<string, (state: State) => readonly [command: string, args?: Args]>>;
  /** Sliders. Null to wait until the person lets go. */
  slide(key: string, value: number, done: boolean): readonly [command: string, args: Args] | null;
  /** Shows the state in the panel. */
  show(frame: Frame, state: State, mode: PlayModeId): void;
}

export const percent = (share: unknown): string => `${Math.round(Number(share) * 100)}%`;
/** Arguments with one word out of a list. */
export const oneOf = (key: string, options: Readonly<Record<string, string>>): JsonSchemaProperty => ({
  type: 'object',
  properties: { [key]: { type: 'string', enum: Object.values(options) } },
  required: [key]
});
/** Buttons that each give a command their own word. */
export const gives = (command: string, key: string, options: Readonly<Record<string, string>>): PlayPage['press'] =>
  Object.fromEntries(Object.entries(options).map(([name, word]) => [name, () => [command, { [key]: word }] as const]));

export function mountPlay(root: HTMLElement, host: ToolHost, page: PlayPage): Page {
  const splat = host.splat!;
  const frame = new Frame(root, { panel: page.panel, bar: row('Pause', 'Reset') }, { press, slide });

  let gone = false;
  /** Counts starts, so a slow one cannot replace a newer one. */
  let starts = 0;
  let ticking = 0;
  let runtime: PlayRuntime | null = null;
  let modes: PlayModeManager | null = null;
  let resize: ResizeObserver | null = null;
  const perf = wantsPerf();

  const fail = (error: unknown) => {
    if (gone) return;
    frame.say('');
    frame.fail(errorText(error));
  };

  function refresh(): void {
    const mode = modes?.active;
    frame.enable('Pause', !!mode);
    frame.enable('Reset', !!mode);
    if (!mode) return;
    const state = mode.getState();
    frame.rename('Pause', state.paused ? 'Resume' : 'Pause');
    page.show(frame, state, mode.modeId);
  }

  /** The mode that does something, opened if it was not. */
  async function use(id = modes?.active?.modeId ?? page.first): Promise<PlayModeController> {
    const mode = await modes?.switchTo(id);
    if (!mode) throw new Error(`${splat.name} is still loading`);
    frame.say('');
    refresh();
    return mode;
  }

  const needRuntime = () => {
    if (!runtime) throw new Error(`${splat.name} is still loading`);
    return runtime;
  };

  const own = Object.entries(page.commands).map(([name, { mode, ...rest }]): [string, PageCommand] => [
    name,
    { ...rest, run: async (args) => (await use(mode)).run(name, args) }
  ]);
  const commands = pageCommands(
    host,
    page.id,
    {
      ...Object.fromEntries(own),
      getState: {
        about: 'What is going on, and what it runs on',
        readOnly: true,
        run: () => ({
          mode: modes?.active?.modeId ?? null,
          splat: splat.id,
          ...(runtime && {
            backendKind: runtime.backendKind,
            gpuProfile: runtime.gpuProfile,
            fallbackReason: runtime.fallbackReason,
            safariShimActive: runtime.safariShimActive,
            weightsSource: runtime.weightsAsset.source,
            weightsPrecision: runtime.weightsAsset.precision
          }),
          ...modes?.active?.getState()
        })
      },
      setPaused: {
        about: 'Holds everything where it is',
        schema: { type: 'object', properties: { paused: { type: 'boolean' } }, required: ['paused'] },
        run: async (a) => (await use()).setPaused(a.paused === true)
      },
      reset: { about: 'Starts again', run: async () => (await use()).reset() },
      readTelemetry: { about: 'Where everything is, read back from the GPU', readOnly: true, run: async () => (await use()).readTelemetry() },
      ...perfCommands(() => {
        const { perf, renderer, orbit, gpuTimer } = needRuntime();
        const splatCount = modes?.active?.getState().splatCount;
        return { perf, renderer, orbit, timesPasses: gpuTimer !== null, splatCount: typeof splatCount === 'number' ? splatCount : null };
      })
    },
    fail
  );

  function run(name: string, args?: Args): void {
    frame.fail('');
    commands.run(name, args);
  }

  function press(name: string): void {
    if (name === 'Pause') return run('setPaused', { paused: !modes?.active?.getState().paused });
    if (name === 'Reset') return run('reset');
    const does = page.press[name]?.(modes?.active?.getState() ?? {});
    if (does) run(...does);
  }

  function slide(key: string, value: number, done: boolean): void {
    const does = page.slide(key, value, done);
    if (does) run(...does);
  }

  function stop(): void {
    cancelAnimationFrame(ticking);
    resize?.disconnect();
    modes?.dispose();
    runtime?.dispose();
    runtime = modes = resize = null;
  }

  /** Starts again without WebGPU, when that is not how it runs already. */
  function fallBack(error: unknown): void {
    const plain = page.plain && runtime?.backendKind !== 'webgl2';
    stop();
    if (!plain) return fail(error);
    console.warn(error);
    frame.renewCanvas();
    void start(page.plain!, true);
  }

  async function start(first: PlayModeId, plain = false): Promise<void> {
    const mine = ++starts;
    const stale = () => gone || mine !== starts;
    try {
      const { clientWidth, clientHeight } = frame.view;
      frame.say(`Loading ${splat.name}…`);
      const rt = await PlayRuntime.create(frame.canvas, clientWidth, clientHeight, {
        forceWebGL: plain,
        isCancelled: stale,
        onDeviceLost: ({ message }) => {
          if (!stale()) fallBack(new Error(message));
        }
      });
      if (!rt || stale()) return rt?.dispose();
      runtime = rt;
      const fit = () => {
        const { clientWidth: w, clientHeight: h } = frame.view;
        if (w && h) rt.resize(w, h, railInset(frame.stage));
      };
      fit();
      resize = new ResizeObserver(fit);
      resize.observe(frame.view);
      modes = new PlayModeManager({
        loaders: rt.backendKind === 'webgpu' || !page.plain ? page.modes : { [page.plain]: page.modes[page.plain] },
        createHost: (isCancelled) => ({
          runtime: rt,
          splat,
          look: host.look,
          isCancelled: () => isCancelled() || stale(),
          say: (text) => {
            if (!isCancelled() && !stale()) frame.say(text);
          },
          changed: refresh
        })
      });
      const opened = await modes.switchTo(rt.backendKind === 'webgpu' ? first : (page.plain ?? first));
      if (stale()) return;
      if (opened) frame.say('');
      rt.perf.reset();
      refresh();
      draw(rt, stale);
    } catch (error) {
      if (!stale()) fallBack(error);
    }
  }

  function draw(rt: PlayRuntime, stale: () => boolean): void {
    let last = performance.now();
    let told = last;
    const timeDrawing = drawTimer(rt.renderer, rt.perf);
    const onPass = (slot: SplatPassSlot, ms: number) => rt.perf.add(SPLAT_PASS_SERIES[slot], ms);
    const tick = (now: number) => {
      if (stale() || runtime !== rt) return;
      ticking = requestAnimationFrame(tick);
      const dt = Math.min(0.05, Math.max(0.001, (now - last) / 1000));
      last = now;
      rt.perf.frame(now);
      try {
        const from = performance.now();
        rt.orbit.update();
        modes?.active?.stepFrame(dt, rt.viewportWidth, rt.viewportHeight);
        const stepped = performance.now();
        rt.renderer.render(rt.scene, rt.camera);
        const drawn = performance.now();
        // `step` is physics, sorting and encoding. `render` also waits for the GPU when that is the slowest.
        rt.perf.add('step', stepped - from);
        rt.perf.add('render', drawn - stepped);
        rt.perf.add('cpu', drawn - from);
        rt.gpuTimer?.collect(onPass);
        timeDrawing();
      } catch (error) {
        return fallBack(error);
      }
      if (perf && now - told > 600) {
        told = now;
        frame.say(rt.perf.summary().join(' · '));
      }
    };
    ticking = requestAnimationFrame(tick);
  }

  refresh();
  void start(page.first);

  return {
    canvas: () => frame.canvas,
    look: () => modes?.active?.look() ?? null,
    unmount() {
      gone = true;
      commands.unregister();
      stop();
      root.replaceChildren();
    }
  };
}
