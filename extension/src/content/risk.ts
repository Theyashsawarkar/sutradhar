// Is this step something the agent may do, something the user must approve,
// or something only the user may do (pay, type a password, solve a CAPTCHA)?
// Checked in the page for every step, whatever the agent asked for.

import { around, closestAround, deepQueryAll, describe, isSecretField, looksClickable, nameOf, roleOf, SECRET_HINT, shadowOf, wordsOf } from './dom.ts';

export interface RiskConfig {
  /** Hosts where every action is the user's (payment gateways, banks). */
  handoffHosts: string[];
  /** Button/link names that mean money moves or an account goes. */
  handoffWords: string;
  /** Button/link names that publish, send or delete: the user says yes first. */
  approveWords: string;
}

export const DEFAULT_RISK: RiskConfig = {
  handoffHosts: [
    'razorpay.com', 'api.razorpay.com', 'checkout.stripe.com', 'js.stripe.com', 'paypal.com', 'payu.in', 'secure.payu.in',
    'ccavenue.com', 'billdesk.com', 'paytm.com', 'securegw.paytm.in', 'phonepe.com', 'mercury.phonepe.com', 'cashfree.com',
    'juspay.in', 'checkout.com', 'adyen.com', 'braintreegateway.com', 'klarna.com', 'pay.google.com', 'payments.google.com',
    'onlinesbi.sbi', 'netbanking.hdfcbank.com', 'hdfcbank.com', 'icicibank.com', 'axisbank.com', 'kotak.com', 'pnbindia.in',
    'bankofbaroda.in', 'yesbank.in', 'idfcfirstbank.com', 'indusind.com', 'recaptcha.net', 'hcaptcha.com',
    'challenges.cloudflare.com', 'arkoselabs.com', 'funcaptcha.com',
  ],
  handoffWords: String.raw`\b(pay(?![ -]?(slip|stub|roll|rise)s?\b)( now| securely)?|buy( now)?|place (your )?order|complete (purchase|order|payment)|confirm (payment|purchase|order|and pay)|proceed to pay(ment)?|make payment|purchase|checkout|transfer( money| funds)?|send money|withdraw|donate|subscribe( now)?|start (free )?trial|upgrade( now)?|delete (my |your )?account|close (my |your )?account|deactivate account|i'?m not a robot|verify you are human)\b`,
  approveWords: String.raw`\b(send|publish|post|tweet|reply( all)?|comment|delete|remove|discard|archive|merge|deploy|submit (application|review)|apply( now)?|accept|agree|sign up|register|unsubscribe|book( now)?|reserve|confirm|share|invite|cancel (order|subscription|booking))\b`,
};

export interface Risk { level: 'none' | 'approve' | 'handoff'; reason?: string; what?: string }

function hostMatches(host: string, list: string[]) {
  return list.some((h) => host === h || host.endsWith('.' + h));
}

/** Risk of the page as a whole (a payment gateway, a bank, a CAPTCHA frame). */
export function pageRisk(cfg: RiskConfig): Risk {
  if (hostMatches(location.hostname, cfg.handoffHosts)) return { level: 'handoff', reason: `${location.hostname} is a payment, bank or CAPTCHA page` };
  return { level: 'none' };
}

