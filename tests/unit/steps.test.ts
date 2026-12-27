import { describe, expect, it } from 'vitest';
import { stepIcon } from '../../extension/src/content/step-icons.ts';
import { handoffSteps, handoffTitle } from '../../packages/daemon/src/steps.ts';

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
    for (const at of ['newassets.hcaptcha.com', 'challenges.cloudflare.com', 'client-api.arkoselabs.com', 'funcaptcha.com']) {
      expect(handoffSteps(`${at} is a payment, bank or CAPTCHA page`, 'click')[0]).toBe('Solve the CAPTCHA on the page');
      expect(handoffTitle(`${at} is a payment, bank or CAPTCHA page`, 'click')).toBe('Solve the CAPTCHA');
    }
    expect(handoffTitle('dashboard.example.com is a payment, bank or CAPTCHA page', 'click')).toBe('Press this yourself: it’s a payment or bank site');
    expect(handoffTitle('bank.example.com is a payment, bank or CAPTCHA page', 'type')).toBe('Type this yourself: it’s a payment or bank site');
    for (const [reason, name] of [['"pay with saved card" moves money, buys something or removes an account', 'Pay with saved card'], ['"pay by card (one-time password)" moves money, buys something or removes an account', 'Pay by card (one-time password)'], ['this form holds card or payment details', 'Continue']] as const) {
      expect(handoffTitle(reason, 'click')).toBe('Complete the payment yourself');
      expect(handoffSteps(reason, 'click', `button "${name}"`)[0]).toBe(`Press “${name}”`);
    }
    const trick = '"pay ₹499 (captcha verified)" moves money, buys something or removes an account';
    expect(handoffTitle(trick, 'click')).toBe('Complete the payment yourself');
    expect(handoffSteps(trick, 'click', 'button "Pay ₹499 (CAPTCHA verified)"')[0]).toBe('Press “Pay ₹499 (CAPTCHA verified)”');
    expect(handoffTitle('"Pay now" moves money, buys something or removes an account', 'click')).toBe('Complete the payment yourself');
    expect(handoffTitle('this field takes a password, card number or one-time code', 'type')).toBe('Fill in this field yourself');
  });
  it('falls back to the first part of what the page called it', () =>
    expect(handoffSteps('pays', 'click', 'Pay ₹1,447 | UPI')[0]).toBe('Press “Pay ₹1,447”'));
  it('sends secret fields to the user to type', () =>
    expect(handoffSteps('this field takes a password, card number or one-time code', 'type')).toEqual(['Click the ringed field', 'Type it in yourself: sutradhar never types passwords, card numbers or codes', 'Press Done here once it’s done']));
  it('cleans the page\'s description of a button', () =>
    expect(handoffSteps('buys', 'click', 'button "Buy Now Google Pay | Phone Pay | UPI"')[0]).toBe('Press “Buy Now Google Pay”'));
  it('always ends with pressing Done', () => expect(handoffSteps('captcha', 'click').at(-1)).toBe('Press Done here once it’s done'));
});
