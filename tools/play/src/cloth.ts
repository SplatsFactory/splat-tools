import { button, row, section, slider, type Page, type ToolHost } from '@splat-tools/ui';
import { gives, mountPlay, oneOf, percent, type PlayPage } from './page';

const HANGINGS = { Flag: 'flag', Curtain: 'curtain', Drape: 'drape' };
const FABRICS = { Silk: 'silk', Linen: 'linen', Paper: 'paper' };
const WEAVES = { 'Woven Silk': 'silk', Cotton: 'cotton', Denim: 'denim', Canvas: 'canvas' };
const point = { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 } as const;

const CLOTH: PlayPage = {
  id: 'cloth',
  panel:
    section('Drop on Splat', row(...Object.keys(FABRICS))) +
    section('Hang', row(...Object.keys(HANGINGS))) +
    `<section data-hang hidden>${row(button('Silk', 'Woven Silk'), 'Cotton')}${row('Denim', 'Canvas')}${row('Grab', 'Tear', 'Pin')}</section>` +
    section('Wind', slider('wind', 'Strength', 0, 1, 0.01), `<div data-hang hidden>${row('Gust')}</div>`) +
    `<section data-hang hidden>${row('Orb', 'Wire')}${slider('relight', 'Relight', 0, 1, 0.05)}${slider('size', 'Splat Size', 0.5, 1.8, 0.05)}</section>`,
  modes: {
    drop: (host) => import('./modes/dropMode').then((m) => m.createDropMode(host)),
    hang: (host) => import('./modes/cloth/clothMode').then((m) => m.createHangMode(host))
  },
  first: 'drop',
  plain: 'drop',
  commands: {
    drop: {
      mode: 'drop',
      about: 'Drops fabric over the middle of the view, or over a point of the splat',
      schema: { type: 'object', properties: { kind: { type: 'string', enum: Object.values(FABRICS) }, at: point }, required: ['kind'] }
    },
    hang: { mode: 'hang', about: 'Hangs a cloth in a studio', schema: oneOf('preset', HANGINGS) },
    setWind: { about: 'Wind, from 0 to 1', schema: { type: 'object', properties: { strength: { type: 'number' } }, required: ['strength'] } },
    setMaterial: { mode: 'hang', about: 'What the hanging cloth is woven of', schema: oneOf('material', WEAVES) },
    setTool: { mode: 'hang', about: 'What dragging on the hanging cloth does', schema: oneOf('tool', { Grab: 'grab', Tear: 'tear' }) },
    gust: { mode: 'hang', about: 'One hard gust' },
    setPinned: {
      mode: 'hang',
      about: 'Holds the hanging cloth, or lets it fall',
      schema: { type: 'object', properties: { pinned: { type: 'boolean' } }, required: ['pinned'] }
    },
    tear: {
      mode: 'hang',
      about: 'Tears the hanging cloth from one point to another',
      schema: { type: 'object', properties: { a: point, b: point, normal: point, radius: { type: 'number' } }, required: ['a', 'b'] }
    },
    setLook: {
      mode: 'hang',
      about: 'How the hanging cloth is drawn',
      schema: {
        type: 'object',
        properties: { orb: { type: 'boolean' }, wire: { type: 'boolean' }, relight: { type: 'number' }, size: { type: 'number' } }
      }
    }
  },
  press: {
    ...gives('drop', 'kind', FABRICS),
    ...gives('hang', 'preset', HANGINGS),
    ...gives('setMaterial', 'material', WEAVES),
    Grab: () => ['setTool', { tool: 'grab' }],
    Tear: () => ['setTool', { tool: 'tear' }],
    Pin: (s) => ['setPinned', { pinned: !s.pinned }],
    Gust: () => ['gust'],
    Orb: (s) => ['setLook', { orb: !s.orb }],
    Wire: (s) => ['setLook', { wire: !s.wire }]
  },
  slide: (key, value) => (key === 'wind' ? ['setWind', { strength: value }] : ['setLook', { [key]: value }]),
  show(frame, s, mode) {
    const hangs = mode === 'hang';
    frame.show('[data-hang]', hangs);
    frame.slide('wind', Number(s.wind), percent(s.wind));
    for (const [name, preset] of Object.entries(HANGINGS)) frame.press(name, hangs && s.preset === preset);
    if (!hangs) return;
    for (const [name, material] of Object.entries(WEAVES)) frame.press(name, s.material === material);
    frame.press('Grab', s.tool === 'grab');
    frame.press('Tear', s.tool === 'tear');
    frame.press('Orb', s.orb === true);
    frame.press('Wire', s.wire === true);
    frame.enable('Pin', s.canPin === true);
    frame.rename('Pin', s.pinned ? 'Unpin' : 'Pin');
    frame.slide('relight', Number(s.relight), percent(s.relight));
    frame.slide('size', Number(s.size), percent(s.size));
  }
};

/** Fabric that falls on the open splat, or hangs on its own. */
export const mountCloth = (root: HTMLElement, host: ToolHost): Page => mountPlay(root, host, CLOTH);
