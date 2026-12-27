import type { PlayModeController, PlayModeHost, PlayModeId, PlayModeLoader } from './modeTypes';

export interface PlayModeManagerOptions {
  loaders: Readonly<Partial<Record<PlayModeId, PlayModeLoader>>>;
  createHost: (isCancelled: () => boolean) => PlayModeHost;
}

/**
 * Loads one mode at a time.
 *
 * The mode before is always disposed first, so two never hold the GPU together. A mode that finishes
 * loading after another was asked for is disposed right away and never shown.
 */
export class PlayModeManager {
  private current: PlayModeController | null = null;
  private pending: { readonly id: PlayModeId; readonly made: Promise<PlayModeController | null> } | null = null;
  private epoch = 0;
  private disposed = false;

  constructor(private readonly options: PlayModeManagerOptions) {}

  get active(): PlayModeController | null {
    return this.current;
  }

  /** Null when it was overtaken by another switch. */
  switchTo(id: PlayModeId): Promise<PlayModeController | null> {
    if (this.disposed) return Promise.resolve(null);
    if (this.pending?.id === id) return this.pending.made;
    if (!this.pending && this.current?.modeId === id) return Promise.resolve(this.current);
    const made = this.load(id);
    this.pending = { id, made };
    return made;
  }

  private async load(id: PlayModeId): Promise<PlayModeController | null> {
    const mine = ++this.epoch;
    const stale = () => this.disposed || mine !== this.epoch;
    this.drop();
    // Lets `switchTo` note what is pending before anything here can fail.
    await Promise.resolve();
    try {
      const loader = this.options.loaders[id];
      if (!loader) throw new Error(`There is no ${id} here`);
      const mode = await loader(this.options.createHost(stale));
      if (stale()) {
        mode.dispose();
        return null;
      }
      return (this.current = mode);
    } finally {
      if (mine === this.epoch) this.pending = null;
    }
  }

  private drop(): void {
    const before = this.current;
    this.current = null;
    before?.dispose();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.epoch++;
    this.pending = null;
    this.drop();
  }
}
