import { afterAll, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'sutradhar-log-'));
process.env.XDG_STATE_HOME = dir; process.env.XDG_CONFIG_HOME = dir; process.env.XDG_RUNTIME_DIR = dir;
const { logSummary } = await import('../../packages/daemon/src/state.ts');
const { failedSteps, pictureScale } = await import('../../packages/daemon/src/agent-router.ts');
const { answerSize } = await import('../../packages/daemon/src/trpc.ts');
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it('knows an act that answered and still failed', () => {
  expect(failedSteps({ results: [{ do: 'click', ok: true }, { do: 'type', ok: false, error: 'nothing matched' }, { do: 'press', ok: false }] })).toEqual({ failed: 2, why: 'type: nothing matched' });
  expect(failedSteps({ results: [{ do: 'click', ok: true }] })).toEqual({});
  expect(failedSteps('text')).toEqual({}); expect(failedSteps(null)).toEqual({});
});

it("counts what the agent reads, never a picture's bytes", () => {
  expect(answerSize('12345')).toEqual({ chars: 5 });
  expect(answerSize({ image: { data: 'x'.repeat(9000) }, note: undefined })).toEqual({ chars: 0 });
  expect(answerSize({ image: { data: 'x'.repeat(9000) }, note: 'saved' }).chars).toBeLessThan(30);
  expect(answerSize({ image: { data: 'x', width: 1024, height: 500 } })).toEqual({ chars: 0, px: 512000 });
  expect(answerSize(undefined)).toEqual({ chars: 0 });
});

it('says how to click a point of a smaller picture, and nothing when there is no need', () => {
  expect(pictureScale({ width: 1024, of: { width: 1920, height: 1080 } })).toMatch(/1920×1080.*by 1\.88$/);
  expect(pictureScale({ width: 900, of: { width: 900, height: 500 } })).toBe(''); expect(pictureScale({})).toBe('');
});

it('sums up both logs, and leaves out what is older, broken or no call', () => {
  const now = Date.parse('2027-01-10T00:00:00Z'), at = (d: number) => new Date(now - d * 86400000).toISOString();
  mkdirSync(join(dir, 'sutradhar'), { recursive: true });
  const w = (f: string, l: object[]) => writeFileSync(join(dir, 'sutradhar', f), l.map((x) => JSON.stringify(x)).join('\n') + '\n{"cut": \n');
  w('log.jsonl.1', [{ time: at(9), tool: 'act', ok: true, chars: 999 }, { time: at(3), tool: 'act', ok: true, failed: 1, chars: 220, ms: 10 }]);
  w('log.jsonl', [{ time: at(1), tool: 'act', ok: true, chars: 220, px: 750000, ms: 30 }, { time: at(1), tool: 'act', ok: false, ms: 20 }, { time: at(1), event: 'stop' }, { time: at(1), tool: 'find', ok: true, chars: 22, ms: 5 }]);
  expect(logSummary(7, now)).toEqual([{ tool: 'act', calls: 3, failed: 2, tokens: 1200, median: 1100, ms: 20 }, { tool: 'find', calls: 1, failed: 0, tokens: 10, median: 10, ms: 5 }]);
});
