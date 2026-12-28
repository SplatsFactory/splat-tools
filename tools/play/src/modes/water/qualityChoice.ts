import { button, row, section, type Frame, type PageCommand } from '@splat-tools/ui';
import { QUALITIES, type Quality } from './waterQuality';

const BUTTONS: Readonly<Record<string, Quality>> = { Auto: 'auto', Full: 'full', Light: 'light' };

/** The choice between sharp and fast water, for the panel of a page. */
export const QUALITY_PANEL = section(
  'Quality',
  row(button('Auto', 'Auto', 'title="Gets lighter while the water runs slowly, and sharp again when it can"'), 'Full', 'Light')
);

export const pressedQuality = (button: string): Quality | undefined => BUTTONS[button];

export function showQuality(frame: Frame, quality: Quality): void {
  for (const [name, q] of Object.entries(BUTTONS)) frame.press(name, q === quality);
}

export const qualityCommand = (set: (quality: Quality) => void): PageCommand => ({
  about: 'How sharp the running water is drawn. Auto gets lighter while it runs slowly. Films are always at full quality',
  schema: { type: 'object', properties: { quality: { type: 'string', enum: [...QUALITIES] } }, required: ['quality'] },
  run: (a) => {
    const quality = QUALITIES.find((q) => q === a.quality);
    if (!quality) throw new Error('Unknown quality');
    set(quality);
  }
});
