/** Zoom, pan and swipe maths of the lightbox. Coordinates are px from the stage centre. */
export interface Size {
  width: number;
  height: number;
}
export interface Point {
  x: number;
  y: number;
}
export interface ZoomView extends Point {
  scale: number;
}

export const FIT_VIEW: ZoomView = { scale: 1, x: 0, y: 0 };
export const MAX_SCALE = 5;
export const DOUBLE_TAP_SCALE = 2.5;

const SWIPE_PX = 60;
const FLICK_PX = 24;
const FLICK_SPEED = 0.5; // px per ms

/** The photo's size on screen at scale 1. */
export function fitSize(photo: Size, stage: Size): Size {
  const scale = Math.min(stage.width / photo.width, stage.height / photo.height);
  return { width: photo.width * scale, height: photo.height * scale };
}

/** Keep the zoom in range and never pan past the photo's edge. */
export function clampView(view: ZoomView, photo: Size, stage: Size): ZoomView {
  const scale = Math.min(MAX_SCALE, Math.max(1, view.scale));
  if (scale === 1) return FIT_VIEW;
  const fit = fitSize(photo, stage);
  const limit = (value: number, size: number, room: number) => {
    const max = Math.max(0, (size * scale - room) / 2);
    return Math.min(max, Math.max(-max, value));
  };
  return { scale, x: limit(view.x, fit.width, stage.width), y: limit(view.y, fit.height, stage.height) };
}

/** Zoom to `scale` while the spot under `point` stays where it is. */
export function zoomAt(view: ZoomView, point: Point, scale: number, photo: Size, stage: Size): ZoomView {
  const target = Math.min(MAX_SCALE, Math.max(1, scale));
  const ratio = target / view.scale;
  return clampView(
    { scale: target, x: point.x - (point.x - view.x) * ratio, y: point.y - (point.y - view.y) * ratio },
    photo,
    stage
  );
}

/** 1 = next photo, -1 = previous, 0 = not a sideways swipe. */
export function swipeStep(dx: number, dy: number, elapsedMs: number): -1 | 0 | 1 {
  const distance = Math.abs(dx);
  if (distance < Math.abs(dy) * 1.2) return 0;
  const isFlick = distance >= FLICK_PX && distance / Math.max(1, elapsedMs) >= FLICK_SPEED;
  if (distance < SWIPE_PX && !isFlick) return 0;
  return dx < 0 ? 1 : -1;
}

/** The outer quarters of the screen turn the page; the middle does not. */
export function tapStep(x: number, stageWidth: number): -1 | 0 | 1 {
  if (x < -stageWidth / 4) return -1;
  return x > stageWidth / 4 ? 1 : 0;
}
