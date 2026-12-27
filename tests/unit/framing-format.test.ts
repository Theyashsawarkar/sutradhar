import { describe, expect, it } from 'vitest';
import { createLineReader } from '../../packages/protocol/src/framing.ts';
import { logText } from '../../extension/src/content/format.ts';

describe('createLineReader', () => {
  it('puts lines together however they are cut', () => {
    const text = '{"a":1}\n\n{"b":"two"}\n{"c":3}\nrest';
    for (let size = 1; size <= text.length; size++) {
      const got: string[] = [], read = createLineReader((l) => got.push(l));
      for (let i = 0; i < text.length; i += size) read(text.slice(i, i + size));
      expect(got).toEqual(['{"a":1}', '{"b":"two"}', '{"c":3}']);
    }
  });
});

describe('logText', () => {
  it('reads like JSON for small things', () =>
    expect(logText(['a', 1, null, undefined, { x: [1, 'b'], y: { z: true } }, new Error('no')])).toBe('a 1 null undefined {"x":[1,"b"],"y":{"z":true}} Error: no'));
  it('stops early in a huge object, and in one that holds itself', () => {
    const t = performance.now();
    expect(logText([Array.from({ length: 1e6 }, (_, i) => ({ i }))]).length).toBeLessThanOrEqual(2000);
    const me: any = {}; me.me = me; expect(logText([me])).toContain('…');
    expect(performance.now() - t).toBeLessThan(1500);
  });
});
