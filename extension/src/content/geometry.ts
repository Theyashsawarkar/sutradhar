// Where the overlay's card goes and how its arrow reaches the element to press.
// Pure maths on viewport rectangles, so it can be tested without a page.
export type Pos = { x: number; y: number };
export type Box = { left: number; top: number; width: number; height: number };

/** Keeps a box inside the viewport, with a margin, wherever the user drops it. */
export function clampPos(p: Pos, size: { w: number; h: number }, view: { w: number; h: number }, margin = 8): Pos {
  return {
    x: Math.max(margin, Math.min(p.x, view.w - size.w - margin)),
    y: Math.max(margin, Math.min(p.y, view.h - size.h - margin)),
  };
}

const r = Math.round;

/** A curved arrow from the card's edge to just outside the target: the curve and its head. */
export function arrowPath(c: Box, t: Box): { line: string; head: string } {
  const tx = t.left + t.width / 2, ty = t.top + t.height / 2;
  const right = c.left + c.width, bottom = c.top + c.height;
  let s: Pos, c1: Pos, c2: Pos, e: Pos;
  if (tx >= right || tx <= c.left) {
    // The target is beside the card: leave from the side, arrive at the target's near side.
    const toRight = tx >= right;
    s = { x: toRight ? right + 6 : c.left - 6, y: Math.min(Math.max(ty, c.top + 28), bottom - 28) };
    e = { x: toRight ? t.left - 12 : t.left + t.width + 12, y: ty };
    const mx = (s.x + e.x) / 2;
    c1 = { x: mx, y: s.y }; c2 = { x: mx, y: e.y };
  } else {
    // Above or below: leave from the top or bottom edge.
    const down = ty > bottom;
    s = { x: Math.min(Math.max(tx, c.left + 28), right - 28), y: down ? bottom + 6 : c.top - 6 };
    e = { x: tx, y: down ? t.top - 12 : t.top + t.height + 12 };
    const my = (s.y + e.y) / 2;
    c1 = { x: s.x, y: my }; c2 = { x: e.x, y: my };
  }
  // The head: two short strokes back along the curve's last direction.
  const a = Math.atan2(e.y - c2.y, e.x - c2.x), k = 9;
  const wing = (d: number) => `${r(e.x - k * Math.cos(a + d))},${r(e.y - k * Math.sin(a + d))}`;
  return {
    line: `M${r(s.x)},${r(s.y)} C${r(c1.x)},${r(c1.y)} ${r(c2.x)},${r(c2.y)} ${r(e.x)},${r(e.y)}`,
    head: `M${wing(0.5)} L${r(e.x)},${r(e.y)} L${wing(-0.5)}`,
  };
}

/**
 * If the card would cover the target, the first corner where it doesn't
 * (bottom left, top left, top right, bottom right); null when it's clear already.
 */
export function spotAwayFrom(card: Box, t: Box, view: { w: number; h: number }, margin = 16): Pos | null {
  const hits = (b: Box) => b.left < t.left + t.width + margin && b.left + b.width > t.left - margin
    && b.top < t.top + t.height + margin && b.top + b.height > t.top - margin;
  if (!hits(card)) return null;
  const corners: Pos[] = [
    { x: margin, y: view.h - card.height - margin }, { x: margin, y: margin },
    { x: view.w - card.width - margin, y: margin }, { x: view.w - card.width - margin, y: view.h - card.height - margin },
  ];
  return corners.find((p) => !hits({ left: p.x, top: p.y, width: card.width, height: card.height })) ?? null;
}
