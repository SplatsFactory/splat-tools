import { row, section, slider, type Page, type ToolHost } from '@splat-tools/ui';
import { gives, mountPlay, oneOf, percent, type PlayPage } from './page';

const SHAPES = { 'This Splat': 'splat', 'Gummy Bear': 'gummy-bear', 'Jelly Torus': 'jelly-torus', 'Marbled Orb': 'marbled-orb', 'Layered Cube': 'layered-cube' };
const FEELS = { Jelly: 'jelly', Rubber: 'rubber', Plush: 'plush', Foam: 'foam' };

const SQUISH: PlayPage = {
  id: 'squish',
  panel:
    section('Shape', row('This Splat'), row('Gummy Bear', 'Jelly Torus'), row('Marbled Orb', 'Layered Cube')) +
    section('Feel', row('Jelly', 'Rubber'), row('Plush', 'Foam')) +
    section('Throw', row('Drop', 'Bounce', 'Toss')) +
    section(
      'Look',
      row('Object Only', 'Cage'),
      slider('cageDetail', 'Cage Detail', 3, 14, 1),
      slider('strain', 'Strain Colors', 0, 1, 0.05),
      slider('size', 'Splat Size', 0.5, 1.8, 0.05)
    ),
  modes: { squish: (host) => import('./modes/tet/tetMode').then((m) => m.createSquishMode(host)) },
  first: () => 'squish',
  commands: {
    setShape: { about: 'Squishes the open splat or a drawn shape', schema: oneOf('shape', SHAPES) },
    setObjectOnly: {
      about: 'Leaves out the ground and sky around the main object of the splat',
      schema: { type: 'object', properties: { on: { type: 'boolean' } }, required: ['on'] }
    },
    setMaterial: { about: 'What it is made of', schema: oneOf('material', FEELS) },
    setLook: {
      about: 'How it is drawn, and how finely it bends',
      schema: {
        type: 'object',
        properties: { cage: { type: 'boolean' }, cageDetail: { type: 'integer' }, strain: { type: 'number' }, size: { type: 'number' } }
      }
    },
    drop: { about: 'Lifts it up and lets go', schema: { type: 'object', properties: { height: { type: 'number' } } } },
    bounce: { about: 'Kicks it up' },
    toss: { about: 'Throws it to a side' }
  },
  press: {
    ...gives('setShape', 'shape', SHAPES),
    ...gives('setMaterial', 'material', FEELS),
    Drop: () => ['drop'],
    Bounce: () => ['bounce'],
    Toss: () => ['toss'],
    'Object Only': (s) => ['setObjectOnly', { on: !s.objectOnly }],
    Cage: (s) => ['setLook', { cage: !s.cage }]
  },
  // Another cage is a new body, so that waits.
  slide: (key, value, done) => (key === 'cageDetail' && !done ? null : ['setLook', { [key]: value }]),
  show(frame, s) {
    for (const [name, shape] of Object.entries(SHAPES)) frame.press(name, s.shape === shape);
    for (const [name, material] of Object.entries(FEELS)) frame.press(name, s.material === material);
    frame.press('Object Only', s.objectOnly === true);
    frame.enable('Object Only', s.shape === 'splat');
    frame.press('Cage', s.cage === true);
    frame.slide('cageDetail', Number(s.cageDetail), String(s.cageDetail));
    frame.slide('strain', Number(s.strain), percent(s.strain));
    frame.slide('size', Number(s.size), percent(s.size));
  }
};

/** The open splat, or a drawn shape, gone soft. */
export const mountSquish = (root: HTMLElement, host: ToolHost): Page => mountPlay(root, host, SQUISH);
