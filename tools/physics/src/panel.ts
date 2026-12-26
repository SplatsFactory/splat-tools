import { DETAIL, FILL, LENGTH } from './state';

export const STEPS = ['Solid', 'Water', 'Try'] as const;
export type Step = (typeof STEPS)[number];

/** What a click or a drag in the Water step marks. */
export const MARKS = ['Outline', 'Spill edge', 'Source', 'Patch'] as const;
export type Mark = (typeof MARKS)[number];

const button = (name: string, extra = '') => `<button type="button" data-action="${name}"${extra}>${name}</button>`;
const row = (...names: string[]) => `<div class="ui-row fill">${names.map((n) => button(n)).join('')}</div>`;
const slider = (key: string, label: string, min: number, max: number, step: number | 'any') =>
  `<label class="ui-slider">${label}<output></output><input data-key="${key}" type="range" min="${min}" max="${max}" step="${step}"></label>`;
const title = (text: string) => `<h2 class="ui-label">${text}</h2>`;

export const PANEL = `<div class="ui ui-stage has-rail ph-studio">
  <div class="ui-view ph-view"><canvas></canvas><canvas class="ph-marks"></canvas><div class="ph-lines" hidden></div></div>
  <div class="ui-hud"><div class="ui-group glass" role="group" aria-label="Step">
    ${STEPS.map((s) => `<button type="button" data-step="${s}">${s}</button>`).join('')}
  </div></div>
  <output class="ui-readout glass" data-status>Loading…</output>
  <aside class="ui-rail glass">
    <section data-for="Solid">
      ${title('Scene')}
      <div class="ui-row fill">${button('SR-22')}${import.meta.env.DEV ? button('Lake Dam') : ''}${button('Tray splat', ' class="tray-io"')}<label class="btn">Open<input type="file" hidden accept=".splat,.ply,.json"></label></div>
      <small class="ui-note" data-name></small>
      ${slider('straighten', 'Straighten', -45, 45, 0.1)}
      <hr>${title('Shell')}
      ${slider('detail', 'Detail', DETAIL.min, DETAIL.max, 1)}
      ${slider('fill', 'Fill gaps', FILL.min, FILL.max, 0.001)}
      ${row('Wire', 'Filled', 'Off')}
      <hr>${title('Shapes')}
      ${row('Patch', 'Box', 'Sphere', 'Cylinder', 'Capsule')}
      <div class="ph-group" data-with="shape">
        <select aria-label="Shape"></select>
        ${row('Move', 'Rotate', 'Scale', 'Delete')}
      </div>
      ${row('Undo', 'Redo', 'Reset')}
      <hr>${title('Flight clearance')}
      <div class="ui-row fill">${button('Tray flight', ' class="tray-io"')}${button('Clear flight')}</div>
      <small class="ui-note" data-flight></small>
    </section>
    <section data-for="Water" hidden>
      ${title('Water')}
      <div class="ph-list" data-bodies></div>
      ${row('Add water')}
      <div class="ph-group" data-with="water">
        <hr>${title('Mark')}
        <div class="ph-pairs">${MARKS.map((m) => button(m)).join('')}</div>
        <button type="button" data-action="Delete mark"></button>
        <hr>${title('Scanned water')}
        ${row('Keep', 'Remove')}
        <hr>
        ${slider('level', 'Level', 0, 1, 'any')}
        ${slider('flow', 'Flow', 0, 1, 0.01)}
        ${slider('clarity', 'Clarity', 0, 1, 0.01)}
        ${slider('length', 'Length of the scan', Math.log10(LENGTH.min), Math.log10(LENGTH.max), 0.002)}
      </div>
      <hr>${row('Undo', 'Redo')}
    </section>
    <section data-for="Try" hidden>
      ${title('Drop')}
      <div class="ph-pairs">${['Beach ball', 'Buoy', 'Steel ball'].map((b) => button(b)).join('')}</div>
      <hr>
      ${slider('level', 'Level', 0, 1, 'any')}
      ${slider('sun', 'Sun', 25, 85, 1)}
      ${row('Pause', 'Start over')}
    </section>
    <small class="ui-note" role="alert"></small>
    <div class="ui-row fill ph-actions">${button('Save to Tray', ' class="primary tray-io"')}${button('Download')}</div>
  </aside></div>`;

/** The panel's elements, found by what they do. */
export class Panel {
  constructor(readonly root: HTMLElement) {
    root.innerHTML = PANEL;
  }

  get<E extends HTMLElement = HTMLElement>(selector: string): E {
    return this.root.querySelector<E>(selector)!;
  }

  all<E extends HTMLElement = HTMLElement>(selector: string): E[] {
    return [...this.root.querySelectorAll<E>(selector)];
  }

  press(name: string, on: boolean): void {
    for (const b of this.all(`[data-action="${name}"]`)) b.setAttribute('aria-pressed', String(on));
  }

  enable(name: string, on: boolean): void {
    for (const b of this.all<HTMLButtonElement>(`[data-action="${name}"]`)) b.disabled = !on;
  }

  /** Sets a slider and the value written beside it. */
  slide(key: string, value: number, text: string, range?: readonly [number, number]): void {
    for (const input of this.all<HTMLInputElement>(`[data-key="${key}"]`)) {
      if (range) [input.min, input.max] = range.map(String);
      input.value = String(value);
      input.previousElementSibling!.textContent = text;
    }
  }

  say(text: string): void {
    this.get('[data-status]').textContent = text;
  }

  fail(text: string): void {
    this.get('[role=alert]').textContent = text;
  }

  step(step: Step): void {
    for (const s of this.all('[data-for]')) s.hidden = s.dataset.for !== step;
    for (const b of this.all('[data-step]')) b.setAttribute('aria-pressed', String(b.dataset.step === step));
  }
}
