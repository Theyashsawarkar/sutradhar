// The numbered steps on the "Your turn" card when the page makes a step the
// user's (a pay button, a password field, a CAPTCHA).
/** The site, when a step is handed over only because of where it is (risk.ts: "… is a payment, bank or CAPTCHA page"): an
 *  ordinary step there, not a payment, and a CAPTCHA only on a CAPTCHA's own site. (Never by the page's words, which other
 *  reasons quote: "Pay ₹499 (CAPTCHA verified)" is a payment.) */
const site = (reason: string) => /^(\S+) is a payment, bank or CAPTCHA page$/.exec(reason)?.[1];
/** Known by our own sentence (risk.ts), not by the page's words: a button "Pay with saved card" is no field to click. */
const FIELD = /^this field takes /;
const CAPTCHA_SITE = /captcha|(^|\.)(challenges\.cloudflare|arkoselabs)\.com$/i;

/** "Press this yourself", "Type this yourself". */
const yourself = (step: string) => `${{ click: 'Press this', type: 'Type this', fill: 'Fill this in' }[step] ?? `Do this ${step}`} yourself`;

export function handoffTitle(reason: string, step: string) {
  const at = site(reason);
  if (at && CAPTCHA_SITE.test(at)) return 'Solve the CAPTCHA';
  if (at) return `${yourself(step)}: it’s a payment or bank site`;
  if (FIELD.test(reason)) return 'Fill in this field yourself';
  if (/payment|bank|money|buys|order/i.test(reason)) return 'Complete the payment yourself';
  if (/account/i.test(reason)) return 'Confirm this account change yourself';
  return yourself(step);
}

export function handoffSteps(reason: string, step: string, what?: string): string[] {
  // what is the page's description ('button "Buy Now | UPI"'): drop the role and quotes, keep the first part.
  const name = (what || '').replace(/^(button|link|menuitem|tab|checkbox|radio|option)\s+/i, '').replace(/["“”]/g, '')
    .split('|')[0].replace(/\s+/g, ' ').trim().slice(0, 48);
  const done = 'Press Done here once it’s done';
  const at = site(reason);
  if (at && CAPTCHA_SITE.test(at)) return ['Solve the CAPTCHA on the page', done];
  if (FIELD.test(reason)) return ['Click the ringed field', 'Type it in yourself: sutradhar never types passwords, card numbers or codes', done];
  if (step === 'click') return [name ? `Press “${name}”` : 'Press the ringed button', done];
  return [yourself(step), done];
}