export function stepRisk(kind: string, el: Element | undefined, cfg: RiskConfig): Risk {
  const passive = kind === 'scroll' || kind === 'wait' || kind === 'hover' || kind === 'move' || kind === 'focus';
  const page = pageRisk(cfg);
  if (page.level !== 'none' && !passive) return { ...page, what: el ? describe(el) : undefined };
  if (!el || passive) return { level: 'none' };
  const what = describe(el);

  if (kind === 'type' || kind === 'fill' || kind === 'clear' || kind === 'press') {
    if (isSecretField(el)) return { level: 'handoff', reason: 'this field takes a password, card number or one-time code', what };
  }
  if (kind === 'upload') return { level: 'none', what };

  if (kind === 'click' || kind === 'check' || kind === 'select' || kind === 'press' || kind === 'drag') {
    let found: Risk = { level: 'none', what };
    const things = pressedThings(el);
    // A component's own button may have no words: then its host's label is what the user is told it is.
    if (things.length && !things.some((x) => wordsOf(x.target).names.length)) for (let host = (el.getRootNode() as ShadowRoot).host; host; host = (host.getRootNode() as ShadowRoot).host) {
      const label = host.getAttribute('aria-label') ?? '';
      if (saysSo(label, 'control', cfg.handoffWords)) return { level: 'handoff', reason: `"${label.slice(0, 60)}" moves money, buys something or removes an account`, what: describe(host) };
      if (label) break;
    }
    for (const { target, how } of things) {
      const what = describe(target);   // the button, whichever part of it was hit
      // Both what a screen reader is told and what is shown: a label may say one and mean the other.
      const words = wordsOf(target), names = words.names.map((n) => n.toLowerCase());
      // As a whole by the rule for what it is, and any part of it that says nothing else ("… Place order").
      const pays = names.find((n) => saysSo(n, how, cfg.handoffWords)) ?? words.parts.find((n) => saysSo(n, 'text', cfg.handoffWords));
      if (pays) return { level: 'handoff', reason: `"${pays.slice(0, 60)}" moves money, buys something or removes an account`, what };
      // A submit inside a form holding card/OTP fields with something in them.
      const form = (target as HTMLButtonElement).form ?? closestAround(target, 'form');
      if (form && isSubmit(target) && formHasPayment(form)) return { level: 'handoff', reason: 'this form holds card or payment details', what };
      const sends = kind === 'click' && how !== 'text' && names.find((n) => saysSo(n, how, cfg.approveWords));
      if (sends) found = { level: 'approve', reason: `"${sends.slice(0, 60)}" sends, publishes or deletes something`, what };
      // A label presses its control, whatever the label says.
      const control = target.localName === 'label' ? (target as HTMLLabelElement).control : null;
      if (control && control !== el && !control.contains(el)) {
        const r = stepRisk(kind, control, cfg);
        if (r.level === 'handoff') return r;
        if (found.level === 'none' && r.level !== 'none') found = r;
      }
    }
    return found;
  }
  return { level: 'none', what };
}

/** What a key is about to do: write, press what has the focus, (Enter in a field) submit its form, or (arrows, End) move a slider. */
export type KeyKind = 'text' | 'space' | 'enter' | 'move';

/** Risk of a key arriving at `el`. Enter in a form's field presses its submit button, so that is what's judged. */
export function keyRisk(key: KeyKind, el: Element | undefined, cfg: RiskConfig): Risk {
  if (key === 'move') return el?.matches('input[type=range], [role~=slider]') ? stepRisk('click', el, cfg) : { level: 'none' };
  if (!el) return pageRisk(cfg);
  const writes = stepRisk('type', el, cfg);
  if (writes.level === 'handoff' || key === 'text') return writes;
  const input = el as HTMLInputElement;
  const pressed = el.localName === 'input' && ['button', 'submit', 'reset', 'image', 'checkbox', 'radio', 'file'].includes(input.type);
  const field = !pressed && (/^(input|textarea|select)$/.test(el.localName) || (el as HTMLElement).isContentEditable);
  if (key === 'space') return field ? writes : stepRisk('click', el, cfg);
  if (!field) return stepRisk('click', el, cfg);
  if (el.localName === 'textarea' || (el as HTMLElement).isContentEditable || !input.form) return writes;
  const form = input.form;
  const button = [...Array.from(form.elements), ...Array.from(form.querySelectorAll('input[type=image]'))].find(isSubmit);
  if (button) return stepRisk('click', button, cfg);
  return formHasPayment(form) ? { level: 'handoff', reason: 'this form holds card or payment details', what: describe(el) } : writes;
}

/** Things that are pressed. (Not a text field or a drop-down: a click there only opens it.) */
const CONTROL = 'button, a[href], area[href], [role~=button], [role~=link], [role~=menuitem], [role~=menuitemradio], [role~=menuitemcheckbox], [role~=option], [role~=tab], [role~=switch], [role~=checkbox], [role~=radio], [role~=treeitem], [role~=slider], input[type=range], input[type=submit], input[type=button], input[type=reset], input[type=image], input[type=checkbox], input[type=radio], summary, label';

/** How sure it is that something is a button: a real control; a link, which may hold a whole teaser; built to be clicked; or only text, whose handler can't be seen. */
export type How = 'control' | 'link' | 'clickable' | 'text';

