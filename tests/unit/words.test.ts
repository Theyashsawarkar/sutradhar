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
    ['Pay slip for November', false, false, false],
    ['Your payslip', false, false, false],
    ['Pay phone bill', true, true, false],
    ['Pay day pass ₹99', true, true, false],
    ['pay rent on friday', true, true, false],
    ['Did you buy it?', true, true, false],
    ['12 Jan Transfer ₹500', true, true, false],
    ['Confirm transfer', true, true, false],
    ['Swipe to buy', true, true, false],
    ['Yes, withdraw ₹5,000', true, true, false],
    ['Proceed to checkout', true, true, false],
    ['Click to pay now with UPI', true, true, false],
    ['₹499 Subscribe', true, true, false],
    ['Blue shoes in all sizes, buy now and pay later, free returns for thirty days', true, false, false],
    ['Payment methods we accept', false, false, false],
    ['Continue', false, false, false],
    ['12 December 2026 Acme Stores, Main Road Purchase ₹499.00 Balance after this ₹12,340.00', true, false, false],
    ['10 December 2026 Asha Rao, savings account Transfer ₹2,000.00', true, false, false],
    ['Transfer', true, true, false],
    ['Subscribe to Premium for ₹499 a month, cancel any time you like', true, true, false],
    ['Donate ₹500 to the school meals fund from your saved UPI account today', true, true, false],
    ['Transfer money', true, true, true],
    ['Blue running shoes for men, size 9, in stock – Buy now', true, true, false],
    ['', false, false, false],
  ];
  it('takes a short link at its word, and a news teaser not', () => {
    expect(pays('Proceed to checkout', 'link')).toBe(true);
    for (const pay of ['Subscribe for ₹299 a month, cancel any time, first week free of charge', 'Buy Premium for a whole year at ₹999, all devices, cancel any time', '3 items · ₹1,299.00 including all taxes and delivery to you Checkout']) expect(pays(pay, 'link')).toBe(true);
    expect(pays('₹1,447 total for Blue running shoes for men, size 9 – Buy now', 'link')).toBe(true);
    expect(pays('Pay ₹1,447.00 securely with UPI, cards, wallets or net banking of any bank', 'link')).toBe(true);
    expect(pays('New water tariff Under the plan households would pay a little more for water', 'link')).toBe(false);
  });
  for (const [name, control, clickable, text] of table) it(JSON.stringify(name), () => expect([pays(name, 'control'), pays(name, 'clickable'), pays(name, 'text')]).toEqual([control, clickable, text]));
});
