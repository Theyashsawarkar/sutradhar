import { describe, expect, it } from 'vitest';
import { DEFAULT_RISK, saysSo, type How } from '../../extension/src/content/risk.ts';

const pays = (name: string, how: How) => saysSo(name, how, DEFAULT_RISK.handoffWords);

describe('when a name says "pay"', () => {
  const table: [string, boolean, boolean, boolean][] = [   // a real control, built to be clicked, mere text
    ['Pay now', true, true, true],
    ['PAY ₹1,447.00', true, true, true],
    ['→ Place order', true, true, true],
    ['Delete account', true, true, true],
    ['Pay ₹1,447.00 securely with UPI, cards or wallets', true, true, false],
    ['Buy now and get it by tomorrow, ₹1,447', true, true, false],
    ['Buy milk', true, true, false],
    ['pay rent on friday', true, true, false],
    ['Did you buy it?', true, true, false],
    ['Blue shoes in all sizes, buy now and pay later, free returns for thirty days', true, false, false],
    ['Payment methods we accept', false, false, false],
    ['Continue', false, false, false],
    ['', false, false, false],
  ];
  for (const [name, control, clickable, text] of table) it(JSON.stringify(name), () => expect([pays(name, 'control'), pays(name, 'clickable'), pays(name, 'text')]).toEqual([control, clickable, text]));
});
