// The numbered steps on the "Your turn" card when the page makes a step the
// user's (a pay button, a password field, a CAPTCHA).
/** Handed over only because of the site it's on (risk.ts: "… is a payment, bank or CAPTCHA page"): an ordinary step there,
 *  not a payment and not a CAPTCHA, unless the site is a CAPTCHA's own. */
export const onlyTheSite = (reason: string) => { const m = /^(\S+) is a payment, bank or CAPTCHA page$/.exec(reason); return !!m && !/captcha/i.test(m[1]!); };

export function handoffSteps(reason: string, step: string, what?: string): string[] {
  // what is the page's description ('button "Buy Now | UPI"'): drop the role and quotes, keep the first part.
  const name = (what || '').replace(/^(button|link|menuitem|tab|checkbox|radio|option)\s+/i, '').replace(/["“”]/g, '')
    .split('|')[0].replace(/\s+/g, ' ').trim().slice(0, 48);
  const done = 'Press Done here once it’s done';
  if (!onlyTheSite(reason) && /captcha/i.test(reason)) return ['Solve the CAPTCHA on the page', done];
  if (!onlyTheSite(reason) && /password|card|one-time|otp/i.test(reason)) return ['Click the ringed field', 'Type it in yourself: sutradhar never types passwords, card numbers or codes', done];
  if (step === 'click') return [name ? `Press “${name}”` : 'Press the ringed button', done];
  return [`Do this ${step} yourself`, done];
}
