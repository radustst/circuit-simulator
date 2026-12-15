/**
 * Oscilloscope-style plot for transient waveforms and Bode plots.
 */
import { formatValue } from '../engine/netlist';

export const CHANNEL_COLORS = ['#f4d03f', '#46d4e6', '#ee6bc4', '#7bdc6e', '#f29a4a', '#a99cff'];

const SCREEN = '#0f2629';
const GRID = 'rgba(160, 210, 214, 0.10)';
const GRID_AXIS = 'rgba(160, 210, 214, 0.28)';
const TEXT = '#86a9ad';
const TEXT_BRIGHT = '#d9ecee';

export interface TranTrace {
  label: string;
  color: string;
  y: number[];
}

export interface AcTrace {
  label: string;
  color: string;
  re: number[];
  im: number[];
}

type View =
  | { kind: 'tran'; x: number[]; traces: TranTrace[] }
  | { kind: 'ac'; x: number[]; traces: { label: string; color: string; db: number[]; ph: number[] }[] }
  | { kind: 'empty'; message: string };

function niceStep(range: number, target: number): number {
  const raw = range / target;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const r = raw / mag;
  return (r < 1.5 ? 1 : r < 3.5 ? 2 : r < 7.5 ? 5 : 10) * mag;
}

function ticks(min: number, max: number, target: number): number[] {
  const step = niceStep(max - min, target);
  const out: number[] = [];
  for (let v = Math.ceil(min / step - 1e-9) * step; v <= max + step * 1e-9; v += step) out.push(Math.abs(v) < step * 1e-9 ? 0 : v);
  return out;
}

