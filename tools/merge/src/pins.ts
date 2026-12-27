import type { Vec3 } from '@splat-tools/contracts';
import * as T from 'three';
import type { SplatView } from '../../play/src/splat/SplatView';

const COLORS = ['#f97316', '#22c55e', '#8b5cf6', '#ec4899', '#06b6d4', '#eab308', '#ef4444', '#3b82f6'];
export const colorOf = (id: string): string => COLORS[(Number(id) - 1) % COLORS.length];

export interface Pin {
  readonly id: string;
  /** Where the splat is shown. */
  readonly at: Vec3;
  /** `ghost` is where the second splat has a spot that doesn't fit. */
  readonly look: 'chosen' | 'ghost' | '';
}

/** The numbers on the spots. They lie over the view and stay the same size, however close one is. */
export class Pins {
  private pins: (Pin & { readonly mark: HTMLElement })[] = [];
  private readonly spot = new T.Vector3();

  constructor(
    private readonly layer: HTMLElement,
    private readonly view: SplatView
  ) {}

  set(pins: readonly Pin[]): void {
    this.pins = pins.map((pin) => {
      const mark = document.createElement('i');
      mark.className = `spot-mark ${pin.look}`;
      mark.style.setProperty('--spot', colorOf(pin.id));
      mark.textContent = pin.id;
      return { ...pin, mark };
    });
    this.layer.replaceChildren(...this.pins.map((p) => p.mark));
    this.place();
  }

  /** Puts every number where its spot is on screen now. */
  place(): void {
    const { clientWidth: w, clientHeight: h } = this.layer;
    for (const { mark, at } of this.pins) {
      const { x, y, z } = this.spot.fromArray(at).project(this.view.camera);
      mark.hidden = z > 1 || Math.abs(x) > 1.05 || Math.abs(y) > 1.05;
      mark.style.translate = `${((x + 1) / 2) * w}px ${((1 - y) / 2) * h}px`;
    }
  }

  /** The number under a pointer. */
  under(x: number, y: number, reach: number): string | null {
    let best: { readonly id: string; readonly away: number } | null = null;
    for (const { mark, id } of this.pins) {
      const box = mark.getBoundingClientRect();
      const away = Math.hypot(box.x + box.width / 2 - x, box.y + box.height / 2 - y);
      if (!mark.hidden && away <= reach && away < (best?.away ?? Infinity)) best = { id, away };
    }
    return best?.id ?? null;
  }
}
