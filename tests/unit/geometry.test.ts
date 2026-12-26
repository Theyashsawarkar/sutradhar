import { describe, expect, it } from 'vitest';
import { arrowPath, clampPos, spotAwayFrom } from '../../extension/src/content/geometry.ts';

const view = { w: 1000, h: 800 };

describe('clampPos', () => {
  const size = { w: 200, h: 40 };
  it('keeps a position that fits', () => expect(clampPos({ x: 300, y: 300 }, size, view)).toEqual({ x: 300, y: 300 }));
  it('pulls a box dragged past the edges back inside', () => {
    expect(clampPos({ x: 950, y: 790 }, size, view)).toEqual({ x: 792, y: 752 });
    expect(clampPos({ x: -50, y: -10 }, size, view)).toEqual({ x: 8, y: 8 });
  });
});

describe('spotAwayFrom', () => {
  const card = { left: 612, top: 500, width: 372, height: 284 };
  const buyNow = { left: 800, top: 740, width: 180, height: 44 };
  it('leaves a card alone when it does not cover the target', () =>
    expect(spotAwayFrom({ ...card, left: 16, top: 16 }, buyNow, view)).toBeNull());
  it('moves a card that covers the target to the bottom left', () =>
    expect(spotAwayFrom(card, buyNow, view)).toEqual({ x: 16, y: 500 }));
});

describe('arrowPath', () => {
  it('runs from the card side to just before a target on its right, with a head at the end', () => {
    const { line, head } = arrowPath({ left: 16, top: 400, width: 372, height: 284 }, { left: 800, top: 740, width: 180, height: 44 });
    expect(line.startsWith('M394,')).toBe(true);
    expect(line.endsWith('788,762')).toBe(true);
    expect(head).toContain('L788,762');
  });
  it('drops from the bottom edge to a target below the card', () => {
    const { line } = arrowPath({ left: 300, top: 100, width: 372, height: 200 }, { left: 400, top: 600, width: 100, height: 40 });
    expect(line.startsWith('M450,306')).toBe(true);
    expect(line.endsWith('450,588')).toBe(true);
  });
});
