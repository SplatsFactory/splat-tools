import { describe, expect, it } from 'vitest';
import { History } from './history';

describe('History', () => {
  it('starts at the initial state with nothing to undo or redo', () => {
    const initial = { step: 0 };
    const h = new History(initial);
    expect(h.current).toBe(initial);
    expect(h.canUndo).toBe(false);
    expect(h.canRedo).toBe(false);
  });

  it('push makes the new value current and enables undo', () => {
    const h = new History({ step: 0 });
    const a = { step: 1 };
    h.push(a);
    expect(h.current).toBe(a);
    expect(h.canUndo).toBe(true);
    expect(h.canRedo).toBe(false);
  });

  it('restores exact references through undo and redo', () => {
    const s0 = 'zero';
    const s1 = 'one';
    const s2 = 'two';
    const h = new History(s0);
    h.push(s1);
    h.push(s2);

    h.undo();
    expect(h.current).toBe(s1);
    expect(h.canRedo).toBe(true);

    h.undo();
    expect(h.current).toBe(s0);
    expect(h.canUndo).toBe(false);

    h.redo();
    expect(h.current).toBe(s1);
    h.redo();
    expect(h.current).toBe(s2);
    expect(h.canRedo).toBe(false);
  });

  it('undo and redo are no-ops at the ends', () => {
    const h = new History(1);
    h.undo();
    expect(h.current).toBe(1);
    h.redo();
    expect(h.current).toBe(1);
  });

  it('a new push clears the redo stack', () => {
    const h = new History('a');
    h.push('b');
    h.push('c');
    h.undo();
    expect(h.canRedo).toBe(true);
    h.push('d');
    expect(h.current).toBe('d');
    expect(h.canRedo).toBe(false);
    h.undo();
    expect(h.current).toBe('b');
  });

  it('bounds undo depth at 40 entries, dropping the oldest', () => {
    const h = new History('init');
    for (let i = 0; i < 50; i++) {
      h.push(`s${i}`);
    }
    expect(h.current).toBe('s49');

    let undos = 0;
    while (h.canUndo) {
      h.undo();
      undos++;
    }
    expect(undos).toBe(40);
    // 40 undos from s49 land on s9 (s49 - 40); states s0..s8 were dropped.
    expect(h.current).toBe('s9');
    h.undo(); // no-op beyond the cap
    expect(h.current).toBe('s9');

    let redos = 0;
    while (h.canRedo) {
      h.redo();
      redos++;
    }
    expect(redos).toBe(40);
    expect(h.current).toBe('s49');
  });

  it('reset returns to the initial state as one undoable step', () => {
    const initial = { n: 0 };
    const h = new History(initial);
    const a = { n: 1 };
    const b = { n: 2 };
    h.push(a);
    h.push(b);

    h.reset();
    expect(h.current).toBe(initial);
    expect(h.canUndo).toBe(true);
    expect(h.canRedo).toBe(false);

    h.undo();
    expect(h.current).toBe(b);
    h.redo();
    expect(h.current).toBe(initial);
  });

  it('reset on a fresh history is a no-op state-wise', () => {
    const initial = 42;
    const h = new History(initial);
    h.reset();
    expect(h.current).toBe(initial);
    expect(h.canUndo).toBe(true);
    h.undo();
    expect(h.current).toBe(initial);
    expect(h.canUndo).toBe(false);
  });

  it('does not copy or mutate stored values', () => {
    const v = new Float32Array([1, 2, 3]);
    const h = new History(v);
    h.push(new Float32Array([4, 5, 6]));
    h.undo();
    expect(h.current).toBe(v);
    expect(Array.from(h.current)).toEqual([1, 2, 3]);
  });
});
