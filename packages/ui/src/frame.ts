/** The layout every page shares: the view, one panel at the right, one bar at the bottom left. */

const escape = (text: string) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

export const title = (text: string) => `<h2 class="ui-label">${text}</h2>`;
/** `does` tells two buttons with one name apart. */
export const button = (name: string, does = name, extra = '') => `<button type="button" data-action="${escape(does)}"${extra && ` ${extra}`}>${name}</button>`;
export const row = (...names: string[]) => `<div class="ui-row fill">${names.map((n) => (n.startsWith('<') ? n : button(n))).join('')}</div>`;
export const slider = (key: string, label: string, min: number, max: number, step: number | 'any') =>
  `<label class="ui-slider"><span>${label}</span><output></output><input data-key="${key}" type="range" min="${min}" max="${max}" step="${step}"></label>`;
export const section = (name: string, ...parts: string[]) => `<section>${title(name)}${parts.join('')}</section>`;

interface Parts {
  /** What goes in the panel. */
  readonly panel: string;
  /** What goes in the bar. */
  readonly bar: string;
  /** More to lay over the view. */
  readonly view?: string;
}

export interface FrameEvents {
  press(name: string, button: HTMLButtonElement): void;
  /** `done` when the person lets go. */
  slide?(key: string, value: number, done: boolean): void;
}

/** The elements of a page, found by what they do. */
export class Frame {
  readonly stage: HTMLElement;
  readonly view: HTMLElement;
  canvas: HTMLCanvasElement;

  constructor(readonly root: HTMLElement, { panel, bar, view = '' }: Parts, on: FrameEvents) {
    root.innerHTML =
      `<div class="ui ui-stage has-rail"><div class="ui-view"><canvas></canvas>${view}</div>` +
      `<aside class="ui-rail glass">${panel}<small class="ui-note" role="alert"></small></aside>` +
      `<div class="ui-foot"><output class="ui-chip glass" data-status></output><div class="ui-bar glass">${bar}</div></div></div>`;
    this.stage = this.get('.ui-stage');
    this.view = this.get('.ui-view');
    this.canvas = this.get<HTMLCanvasElement>('.ui-view > canvas');
    this.stage.addEventListener('click', (e) => {
      const b = (e.target as Element).closest<HTMLButtonElement>('[data-action]');
      if (b) on.press(b.dataset.action!, b);
    });
    for (const type of ['input', 'change'] as const)
      this.stage.addEventListener(type, (e) => {
        const input = e.target as HTMLInputElement;
        if (input.dataset.key) on.slide?.(input.dataset.key, Number(input.value), type === 'change');
      });
  }

  get<E extends HTMLElement = HTMLElement>(selector: string): E {
    return this.root.querySelector<E>(selector)!;
  }

  all<E extends HTMLElement = HTMLElement>(selector: string): E[] {
    return [...this.root.querySelectorAll<E>(selector)];
  }

  /** A canvas belongs to the first renderer that draws on it. Another renderer needs another canvas. */
  renewCanvas(): void {
    const fresh = document.createElement('canvas');
    this.canvas.replaceWith(fresh);
    this.canvas = fresh;
  }

  press(name: string, on: boolean): void {
    for (const b of this.all(`[data-action="${name}"]`)) b.setAttribute('aria-pressed', String(on));
  }

  /** Marks one of a group as chosen. */
  choose(names: readonly string[], name: string | null): void {
    for (const n of names) this.press(n, n === name);
  }

  enable(name: string, on: boolean): void {
    for (const b of this.all<HTMLButtonElement>(`[data-action="${name}"]`)) b.disabled = !on;
  }

  rename(name: string, text: string): void {
    for (const b of this.all(`[data-action="${name}"]`)) b.textContent = text;
  }

  show(selector: string, on: boolean): void {
    for (const e of this.all(selector)) e.hidden = !on;
  }

  /** Sets a slider and the value written beside it. */
  slide(key: string, value: number, text: string, range?: readonly [number, number]): void {
    for (const input of this.all<HTMLInputElement>(`[data-key="${key}"]`)) {
      if (range) [input.min, input.max] = range.map(String);
      input.value = String(value);
      input.previousElementSibling!.textContent = text;
    }
  }

  /** What the page is doing, over the bar. Empty when there is nothing to tell. */
  say(text: string): void {
    const status = this.get('[data-status]');
    if (status.textContent !== text) status.textContent = text;
  }

  /** What went wrong, in the panel. */
  fail(text: string): void {
    this.get('[role=alert]').textContent = text;
  }
}

export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** How fast it runs and the like, for whoever adds `?perf=1` to the address. */
export const wantsPerf = (): boolean => new URLSearchParams(location.search).has('perf');
