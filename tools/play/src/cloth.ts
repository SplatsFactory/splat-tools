import { button, row, slider, title, type Page, type ToolHost } from '@splat-tools/ui';
import { gives, mountPlay, oneOf, percent, type PlayPage } from './page';
import { CLOTH_PLACES, placeOf } from './splat/clothPlaces';

const FABRICS = { Silk: 'silk', Linen: 'linen', Paper: 'paper' };
const WEAVES = { 'Woven Silk': 'silk', Cotton: 'cotton', Denim: 'denim', Canvas: 'canvas' };
const point = { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 } as const;
const WHERE = Object.keys(CLOTH_PLACES).join(', ');

const CLOTH: PlayPage = {
  id: 'cloth',
  panel:
    `<section data-drop>${title('Drop on Splat')}${row(...Object.keys(FABRICS))}</section>` +
    `<section data-hang hidden>${title('Cloth')}${row(button('Silk', 'Woven Silk'), 'Cotton')}${row('Denim', 'Canvas')}${row('Grab', 'Tear', 'Pin')}</section>` +
    `<section>${title('Wind')}${slider('wind', 'Strength', 0, 1, 0.01)}<div data-hang hidden>${row('Gust')}</div></section>` +
    `<section data-hang hidden>${title('Look')}${row('Wire')}${slider('relight', 'Relight', 0, 1, 0.05)}${slider('size', 'Splat Size', 0.5, 1.8, 0.05)}</section>`,
  modes: {
    drop: (host) => import('./modes/dropMode').then((m) => m.createDropMode(host)),
    hang: (host) => import('./modes/cloth/clothMode').then((m) => m.createHangMode(host))
  },
  first: (splat) => (placeOf(splat) ? 'hang' : 'drop'),
  plain: 'drop',
  commands: {
    drop: {
      about: 'Drops fabric over the middle of the view, or over a point of the splat',
      schema: { type: 'object', properties: { kind: { type: 'string', enum: Object.values(FABRICS) }, at: point }, required: ['kind'] }
    },
    setWind: { about: 'Wind, from 0 to 1', schema: { type: 'object', properties: { strength: { type: 'number' } }, required: ['strength'] } },
    setMaterial: { about: `What the hanging cloth is woven of. Cloth hangs in these examples: ${WHERE}`, schema: oneOf('material', WEAVES) },
    setTool: { about: 'What dragging on the hanging cloth does', schema: oneOf('tool', { Grab: 'grab', Tear: 'tear' }) },
    gust: { about: 'One hard gust on the hanging cloth' },
    setPinned: {
      about: 'Holds the hanging cloth, or lets it fall',
      schema: { type: 'object', properties: { pinned: { type: 'boolean' } }, required: ['pinned'] }
    },
    tear: {
      about: 'Tears the hanging cloth from one point to another',
      schema: { type: 'object', properties: { a: point, b: point, normal: point, radius: { type: 'number' } }, required: ['a', 'b'] }
    },
    setLook: {
      about: 'How the hanging cloth is drawn',
      schema: { type: 'object', properties: { wire: { type: 'boolean' }, relight: { type: 'number' }, size: { type: 'number' } } }
    }
  },
  press: {
    ...gives('drop', 'kind', FABRICS),
    ...gives('setMaterial', 'material', WEAVES),
    Grab: () => ['setTool', { tool: 'grab' }],
    Tear: () => ['setTool', { tool: 'tear' }],
    Pin: (s) => ['setPinned', { pinned: !s.pinned }],
    Gust: () => ['gust'],
    Wire: (s) => ['setLook', { wire: !s.wire }]
  },
  slide: (key, value) => (key === 'wind' ? ['setWind', { strength: value }] : ['setLook', { [key]: value }]),
  show(frame, s, mode) {
    const hangs = mode === 'hang';
    frame.show('[data-hang]', hangs);
    frame.show('[data-drop]', !hangs);
    frame.slide('wind', Number(s.wind), percent(s.wind));
    if (!hangs) return;
    for (const [name, material] of Object.entries(WEAVES)) frame.press(name, s.material === material);
    frame.press('Grab', s.tool === 'grab');
    frame.press('Tear', s.tool === 'tear');
    frame.press('Wire', s.wire === true);
    frame.enable('Pin', s.canPin === true);
    frame.rename('Pin', s.pinned ? 'Unpin' : 'Pin');
    frame.slide('relight', Number(s.relight), percent(s.relight));
    frame.slide('size', Number(s.size), percent(s.size));
  }
};

/** Fabric to drop on the open splat, or the cloth that hangs in it. */
export const mountCloth = (root: HTMLElement, host: ToolHost): Page => mountPlay(root, host, CLOTH);