/** All that a press on `el` may work: the control around it, a clickable thing inside that, else the text itself. */
function pressedThings(el: Element): { target: Element; how: How }[] {
  // Using a field or a drop-down presses nothing, whatever its label says.
  if (/^(select|textarea|optgroup)$/.test(el.localName) || (el.localName === 'input' && !el.matches(CONTROL))) return [];
  const control = closestAround(el, CONTROL), out: { target: Element; how: How }[] = control ? [{ target: control, how: control.matches('a[href], area[href], [role~=link]') ? 'link' : 'control' }] : [];
  // What's in a button presses that as well. (Except a card with role=button around a button or link that says what it does
  // itself, "Details": the card's text isn't its. A box to tick or an option, or a bare "₹500", still presses the card.)
  const own = control?.matches('button, a[href], [role~=button], [role~=link], input[type=submit], input[type=button], input[type=image], summary, label') && /\p{L}/u.test(wordsOf(control).names.join(''));
  const over = control && around(control), outer = over && closestAround(over, own ? 'button' : 'button, [role~=button]');
  if (outer) out.push({ target: outer, how: 'control' });
  for (let e: Element | null = el, i = 0, seen = false; e && e !== document.body && e !== control && i < 15; e = around(e), i++) {
    // An <a> without an address, a <shop-button>: buttons by name only. They are judged as well as the first
    // thing built to be clicked, and neither ends the search: each may sit in the other.
    const named = /^a$|(^|-)(button|link)$/.test(e.localName) || (e === el && /button|link/.test(e.localName)), built: boolean = !seen && looksClickable(e);
    if (named || built) out.push({ target: e, how: named ? 'link' : 'clickable' });
    seen ||= built;
  }
  // A component's text is its own, but drawn in a slot, perhaps inside a button in there: that button is pressed too. One
  // without slots draws its own button.
  const root = shadowOf(el), slots = Array.from(root?.querySelectorAll('slot') ?? []).slice(0, 8);
  const inners = slots.length ? slots.map((x) => closestAround(x, CONTROL)) : Array.from(root?.querySelectorAll(CONTROL) ?? []).slice(0, 3);
  for (const inner of inners) if (inner && !out.some((x) => x.target === inner)) out.push({ target: inner, how: 'control' });
  const words = !control && !/^(select|textarea|input|h[1-6]|html|body)$/.test(el.localName) && !(el as HTMLElement).isContentEditable && roleOf(el) !== 'heading';
  // (More than a label's worth of text is no button, and reading a whole page of it takes time.)
  if (words && (el.textContent?.length ?? 0) <= 200 && !out.some((x) => x.target === el)) out.push({ target: el, how: 'text' });
  return out;
}

/**
 * Does this name say what `words` say? A real control: anywhere in it. A link as well, when it isn't a whole teaser. Something built to be clicked may be a whole
 * card of text: only when it's short, or begins or ends so ("Pay ₹1,447 with UPI, card or net banking"). Mere text: only when it
 * says nothing else ("Pay now", "Pay ₹1,447"), for "Buy milk" is a thing on a list.
 */
const ENTRY = 'purchase|transfer|withdraw|checkout|upgrade|donate|subscribe|buy';

export function saysSo(name: string, how: How, words: string): boolean {
  const n = name.replace(/\s+/g, ' ').trim().toLowerCase(), says = (pattern: string) => new RegExp(pattern, 'iu').test(n);
  const begins = `^[^\\p{L}]*(?:${words})`, ends = '[^\\p{L}]*$';
  if (how === 'control') return new RegExp(words, 'iu').test(n.slice(0, 120));
  // Short: anywhere in it ("Confirm transfer"). That a short row of a statement gets a card too costs less than a transfer nobody saw.
  if (how !== 'text' && n.length <= (how === 'link' ? 60 : 40)) return says(words);
  if (how === 'link') return says(begins) || says(`(?:${words})${ends}`);
  // A word that names an entry as often as a deed counts at the start, not at the end or alone (a row that says "Transfer").
  const deed = `(?!(?:${ENTRY})(?!\\p{L})(?! *(?:now|money|funds)\\b))(?:${words})`;
  if (how === 'text') return says(`^[^\\p{L}]*(?:${deed})${ends}`);
  return says(begins) || says(`(?:${deed})${ends}`);
}

function isSubmit(el: Element) {
  const t = (el as HTMLInputElement).type;
  return (el.localName === 'button' && (!t || t === 'submit')) || (el.localName === 'input' && (t === 'submit' || t === 'image'));
}

function formHasPayment(form: Element) {
  for (const f of deepQueryAll(form, 'input') as HTMLInputElement[]) {
    const ac = (f.getAttribute('autocomplete') ?? '').toLowerCase();
    if (ac.startsWith('cc-')) return true;
    const hint = [f.name, f.id, f.getAttribute('placeholder'), f.getAttribute('aria-label'), nameOf(f)].join(' ').toLowerCase();
    if (/card|cvv|cvc|expiry|exp ?date|upi|iban|ifsc|account ?number|routing/.test(hint) && SECRET_HINT.test(hint)) return true;
  }
  return false;
}
