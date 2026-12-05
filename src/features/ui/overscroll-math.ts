// pure overscroll math shared by the scroll handler and the reacting
// elements. every function is a worklet so it runs on the ui thread.

export type OverscrollMetrics = {
  // contentOffset.y from the scroll event
  offset: number;
  contentHeight: number;
  viewportHeight: number;
  // the adjusted content insets ios applies under contentInsetAdjustmentBehavior
  // "automatic"; the scroll event only reports the unadjusted inset
  insetTop: number;
  insetBottom: number;
};

export type OverscrollDistances = { top: number; bottom: number };

// points the content is pulled past each edge; zero while inside the range
export function overscrollDistances(metrics: OverscrollMetrics): OverscrollDistances {
  'worklet';
  const minOffset = -metrics.insetTop;
  const maxOffset = Math.max(minOffset, metrics.contentHeight + metrics.insetBottom - metrics.viewportHeight);
  return {
    top: Math.max(0, minOffset - metrics.offset),
    bottom: Math.max(0, metrics.offset - maxOffset),
  };
}

// the pull distance at which an effect reaches half of its strength
export const overscrollHalfDistance = 160;

// eases a pull into 0..1: small pulls stay subtle, larger pulls keep adding
// light, and a long "rope climb" approaches but never passes full strength
export function overscrollIntensity(distance: number, halfDistance?: number): number {
  'worklet';
  if (!(distance > 0)) return 0;
  // a literal, not overscrollHalfDistance: a worklet on the ui thread does not
  // capture module constants used in default parameters
  const half = halfDistance ?? 160;
  return distance / (distance + half);
}

// extra offset for the item at `index` while the list is pulled past an
// edge, so the items spread apart a little like a stretched rope. `fromEdge`
// counts items away from the pulled edge; items further away move more.
export function overscrollSpread(intensity: number, fromEdge: number, step = 10, maxSteps = 6): number {
  'worklet';
  return intensity * step * Math.min(Math.max(fromEdge, 0), maxSteps);
}

export type AuroraMotion = {
  // fraction of the width the curtain moves sideways
  sway: number;
  // degrees the curtain leans away from the content edge
  bend: number;
  // horizontal stretch of the curtain
  breathe: number;
  // 0..1 brightness of the curtain
  flicker: number;
};

// the motion of one aurora curtain at `time` (one loop per unit). every wave
// has a whole number of cycles per loop, so the loop has no visible seam, and
// each curtain has its own phase and direction, so neighbors weave through
// each other instead of moving in step.
export function auroraMotion(time: number, index: number): AuroraMotion {
  'worklet';
  const turn = time * 2 * Math.PI;
  const phase = index * 1.7;
  const direction = index % 2 === 0 ? 1 : -1;
  const slow = 1 + (index % 2);
  const fast = 2 + (index % 3);
  return {
    sway: 0.14 * Math.sin(direction * slow * turn + phase) + 0.04 * Math.sin(fast * turn + 2 * phase),
    bend: 14 * Math.sin(fast * turn + phase),
    breathe: 1 + 0.35 * Math.sin(slow * turn + 1.3 * phase),
    flicker: 0.75 + 0.25 * Math.sin(direction * fast * turn + 0.7 * phase),
  };
}
