/**
 * Schematic symbols drawn on a 2D canvas, IEC style (rectangular resistors).
 * Each drawing works in grid units around the part's origin; the caller sets
 * up translation, rotation and scale.
 */
import type { Part, PartType } from './schematic';
import { formatValue, parseValue } from '../engine/netlist';

type Ctx = CanvasRenderingContext2D;

function line(ctx: Ctx, ...pts: [number, number][]) {
  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
  ctx.stroke();
}

function arrowHead(ctx: Ctx, x1: number, y1: number, x2: number, y2: number, size = 0.45) {
  const a = Math.atan2(y2 - y1, x2 - x1);
  ctx.beginPath();
  ctx.moveTo(x2, y2);
  ctx.lineTo(x2 - size * Math.cos(a - 0.45), y2 - size * Math.sin(a - 0.45));
  ctx.lineTo(x2 - size * Math.cos(a + 0.45), y2 - size * Math.sin(a + 0.45));
  ctx.closePath();
  ctx.fill();
}

export function drawSymbol(ctx: Ctx, part: Pick<Part, 'type' | 'props'>): void {
  switch (part.type) {
    case 'R':
      line(ctx, [-2, 0], [-1.2, 0]);
      line(ctx, [1.2, 0], [2, 0]);
      ctx.strokeRect(-1.2, -0.45, 2.4, 0.9);
      break;
    case 'C':
      line(ctx, [-2, 0], [-0.25, 0]);
      line(ctx, [0.25, 0], [2, 0]);
      line(ctx, [-0.25, -0.8], [-0.25, 0.8]);
      line(ctx, [0.25, -0.8], [0.25, 0.8]);
      break;
    case 'L': {
      line(ctx, [-2, 0], [-1.2, 0]);
      line(ctx, [1.2, 0], [2, 0]);
      ctx.beginPath();
      for (let k = 0; k < 4; k++) {
        const cx = -1.2 + 0.3 + k * 0.6;
        ctx.moveTo(cx - 0.3, 0);
        ctx.arc(cx, 0, 0.3, Math.PI, 0);
      }
      ctx.stroke();
      break;
    }
    case 'D':
      line(ctx, [-2, 0], [-0.55, 0]);
      line(ctx, [0.55, 0], [2, 0]);
      ctx.beginPath();
      ctx.moveTo(-0.55, -0.6);
      ctx.lineTo(0.55, 0);
      ctx.lineTo(-0.55, 0.6);
      ctx.closePath();
      ctx.stroke();
      line(ctx, [0.55, -0.6], [0.55, 0.6]);
      break;
    case 'V':
    case 'I': {
      line(ctx, [0, -2], [0, -1]);
      line(ctx, [0, 1], [0, 2]);
      ctx.beginPath();
      ctx.arc(0, 0, 1, 0, Math.PI * 2);
      ctx.stroke();
      if (part.type === 'I') {
        line(ctx, [0, -0.6], [0, 0.45]);
        arrowHead(ctx, 0, -0.6, 0, 0.65, 0.35);
        break;
      }
      const wave = part.props.wave;
      if (wave === 'sin') {
        ctx.beginPath();
        for (let k = 0; k <= 24; k++) {
          const x = -0.6 + (1.2 * k) / 24;
          const y = -0.35 * Math.sin((2 * Math.PI * k) / 24);
          if (k === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
      } else if (wave === 'pulse') {
        line(ctx, [-0.6, 0.3], [-0.3, 0.3], [-0.3, -0.3], [0.15, -0.3], [0.15, 0.3], [0.6, 0.3]);
      } else {
        line(ctx, [-0.25, -0.45], [0.25, -0.45]);
        line(ctx, [0, -0.7], [0, -0.2]);
        line(ctx, [-0.25, 0.45], [0.25, 0.45]);
      }
      // polarity mark outside the circle
      line(ctx, [0.55, -1.55], [0.95, -1.55]);
      line(ctx, [0.75, -1.75], [0.75, -1.35]);
      break;
    }
    case 'NPN':
    case 'PNP': {
      const npn = part.type === 'NPN';
      ctx.beginPath();
      ctx.arc(0.25, 0, 1.4, 0, Math.PI * 2);
      ctx.stroke();
      line(ctx, [-2, 0], [-0.45, 0]);
      ctx.save();
      ctx.lineWidth *= 2;
      line(ctx, [-0.45, -0.8], [-0.45, 0.8]);
      ctx.restore();
      // upper and lower legs
      line(ctx, [-0.45, -0.35], [1, -1.1], [1, -2]);
      line(ctx, [-0.45, 0.35], [1, 1.1], [1, 2]);
      if (npn) arrowHead(ctx, -0.45, 0.35, 0.75, 0.97); // emitter (bottom), arrow out
      else arrowHead(ctx, 1, -1.1, -0.2, -0.48); // emitter (top), arrow in
      break;
    }
    case 'OPAMP':
      ctx.beginPath();
      ctx.moveTo(-2, -2.2);
      ctx.lineTo(2.1, 0);
      ctx.lineTo(-2, 2.2);
      ctx.closePath();
      ctx.stroke();
      line(ctx, [-3, -1], [-2, -1]);
      line(ctx, [-3, 1], [-2, 1]);
      line(ctx, [2.1, 0], [3, 0]);
      line(ctx, [-1.6, -1], [-1.0, -1]);
      line(ctx, [-1.6, 1], [-1.0, 1]);
      line(ctx, [-1.3, 0.7], [-1.3, 1.3]);
      break;
    case 'GND':
      line(ctx, [0, 0], [0, 0.6]);
      line(ctx, [-0.7, 0.6], [0.7, 0.6]);
      line(ctx, [-0.45, 0.9], [0.45, 0.9]);
      line(ctx, [-0.2, 1.2], [0.2, 1.2]);
      break;
    case 'LABEL':
      break;
  }
}

/** Local bounding box used for hit testing: [x0, y0, x1, y1]. */
export const BOUNDS: Record<PartType, [number, number, number, number]> = {
  R: [-2, -0.8, 2, 0.8],
  C: [-2, -0.9, 2, 0.9],
  L: [-2, -0.6, 2, 0.6],
  D: [-2, -0.8, 2, 0.8],
  V: [-1.1, -2, 1.1, 2],
  I: [-1.1, -2, 1.1, 2],
  NPN: [-2, -2, 1.7, 2],
  PNP: [-2, -2, 1.7, 2],
  OPAMP: [-3, -2.3, 3, 2.3],
  GND: [-0.8, -0.2, 0.8, 1.3],
  LABEL: [-0.4, -1.6, 3, 0.3],
};

const UNIT: Partial<Record<PartType, string>> = { R: 'Ω', C: 'F', L: 'H' };

function fmt(v: string, unit: string): string {
  const n = parseValue(v);
  return isFinite(n) ? formatValue(n, unit) : `${v}${unit}`;
}

/** Short human-readable value printed next to a part. */
export function valueText(part: Part): string {
  const p = part.props;
  switch (part.type) {
    case 'R':
    case 'C':
    case 'L':
      return fmt(p.value, UNIT[part.type]!);
    case 'V':
    case 'I': {
      const u = part.type === 'V' ? 'V' : 'A';
      if (p.wave === 'sin') return `${fmt(p.ampl, u)} ${fmt(p.freq, 'Hz')} sine`;
      if (p.wave === 'pulse') return `${fmt(p.v1, u)} to ${fmt(p.v2, u)} pulse`;
      return fmt(p.dc, u);
    }
    case 'NPN':
    case 'PNP':
      return `β ${p.bf}`;
    case 'OPAMP':
      return '';
    default:
      return '';
  }
}
