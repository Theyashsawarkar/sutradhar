import { describe, expect, it } from 'vitest';
import { stepIcon } from '../../extension/src/content/step-icons.ts';
import { handoffSteps } from '../../packages/daemon/src/steps.ts';

describe('stepIcon', () => {
  it.each([
    ['Press “Buy Now”', 'press'],
    ['Log in with your phone number and OTP', 'phone'],
    ['Type your password', 'lock'],
    ['Pay with UPI', 'pay'],
    ['Solve the CAPTCHA on the page', 'shield'],
    ['At the address step, press Done here', 'done'],
    ['Enter the coupon', 'type'],
    ['Wait for the page', 'next'],
    ['Press “Buy Now Google Pay”', 'press'],
  ])('%s → %s', (text, icon) => expect(stepIcon(text)).toBe(icon));
});

describe('handoffSteps', () => {
  it('asks for the click itself on a payment site, not for a CAPTCHA that is not there', () => {
    expect(handoffSteps('dashboard.example.com is a payment, bank or CAPTCHA page', 'click', 'button "Contact support"')[0]).toBe('Press “Contact support”');
    expect(handoffSteps('hcaptcha.example.com is a payment, bank or CAPTCHA page', 'click')[0]).toBe('Solve the CAPTCHA on the page');
  });
  it('falls back to the first part of what the page called it', () =>
    expect(handoffSteps('pays', 'click', 'Pay ₹1,447 | UPI')[0]).toBe('Press “Pay ₹1,447”'));
  it('sends secret fields to the user to type', () =>
    expect(handoffSteps('a password field', 'type')).toEqual(['Click the ringed field', 'Type it in yourself: sutradhar never types passwords, card numbers or codes', 'Press Done here once it’s done']));
  it('cleans the page\'s description of a button', () =>
    expect(handoffSteps('buys', 'click', 'button "Buy Now Google Pay | Phone Pay | UPI"')[0]).toBe('Press “Buy Now Google Pay”'));
  it('always ends with pressing Done', () => expect(handoffSteps('captcha', 'click').at(-1)).toBe('Press Done here once it’s done'));
});
