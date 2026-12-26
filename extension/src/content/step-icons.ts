// A small picture for each step on the "Your turn" card, picked from what the
// step says. One line-icon set (24 px grid, 1.8 stroke), drawn in currentColor.
export type StepIcon = 'press' | 'phone' | 'lock' | 'type' | 'pay' | 'shield' | 'done' | 'next';

export const ICONS: Record<StepIcon | 'info' | 'grip' | 'check' | 'target', string> = {
  press: '<path d="M9 9l5 12 1.8-5.2L21 14z"/><path d="M7.2 2.2l.8 2.9M5.1 8l-2.9-.8M14 4.1l-2.1 2.1M6.1 11.9l-2.1 2.1"/>',
  phone: '<rect x="6" y="2" width="12" height="20" rx="3"/><path d="M11 18h2"/>',
  lock: '<rect x="4" y="11" width="16" height="10" rx="3"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  type: '<rect x="2" y="6" width="20" height="12" rx="3"/><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10"/>',
  pay: '<rect x="2" y="5" width="20" height="14" rx="3"/><path d="M2 10h20M6 15h4"/>',
  shield: '<path d="M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6z"/><path d="M9 12l2 2 4-4"/>',
  done: '<circle cx="12" cy="12" r="9"/><path d="M8 12.5l2.6 2.6L16 9.5"/>',
  next: '<circle cx="12" cy="12" r="9"/><path d="M10.5 8l4 4-4 4"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  target: '<circle cx="12" cy="12" r="3"/><circle cx="12" cy="12" r="8"/>',
  grip: '<circle cx="9" cy="6" r="1.2"/><circle cx="15" cy="6" r="1.2"/><circle cx="9" cy="12" r="1.2"/><circle cx="15" cy="12" r="1.2"/><circle cx="9" cy="18" r="1.2"/><circle cx="15" cy="18" r="1.2"/>',
};

// First match wins: "press Done" is a finish, a step that starts with "Press" is a press
// (even "Press “Google Pay”"), then money, secrets before typing.
const RULES: [RegExp, StepIcon][] = [
  [/\bdone\b|hand back|finish/i, 'done'],
  [/^(press|click|tap|choose|select|open)\b/i, 'press'],
  [/\b(pay|pays|payment|upi|card|cvv|wallet)\b/i, 'pay'],
  [/captcha|robot/i, 'shield'],
  [/password|passcode|\bpin\b/i, 'lock'],
  [/\botp\b|one-time|verification code|log ?in|sign ?in|phone number/i, 'phone'],
  [/\b(type|enter|fill|write)\b/i, 'type'],
  [/\b(press|click|tap|choose|select|open)\b/i, 'press'],
];

export function stepIcon(text: string): StepIcon {
  return RULES.find(([re]) => re.test(text))?.[1] ?? 'next';
}

export function svg(name: keyof typeof ICONS, cls = ''): string {
  const filled = name === 'grip';
  return `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true" fill="${filled ? 'currentColor' : 'none'}" stroke="${filled ? 'none' : 'currentColor'}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</svg>`;
}
