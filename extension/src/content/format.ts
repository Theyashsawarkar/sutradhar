// What a page logged, as text for console_read: at most `room` characters of it. This runs inside every
// console call of every page, the user's too, so it must never walk a whole object (20,000 rows took 2 s).
export function logText(args: unknown[], room = 2000): string {
  const left = { n: room };
  return args.map((a) => {
    if (typeof a === 'string') { left.n -= a.length; return a; }
    if (a instanceof Error) return `${a.name}: ${a.message}`;
    try { return brief(a, left, 0); } catch { return String(a); }
  }).join(' ').slice(0, room);
}

function brief(v: unknown, left: { n: number }, depth: number): string {
  if (left.n <= 0) return '…';
  if (typeof v === 'string') { left.n -= v.length + 2; return JSON.stringify(v.slice(0, 2000)); }
  if (v === null || typeof v !== 'object') { left.n -= 6; return String(v); }
  if (v instanceof Date) { left.n -= 26; return JSON.stringify(v); }
  if (ArrayBuffer.isView(v)) { left.n -= 20; return `${v.constructor?.name ?? 'binary'}(${v.byteLength} bytes)`; }
  if (depth > 5) return '…';
  const out: string[] = [];
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length && out.at(-1) !== '…'; i++) { left.n--; out.push(brief(v[i], left, depth + 1)); }
    return `[${out.join(',')}]`;
  }
  for (const k in v) {
    if (!Object.prototype.hasOwnProperty.call(v, k)) continue;
    left.n -= k.length + 3;
    if (left.n <= 0) { out.push('…'); break; }
    out.push(`${JSON.stringify(k)}:${brief((v as Record<string, unknown>)[k], left, depth + 1)}`);
  }
  return `{${out.join(',')}}`;
}
