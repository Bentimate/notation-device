// Replays the engine's DrawData onto a canvas 2D context. Mirrors
// third_party/musescore/src/framework/draw/utils/drawdatapaint.cpp (Qt-style painter semantics).
// Pure: touches nothing but the ctx it is given.
import type { BrushData, DataBlock, ItemData, PageData, PenData, StateData, TextData } from './types';

const K = 1000;   // JSON stores coordinates, transform entries and dash lengths as value * 1000

// Qt enums (drawtypes.h)
const NO_PEN = 0, DASH = 2, DOT = 3, DASH_DOT = 4, DASH_DOT_DOT = 5, CUSTOM_DASH = 6;
const NO_BRUSH = 0;
const MOVE_TO = 0, LINE_TO = 1, CURVE_TO = 2, CURVE_TO_DATA = 3;
const MODE_STROKE = 0, MODE_FILL = 1, MODE_STROKE_AND_FILL = 2;
const POLY_ODD_EVEN = 0, POLY_WINDING = 1, POLY_POLYLINE = 3;
const ALIGN_RIGHT = 0x2, ALIGN_HCENTER = 0x4, ALIGN_BOTTOM = 0x40, ALIGN_VCENTER = 0x80;
/** Canvas em size in engraving units = pointSize * 5 (1/1200 in per unit, 1 pt = 1/72 in -> 16.67; MuseScore's
 *  painter divides by the 3.333 DPI ratio it uses for page fonts, verified: Leland 66.14 -> 330.7 units). */
const EM_PER_POINT = 5;

export interface DrawOptions { /** canvas pixels cut off at the left and at the top */ left?: number; top?: number; /** Everything in this colour, but not what is white or can't be seen. */ colour?: string;
  /** Called once per skipped feature kind ("pixmap"), so callers can log. */
  onSkip?: (what: string) => void;
}

/** CSS color from Qt-ish "#RRGGBB" or "#AARRGGBB". */
export function cssColor(c: string): string {
  if (c.length === 9 && c[0] === '#') {
    const a = parseInt(c.slice(1, 3), 16) / 255;
    return `rgba(${parseInt(c.slice(3, 5), 16)},${parseInt(c.slice(5, 7), 16)},${parseInt(c.slice(7, 9), 16)},${a})`;
  }
  return c || '#000000';
}

