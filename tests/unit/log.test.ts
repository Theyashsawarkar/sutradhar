import { afterAll, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'sutradhar-log-'));
process.env.XDG_STATE_HOME = dir; process.env.XDG_CONFIG_HOME = dir; process.env.XDG_RUNTIME_DIR = dir;
const { logSummary } = await import('../../packages/daemon/src/state.ts');
const { failedSteps } = await import('../../packages/daemon/src/agent-router.ts');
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
  expect(answerSize(undefined)).toEqual({ chars: 0 });
});

it('sums up both logs, and leaves out what is older, broken or no call', () => {
  const now = Date.parse('2027-01-10T00:00:00Z'), at = (d: number) => new Date(now - d * 86400000).toISOString();
  mkdirSync(join(dir, 'sutradhar'), { recursive: true });
  const w = (f: string, l: object[]) => writeFileSync(join(dir, 'sutradhar', f), l.map((x) => JSON.stringify(x)).join('\n') + '\n{"cut": \n');
  w('log.jsonl.1', [{ time: at(9), tool: 'act', ok: true, chars: 999 }, { time: at(3), tool: 'act', ok: true, failed: 1, chars: 100, ms: 10 }]);
  w('log.jsonl', [{ time: at(1), tool: 'act', ok: true, chars: 300, ms: 30 }, { time: at(1), tool: 'act', ok: false, ms: 20 }, { time: at(1), event: 'stop' }, { time: at(1), tool: 'find', ok: true, chars: 7, ms: 5 }]);
  expect(logSummary(7, now)).toEqual([{ tool: 'act', calls: 3, failed: 2, chars: 400, median: 300, ms: 20 }, { tool: 'find', calls: 1, failed: 0, chars: 7, median: 7, ms: 5 }]);
});