function paddedRange(values: number[][]): [number, number] {
  let lo = Infinity;
  let hi = -Infinity;
  for (const arr of values) for (const v of arr) {
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  if (!isFinite(lo)) return [-1, 1];
  if (hi - lo < 1e-9 * Math.max(1, Math.abs(hi))) {
    const c = (hi + lo) / 2;
    const d = Math.max(Math.abs(c) * 0.1, 1e-3);
    return [c - d, c + d];
  }
  const pad = (hi - lo) * 0.08;
  return [lo - pad, hi + pad];
}

function unwrap(ph: number[]): number[] {
  const out: number[] = [];
  let offset = 0;
  ph.forEach((p, i) => {
    if (i > 0) {
      const d = p + offset - out[i - 1];
      if (d > 180) offset -= 360;
      else if (d < -180) offset += 360;
    }
    out.push(p + offset);
  });
  return out;
}

function interpAt(xs: number[], ys: number[], x: number): number {
  let lo = 0;
  let hi = xs.length - 1;
  if (x <= xs[0]) return ys[0];
  if (x >= xs[hi]) return ys[hi];
  while (hi - lo > 1) {
    const m = (lo + hi) >> 1;
    if (xs[m] <= x) lo = m;
    else hi = m;
  }
  const t = (x - xs[lo]) / (xs[hi] - xs[lo] || 1);
  return ys[lo] + t * (ys[hi] - ys[lo]);
}

export class Scope {
  private view: View = { kind: 'empty', message: '' };
  private cursorX: number | null = null; // css px
  private dpr = 1;

  constructor(private canvas: HTMLCanvasElement) {
    new ResizeObserver(() => this.resize()).observe(canvas);
    canvas.addEventListener('pointermove', (e) => {
      const r = canvas.getBoundingClientRect();
      this.cursorX = e.clientX - r.left;
      this.draw();
    });
    canvas.addEventListener('pointerleave', () => {
      this.cursorX = null;
      this.draw();
    });
    this.resize();
  }

  private resize() {
    const r = this.canvas.getBoundingClientRect();
    this.dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.max(1, Math.round(r.width * this.dpr));
    this.canvas.height = Math.max(1, Math.round(r.height * this.dpr));
    this.draw();
  }

  showTran(time: number[], traces: TranTrace[]) {
    this.view = { kind: 'tran', x: time, traces };
    this.draw();
  }

  showAc(freq: number[], traces: AcTrace[]) {
    this.view = {
      kind: 'ac',
      x: freq,
      traces: traces.map((t) => ({
        label: t.label,
        color: t.color,
        db: t.re.map((re, i) => 20 * Math.log10(Math.max(Math.hypot(re, t.im[i]), 1e-30))),
        ph: unwrap(t.re.map((re, i) => (Math.atan2(t.im[i], re) * 180) / Math.PI)),
      })),
    };
    this.draw();
  }

  showMessage(message: string) {
    this.view = { kind: 'empty', message };
    this.draw();
  }

  private draw() {
    const ctx = this.canvas.getContext('2d');
    if (!ctx) return;
    const W = this.canvas.width / this.dpr;
    const H = this.canvas.height / this.dpr;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = SCREEN;
    ctx.fillRect(0, 0, W, H);
    ctx.font = '500 11px Barlow, sans-serif';

    const v = this.view;
    if (v.kind === 'empty') {
      ctx.fillStyle = TEXT;
      ctx.font = '500 14px Barlow, sans-serif';
      ctx.textAlign = 'center';
      const lines = v.message.split('\n');
      lines.forEach((l, i) => ctx.fillText(l, W / 2, H / 2 + (i - (lines.length - 1) / 2) * 20));
      ctx.textAlign = 'left';
      return;
    }
    if (v.kind === 'tran') this.drawTran(ctx, W, H, v);
    else this.drawAc(ctx, W, H, v);
  }

  private drawTran(ctx: CanvasRenderingContext2D, W: number, H: number, v: Extract<View, { kind: 'tran' }>) {
    const box = { x: 62, y: 14, w: W - 62 - 18, h: H - 14 - 30 };
    if (box.w < 20 || box.h < 20) return;
    const t0 = v.x[0];
    const t1 = v.x[v.x.length - 1];
    const [y0, y1] = paddedRange(v.traces.map((t) => t.y));
    const sx = (t: number) => box.x + ((t - t0) / (t1 - t0 || 1)) * box.w;
    const sy = (y: number) => box.y + box.h - ((y - y0) / (y1 - y0)) * box.h;

    this.grid(ctx, box, ticks(t0, t1, Math.max(3, box.w / 90)).map((t) => [sx(t), formatValue(t, 's')]), ticks(y0, y1, Math.max(3, box.h / 40)).map((y) => [sy(y), formatValue(y, 'V')]), sy(0));

    ctx.save();
    ctx.beginPath();
    ctx.rect(box.x, box.y, box.w, box.h);
    ctx.clip();
    for (const tr of v.traces) this.trace(ctx, v.x, tr.y, tr.color, sx, sy, box.w);
    ctx.restore();

    if (this.cursorX !== null && this.cursorX >= box.x && this.cursorX <= box.x + box.w) {
      const t = t0 + ((this.cursorX - box.x) / box.w) * (t1 - t0);
      const rows = v.traces.map((tr) => ({ color: tr.color, text: `${tr.label}  ${formatValue(interpAt(v.x, tr.y, t), 'V', 4)}` }));
      this.cursor(ctx, box, this.cursorX, `t = ${formatValue(t, 's', 4)}`, rows);
      for (const tr of v.traces) {
        ctx.fillStyle = tr.color;
        ctx.beginPath();
        ctx.arc(this.cursorX, sy(interpAt(v.x, tr.y, t)), 3.5, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  private drawAc(ctx: CanvasRenderingContext2D, W: number, H: number, v: Extract<View, { kind: 'ac' }>) {
    const left = 62;
    const right = 18;
    const gap = 26;
    const total = H - 14 - 30 - gap;
    const magBox = { x: left, y: 14, w: W - left - right, h: total * 0.6 };
    const phBox = { x: left, y: 14 + magBox.h + gap, w: magBox.w, h: total * 0.4 };
    if (magBox.w < 20 || phBox.h < 20) return;
    const f0 = Math.log10(v.x[0]);
    const f1 = Math.log10(v.x[v.x.length - 1]);
    const sx = (f: number) => left + ((Math.log10(f) - f0) / (f1 - f0 || 1)) * magBox.w;

    const decades: [number, string][] = [];
    for (let d = Math.ceil(f0); d <= Math.floor(f1); d++) decades.push([sx(Math.pow(10, d)), formatValue(Math.pow(10, d), 'Hz')]);
    const minor: number[] = [];
    for (let d = Math.floor(f0); d <= Math.ceil(f1); d++) for (let k = 2; k < 10; k++) {
      const f = k * Math.pow(10, d);
      if (Math.log10(f) > f0 && Math.log10(f) < f1) minor.push(sx(f));
    }

    const [m0, m1] = paddedRange(v.traces.map((t) => t.db));
    const sym = (y: number) => magBox.y + magBox.h - ((y - m0) / (m1 - m0)) * magBox.h;
    this.grid(ctx, magBox, [], ticks(m0, m1, Math.max(3, magBox.h / 36)).map((y) => [sym(y), `${+y.toFixed(1)} dB`]), null, decades, minor);

    const [p0, p1] = paddedRange(v.traces.map((t) => t.ph));
    const syp = (y: number) => phBox.y + phBox.h - ((y - p0) / (p1 - p0)) * phBox.h;
    const phStep = (p1 - p0) > 200 ? 90 : (p1 - p0) > 90 ? 45 : niceStep(p1 - p0, 3);
    const phTicks: number[] = [];
    for (let p = Math.ceil(p0 / phStep) * phStep; p <= p1; p += phStep) phTicks.push(p);
    this.grid(ctx, phBox, decades, phTicks.map((y) => [syp(y), `${+y.toFixed(0)}°`]), null, decades, minor);


    for (const [box, key, sy] of [
      [magBox, 'db', sym],
      [phBox, 'ph', syp],
    ] as const) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(box.x, box.y, box.w, box.h);
      ctx.clip();
      for (const tr of v.traces) this.trace(ctx, v.x, tr[key], tr.color, sx, sy, box.w);
      ctx.restore();
    }

    for (const [box, text] of [
      [magBox, 'Gain'],
      [phBox, 'Phase'],
    ] as const) {
      const w = ctx.measureText(text).width + 12;
      ctx.fillStyle = 'rgba(8, 24, 26, 0.85)';
      ctx.beginPath();
      ctx.roundRect(box.x + box.w - w - 6, box.y + 5, w, 17, 3);
      ctx.fill();
      ctx.fillStyle = TEXT;
      ctx.fillText(text, box.x + box.w - w, box.y + 17);
    }

    if (this.cursorX !== null && this.cursorX >= left && this.cursorX <= left + magBox.w) {
      const lf = f0 + ((this.cursorX - left) / magBox.w) * (f1 - f0);
      const f = Math.pow(10, lf);
      const lx = v.x.map(Math.log10);
      const rows = v.traces.map((tr) => ({
        color: tr.color,
        text: `${tr.label}  ${(+interpAt(lx, tr.db, lf).toFixed(2) || 0).toFixed(2)} dB  ${(+interpAt(lx, tr.ph, lf).toFixed(1) || 0).toFixed(1)}°`,
      }));
      this.cursor(ctx, { ...magBox, h: phBox.y + phBox.h - magBox.y }, this.cursorX, `f = ${formatValue(f, 'Hz', 4)}`, rows);
    }
  }

  private grid(
    ctx: CanvasRenderingContext2D,
    box: { x: number; y: number; w: number; h: number },
    xTicks: [number, string][],
    yTicks: [number, string][],
    zeroY: number | null,
    xLines?: [number, string][],
    minorX?: number[],
  ) {
    ctx.strokeStyle = GRID;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (const x of minorX ?? []) {
      ctx.moveTo(Math.round(x) + 0.5, box.y);
      ctx.lineTo(Math.round(x) + 0.5, box.y + box.h);
    }
    ctx.globalAlpha = 0.5;
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.beginPath();
    for (const [x] of xLines ?? xTicks) {
      ctx.moveTo(Math.round(x) + 0.5, box.y);
      ctx.lineTo(Math.round(x) + 0.5, box.y + box.h);
    }
    for (const [y] of yTicks) {
      ctx.moveTo(box.x, Math.round(y) + 0.5);
      ctx.lineTo(box.x + box.w, Math.round(y) + 0.5);
    }
    ctx.stroke();
    if (zeroY !== null && zeroY > box.y && zeroY < box.y + box.h) {
      ctx.strokeStyle = GRID_AXIS;
      ctx.beginPath();
      ctx.moveTo(box.x, Math.round(zeroY) + 0.5);
      ctx.lineTo(box.x + box.w, Math.round(zeroY) + 0.5);
      ctx.stroke();
    }
    ctx.strokeStyle = GRID_AXIS;
    ctx.strokeRect(box.x + 0.5, box.y + 0.5, box.w - 1, box.h - 1);

    ctx.fillStyle = TEXT;
    ctx.textAlign = 'right';
    for (const [y, label] of yTicks) ctx.fillText(label, box.x - 8, y + 4);
    ctx.textAlign = 'center';
    for (const [x, label] of xTicks) ctx.fillText(label, x, box.y + box.h + 17);
    ctx.textAlign = 'left';
  }

  private trace(
    ctx: CanvasRenderingContext2D,
    xs: number[],
    ys: number[],
    color: string,
    sx: (x: number) => number,
    sy: (y: number) => number,
    width: number,
  ) {
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.7;
    ctx.shadowColor = color;
    ctx.shadowBlur = 6;
    ctx.beginPath();
    const n = xs.length;
    if (n > width * 10) {
      // Min/max per pixel column keeps fast edges visible on long runs.
      let col = -1;
      let lo = 0;
      let hi = 0;
      let first = true;
      const flush = () => {
        if (col < 0) return;
        if (first) {
          ctx.moveTo(col, sy(lo));
          first = false;
        } else ctx.lineTo(col, sy(lo));
        ctx.lineTo(col, sy(hi));
      };
      for (let i = 0; i < n; i++) {
        const c = Math.round(sx(xs[i]));
        if (c !== col) {
          flush();
          col = c;
          lo = hi = ys[i];
        } else {
          lo = Math.min(lo, ys[i]);
          hi = Math.max(hi, ys[i]);
        }
      }
      flush();
    } else {
      for (let i = 0; i < n; i++) {
        if (i === 0) ctx.moveTo(sx(xs[i]), sy(ys[i]));
        else ctx.lineTo(sx(xs[i]), sy(ys[i]));
      }
    }
    ctx.stroke();
    ctx.shadowBlur = 0;
  }

  private cursor(
    ctx: CanvasRenderingContext2D,
    box: { x: number; y: number; w: number; h: number },
    x: number,
    head: string,
    rows: { color: string; text: string }[],
  ) {
    ctx.strokeStyle = 'rgba(217, 236, 238, 0.45)';
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(Math.round(x) + 0.5, box.y);
    ctx.lineTo(Math.round(x) + 0.5, box.y + box.h);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.font = '500 12px Barlow, sans-serif';
    const widths = [head, ...rows.map((r) => r.text)].map((t) => ctx.measureText(t).width);
    const bw = Math.max(...widths) + 20;
    const bh = 22 + rows.length * 17;
    let bx = x + 12;
    if (bx + bw > box.x + box.w) bx = x - 12 - bw;
    const by = box.y + 8;
    ctx.fillStyle = 'rgba(8, 24, 26, 0.88)';
    ctx.strokeStyle = GRID_AXIS;
    ctx.beginPath();
    ctx.roundRect(bx, by, bw, bh, 4);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = TEXT_BRIGHT;
    ctx.fillText(head, bx + 10, by + 17);
    rows.forEach((r, i) => {
      ctx.fillStyle = r.color;
      ctx.fillText(r.text, bx + 10, by + 17 + (i + 1) * 17);
    });
  }
}