export function cssFont(f: StateData['font']): string | null {
  if (!f.family || !(f.pointSize > 0)) return null;
  const weight = f.weight >= 63 ? 700 : 400;   // Qt 50 normal, 75 bold
  const family = f.family.replace(/["\\]/g, '');
  return `${f.italic ? 'italic ' : ''}${weight} ${+(f.pointSize * EM_PER_POINT).toFixed(3)}px "${family}"`;
}

function dashFor(pen: PenData): number[] {
  const w = pen.width > 0 ? pen.width : 1;
  let d: number[];
  switch (pen.style) {
    case DASH: d = [4, 2]; break;
    case DOT: d = [1, 2]; break;
    case DASH_DOT: d = [4, 2, 1, 2]; break;
    case DASH_DOT_DOT: d = [4, 2, 1, 2, 1, 2]; break;
    case CUSTOM_DASH: d = pen.dashPattern.map((v) => v / K); break;
    default: return [];
  }
  if (!d.length) return [];
  return d.map((v) => v * w);   // Qt dash lengths are in pen widths
}

const unseen = (c: string) => /^#(00[0-9a-f]{6}|(ff)?ffffff)$/i.test(c);
const ink = (c: string, opt: DrawOptions) => (opt.colour && !unseen(c) ? opt.colour : cssColor(c));

function applyPen(ctx: CanvasRenderingContext2D, pen: PenData, opt: DrawOptions) {
  ctx.strokeStyle = ink(pen.color, opt);
  ctx.lineWidth = pen.width > 0 ? pen.width : 1;   // Qt: width 0 = cosmetic 1px; ours is in page units
  ctx.lineCap = pen.capStyle === 0x20 ? 'round' : pen.capStyle === 0x10 ? 'square' : 'butt';
  ctx.lineJoin = pen.joinStyle === 0x80 ? 'round' : pen.joinStyle === 0x40 ? 'bevel' : 'miter';
  ctx.miterLimit = 2;   // Qt default
  ctx.setLineDash(dashFor(pen));
}

function applyBrush(ctx: CanvasRenderingContext2D, brush: BrushData, opt: DrawOptions) {
  ctx.fillStyle = ink(brush.color, opt);
}

function buildPath(els: [number, number, number][]): Path2D {
  const p = new Path2D();
  for (let i = 0; i < els.length; i++) {
    const [t, x, y] = els[i]!;
    if (t === MOVE_TO) p.moveTo(x / K, y / K);
    else if (t === LINE_TO) p.lineTo(x / K, y / K);
    else if (t === CURVE_TO) {
      const c2 = els[i + 1], e = els[i + 2];
      if (c2 && e && c2[0] === CURVE_TO_DATA && e[0] === CURVE_TO_DATA) {
        p.bezierCurveTo(x / K, y / K, c2[1] / K, c2[2] / K, e[1] / K, e[2] / K);
        i += 2;
      }
    }
    // stray CURVE_TO_DATA elements are consumed above
  }
  return p;
}

function drawText(ctx: CanvasRenderingContext2D, t: TextData) {
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  if (t.point) {
    ctx.fillText(t.text, t.point[0] / K, t.point[1] / K);
    return;
  }
  if (!t.rect) return;
  const [rx, ry, rw, rh] = t.rect.map((v) => v / K) as [number, number, number, number];
  const f = t.flags;
  let x = rx;
  if (f & ALIGN_HCENTER) { ctx.textAlign = 'center'; x = rx + rw / 2; }
  else if (f & ALIGN_RIGHT) { ctx.textAlign = 'right'; x = rx + rw; }
  let y = ry;
  if (f & ALIGN_VCENTER) { ctx.textBaseline = 'middle'; y = ry + rh / 2; }
  else if (f & ALIGN_BOTTOM) { ctx.textBaseline = 'bottom'; y = ry + rh; }
  else { ctx.textBaseline = 'top'; y = ry; }   // ALIGN_TOP, also Qt's behaviour with no vertical flag
  ctx.fillText(t.text, x, y);
}

function drawBlock(ctx: CanvasRenderingContext2D, d: DataBlock, states: Record<string, StateData>,
                   s: number, opt: DrawOptions) {
  const st = states[String(d.state)];
  if (!st) return;
  const tr = st.transform;
  // Qt QTransform row-vector: x' = m11 x + m21 y + dx. Canvas matrix (a b c d e f): a=m11 b=m12 c=m21 d=m22 e=m31 f=m32.
  // Composed with the uniform page scale s (scale * M).
  const k = s / K;
  ctx.setTransform(tr[0]! * k, tr[1]! * k, tr[3]! * k, tr[4]! * k, tr[6]! * k - (opt.left ?? 0), tr[7]! * k - (opt.top ?? 0));
  ctx.imageSmoothingEnabled = st.isAntialiasing;
  const font = cssFont(st.font);
  if (font) ctx.font = font;

  for (const p of d.paths ?? []) {
    const path = buildPath(p.path.elements);
    const rule = p.path.fillRule === 1 ? 'nonzero' : 'evenodd';
    if ((p.mode === MODE_FILL || p.mode === MODE_STROKE_AND_FILL) && p.brush.style !== NO_BRUSH) {
      applyBrush(ctx, p.brush, opt);
      ctx.fill(path, rule);
    }
    if ((p.mode === MODE_STROKE || p.mode === MODE_STROKE_AND_FILL) && p.pen.style !== NO_PEN) {
      applyPen(ctx, p.pen, opt);
      ctx.stroke(path);
    }
  }

  for (const pg of d.polygons ?? []) {
    if (!pg.polygon.length) continue;
    const path = new Path2D();
    pg.polygon.forEach(([x, y], i) => (i ? path.lineTo(x / K, y / K) : path.moveTo(x / K, y / K)));
    if (pg.mode === POLY_POLYLINE) {
      if (st.pen.style !== NO_PEN) { applyPen(ctx, st.pen, opt); ctx.stroke(path); }
    } else {
      path.closePath();
      if (st.brush.style !== NO_BRUSH) {
        applyBrush(ctx, st.brush, opt);
        ctx.fill(path, pg.mode === POLY_WINDING ? 'nonzero' : pg.mode === POLY_ODD_EVEN ? 'evenodd' : 'nonzero');
      }
      if (st.pen.style !== NO_PEN) { applyPen(ctx, st.pen, opt); ctx.stroke(path); }
    }
  }

  if (d.texts?.length) {
    // Qt draws text with the pen color.
    ctx.fillStyle = ink(st.pen.color, opt);
    for (const t of d.texts) {
      if (!font) { opt.onSkip?.('text without font'); continue; }
      drawText(ctx, t);
    }
  }

  if (d.pixmaps?.length) opt.onSkip?.('pixmap');
}

function drawItem(ctx: CanvasRenderingContext2D, item: ItemData, states: Record<string, StateData>,
                  s: number, opt: DrawOptions) {
  for (const d of item.datas) drawBlock(ctx, d, states, s, opt);
  for (const ch of item.children) drawItem(ctx, ch, states, s, opt);
}

/** Draws a whole page, or in the continuous view the strip that begins at `left`. `scale` = canvas pixels per engraving unit (include devicePixelRatio). */
export function drawPage(ctx: CanvasRenderingContext2D, page: PageData, scale: number, opt: DrawOptions = {}): void {
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  drawItem(ctx, page.draw.item, page.draw.states, scale, opt);
  ctx.restore();
}

/** One sign over the page, in `colour`; what `left` and `top` cut off is outside the canvas. */
export function drawSign(ctx: CanvasRenderingContext2D, draw: PageData['draw'], scale: number, opt: DrawOptions): void {
  drawItem(ctx, draw.item, draw.states, scale, opt);
}
