// The numbered steps on the "Your turn" card when the page makes a step the
// user's (a pay button, a password field, a CAPTCHA).
export function handoffSteps(reason: string, step: string, label?: string, what?: string): string[] {
  // what is the page's description ('button "Buy Now | UPI"'): drop the role and quotes, keep the first part.
  const name = (label || what || '').replace(/^(button|link|menuitem|tab|checkbox|radio|option)\s+/i, '').replace(/["“”]/g, '')
    .split('|')[0].replace(/\s+/g, ' ').trim().slice(0, 48);
  const done = 'Press Done here once it’s done';
  if (/captcha/i.test(reason)) return ['Solve the CAPTCHA on the page', done];
  if (/password|card|one-time|otp/i.test(reason)) return ['Click the ringed field', 'Type it in yourself: sutradhar never types passwords, card numbers or codes', done];
  if (step === 'click') return [name ? `Press “${name}”` : 'Press the ringed button', done];
  return [`Do this ${step} yourself`, done];
}
