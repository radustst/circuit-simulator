/**
 * Canvas schematic editor: placing, moving, rotating and wiring parts,
 * panning and zooming, undo and redo.
 */
import {
  connectivity,
  DEFAULT_PROPS,
  nextName,
  onWire,
  pinPositions,
  rotate,
  type Part,
  type PartType,
  type Point,
  type Schematic,
  type Wire,
} from './schematic';
import { BOUNDS, drawSymbol, valueText } from './symbols';
import { formatValue } from '../engine/netlist';

export type Tool = 'select' | 'wire' | PartType;
export type Selection = { kind: 'part'; id: number } | { kind: 'wire'; id: number } | null;

export const COLORS = {
  paper: '#e4eaec',
  grid: '#b9c6cc',
  gridMajor: '#9fb0b8',
  ink: '#1b2b3a',
  inkSoft: '#5a6b78',
  accent: '#1d5bd6',
  accentSoft: 'rgba(29, 91, 214, 0.18)',
  warn: '#c2410c',
};

/** Undoable document store. */
export class Store {
  private undoStack: string[] = [];
  private redoStack: string[] = [];
  private listeners: (() => void)[] = [];
  private idCounter = 1;

  constructor(public doc: Schematic) {
    this.resetIds();
  }

  private resetIds() {
    this.idCounter = 1 + Math.max(0, ...this.doc.parts.map((p) => p.id), ...this.doc.wires.map((w) => w.id));
  }

  newId(): number {
    return this.idCounter++;
  }

  onChange(fn: () => void) {
    this.listeners.push(fn);
  }

  emit() {
    this.listeners.forEach((f) => f());
  }

  snapshot(): string {
    return JSON.stringify(this.doc);
  }

  /** Records `before` as an undo step (call after a change made in place). */
  pushUndo(before: string) {
    if (before === this.snapshot()) return;
    this.undoStack.push(before);
    if (this.undoStack.length > 200) this.undoStack.shift();
    this.redoStack = [];
  }

  mutate(fn: (doc: Schematic) => void) {
    const before = this.snapshot();
    fn(this.doc);
    this.pushUndo(before);
    this.emit();
  }

  replace(doc: Schematic, undoable = true) {
    if (undoable) this.pushUndo(this.snapshot());
    else {
      this.undoStack = [];
      this.redoStack = [];
    }
    this.doc = doc;
    this.resetIds();
    this.emit();
  }

  undo() {
    const prev = this.undoStack.pop();
    if (!prev) return;
    this.redoStack.push(this.snapshot());
    this.doc = JSON.parse(prev);
    this.resetIds();
    this.emit();
  }

  redo() {
    const next = this.redoStack.pop();
    if (!next) return;
    this.undoStack.push(this.snapshot());
    this.doc = JSON.parse(next);
    this.resetIds();
    this.emit();
  }

  get canUndo() {
    return this.undoStack.length > 0;
  }
  get canRedo() {
    return this.redoStack.length > 0;
  }
}

interface DragState {
  kind: 'part' | 'pan';
  startX: number;
  startY: number;
  before?: string;
  partId?: number;
  origin?: Point;
  attached?: { wire: Wire; end: 1 | 2; pin: number; far: Point; horizontal: boolean; elbow: Wire }[];
  viewX?: number;
  viewY?: number;
  moved: boolean;
}

export class Editor {
  tool: Tool = 'select';
  selection: Selection = null;
  /** Colour per net name, for nets shown on the scope. */
  netColors = new Map<string, string>();
  /** DC operating point voltages per net, shown when hovering a wire. */
  dcVoltages: Record<string, number> | null = null;

  private zoom = 22;
  private viewX = 0; // screen px of grid origin
  private viewY = 0;
  private ghostRot = 0;
  private mouse: Point = { x: 0, y: 0 }; // grid units, snapped
  private mouseRaw: Point = { x: 0, y: 0 }; // grid units, unsnapped
  private inside = false;
  private drag: DragState | null = null;
  private wirePath: Point[] = [];
  private lastClick = 0;
  private lastClickAt: Point | null = null;
  private dpr = 1;

  onSelect: (sel: Selection) => void = () => {};
  onToolChange: (tool: Tool) => void = () => {};
  onEditRequest: (partId: number) => void = () => {};

  constructor(private canvas: HTMLCanvasElement, private store: Store) {
    const ro = new ResizeObserver(() => this.resize());
    ro.observe(canvas);
    canvas.addEventListener('pointerdown', (e) => this.pointerDown(e));
    canvas.addEventListener('pointermove', (e) => this.pointerMove(e));
    canvas.addEventListener('pointerup', (e) => this.pointerUp(e));
    canvas.addEventListener('pointerleave', () => {
      this.inside = false;
      this.render();
    });
    canvas.addEventListener('wheel', (e) => this.wheel(e), { passive: false });
    canvas.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (this.tool === 'wire' && this.wirePath.length) this.wirePath = [];
      else this.setTool('select');
      this.render();
    });
    store.onChange(() => {
      if (this.selection?.kind === 'part' && !store.doc.parts.some((p) => p.id === this.selection!.id)) this.select(null);
      if (this.selection?.kind === 'wire' && !store.doc.wires.some((w) => w.id === this.selection!.id)) this.select(null);
      this.render();
    });
    this.resize();
  }

  // ------------------------------------------------------------- view

  private resize() {
    const r = this.canvas.getBoundingClientRect();
    this.dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.max(1, Math.round(r.width * this.dpr));
    this.canvas.height = Math.max(1, Math.round(r.height * this.dpr));
    this.render();
  }

  /** Centres and scales the view on the whole drawing. */
  fit() {
    const pts: Point[] = [];
    for (const p of this.store.doc.parts) {
      const b = BOUNDS[p.type];
      [
        { x: b[0], y: b[1] },
        { x: b[2], y: b[3] },
      ].forEach((c) => {
        const r = rotate(c, p.rot);
        pts.push({ x: p.x + r.x, y: p.y + r.y });
      });
    }
    for (const w of this.store.doc.wires) pts.push({ x: w.x1, y: w.y1 }, { x: w.x2, y: w.y2 });
    const r = this.canvas.getBoundingClientRect();
    if (!pts.length || r.width === 0) {
      this.zoom = 22;
      this.viewX = r.width / 2;
      this.viewY = r.height / 2;
      this.render();
      return;
    }
    const x0 = Math.min(...pts.map((p) => p.x)) - 3;
    const x1 = Math.max(...pts.map((p) => p.x)) + 4;
    const y0 = Math.min(...pts.map((p) => p.y)) - 3;
    const y1 = Math.max(...pts.map((p) => p.y)) + 3;
    this.zoom = Math.max(10, Math.min(34, Math.min(r.width / (x1 - x0), r.height / (y1 - y0))));
    this.viewX = r.width / 2 - ((x0 + x1) / 2) * this.zoom;
    this.viewY = r.height / 2 - ((y0 + y1) / 2) * this.zoom;
    this.render();
  }

  private toGrid(e: PointerEvent | WheelEvent): Point {
    const r = this.canvas.getBoundingClientRect();
    return { x: (e.clientX - r.left - this.viewX) / this.zoom, y: (e.clientY - r.top - this.viewY) / this.zoom };
  }

  private wheel(e: WheelEvent) {
    e.preventDefault();
    const r = this.canvas.getBoundingClientRect();
    const sx = e.clientX - r.left;
    const sy = e.clientY - r.top;
    const g = this.toGrid(e);
    const factor = Math.exp(-e.deltaY * 0.0015);
    this.zoom = Math.max(6, Math.min(60, this.zoom * factor));
    this.viewX = sx - g.x * this.zoom;
    this.viewY = sy - g.y * this.zoom;
    this.render();
  }

  // -------------------------------------------------------- selection

  select(sel: Selection) {
    this.selection = sel;
    this.onSelect(sel);
    this.render();
  }

  setTool(tool: Tool) {
    this.tool = tool;
    this.wirePath = [];
    this.ghostRot = tool === 'V' || tool === 'I' ? 0 : 0;
    this.canvas.style.cursor = tool === 'select' ? 'default' : 'crosshair';
    this.onToolChange(tool);
    this.render();
  }

  private hitPart(p: Point): Part | undefined {
    const parts = this.store.doc.parts;
    for (let i = parts.length - 1; i >= 0; i--) {
      const part = parts[i];
      const local = rotate({ x: p.x - part.x, y: p.y - part.y }, 4 - part.rot);
      let b = BOUNDS[part.type];
      if (part.type === 'LABEL') b = [b[0], b[1], 0.6 + part.name.length * 0.55, b[3]];
      if (local.x >= b[0] && local.x <= b[2] && local.y >= b[1] && local.y <= b[3]) return part;
    }
    return undefined;
  }

  private hitWire(p: Point): Wire | undefined {
    const tol = 6 / this.zoom;
    for (const w of this.store.doc.wires) {
      const dx = w.x2 - w.x1;
      const dy = w.y2 - w.y1;
      const len2 = dx * dx + dy * dy || 1;
      const t = Math.max(0, Math.min(1, ((p.x - w.x1) * dx + (p.y - w.y1) * dy) / len2));
      const d = Math.hypot(p.x - (w.x1 + t * dx), p.y - (w.y1 + t * dy));
      if (d < tol) return w;
    }
    return undefined;
  }

  /** True if p is a pin or lies on a wire (a place a new wire can end). */
  private isConnection(p: Point): boolean {
    if (this.store.doc.wires.some((w) => onWire(p, w))) return true;
    return this.store.doc.parts.some((part) => pinPositions(part).some((q) => q.x === p.x && q.y === p.y));
  }

  // ---------------------------------------------------------- pointer

  private pointerDown(e: PointerEvent) {
    // Keep focus where it is (for example in a field the editor just focused).
    e.preventDefault();
    (document.activeElement as HTMLElement | null)?.blur?.();
    this.canvas.setPointerCapture(e.pointerId);
    const raw = this.toGrid(e);
    const snap = { x: Math.round(raw.x), y: Math.round(raw.y) };
    this.mouse = snap;
    const now = performance.now();
    const isDouble = now - this.lastClick < 350 && this.lastClickAt?.x === snap.x && this.lastClickAt?.y === snap.y;
    this.lastClick = now;
    this.lastClickAt = snap;

    if (e.button === 1 || (e.button === 0 && e.shiftKey && this.tool === 'select')) {
      this.startPan(e);
      return;
    }
    if (e.button !== 0) return;

    if (this.tool === 'wire') {
      this.wireClick(snap, isDouble);
      return;
    }
    if (this.tool !== 'select') {
      this.placePart(this.tool, snap);
      return;
    }
    const part = this.hitPart(raw);
    if (part) {
      if (isDouble) {
        this.onEditRequest(part.id);
        return;
      }
      this.select({ kind: 'part', id: part.id });
      const pins = pinPositions(part);
      // Wires ending on a pin follow the part. Each gets a zero-length "elbow"
      // segment so it can stay horizontal or vertical while the part moves.
      const attached: NonNullable<DragState['attached']> = [];
      const before = this.store.snapshot();
      for (const w of [...this.store.doc.wires]) {
        pins.forEach((pin, i) => {
          const end = w.x1 === pin.x && w.y1 === pin.y ? 1 : w.x2 === pin.x && w.y2 === pin.y ? 2 : 0;
          if (!end) return;
          const far = end === 1 ? { x: w.x2, y: w.y2 } : { x: w.x1, y: w.y1 };
          if (pins.some((q) => q.x === far.x && q.y === far.y)) return;
          const elbow: Wire = { id: this.store.newId(), x1: pin.x, y1: pin.y, x2: pin.x, y2: pin.y };
          this.store.doc.wires.push(elbow);
          attached.push({ wire: w, end, pin: i, far, horizontal: Math.abs(w.x2 - w.x1) >= Math.abs(w.y2 - w.y1), elbow });
        });
      }
      this.drag = {
        kind: 'part',
        startX: raw.x,
        startY: raw.y,
        before,
        partId: part.id,
        origin: { x: part.x, y: part.y },
        attached,
        moved: false,
      };
      return;
    }
    const wire = this.hitWire(raw);
    if (wire) {
      this.select({ kind: 'wire', id: wire.id });
      return;
    }
    this.select(null);
    this.startPan(e);
  }

  private startPan(e: PointerEvent) {
    const r = this.canvas.getBoundingClientRect();
    this.drag = {
      kind: 'pan',
      startX: e.clientX - r.left,
      startY: e.clientY - r.top,
      viewX: this.viewX,
      viewY: this.viewY,
      moved: false,
    };
    this.canvas.style.cursor = 'grabbing';
  }

  private pointerMove(e: PointerEvent) {
    this.inside = true;
    const raw = this.toGrid(e);
    this.mouseRaw = raw;
    this.mouse = { x: Math.round(raw.x), y: Math.round(raw.y) };
    const d = this.drag;
    if (d?.kind === 'pan') {
      const r = this.canvas.getBoundingClientRect();
      this.viewX = d.viewX! + (e.clientX - r.left - d.startX);
      this.viewY = d.viewY! + (e.clientY - r.top - d.startY);
      d.moved = true;
    } else if (d?.kind === 'part') {
      const part = this.store.doc.parts.find((p) => p.id === d.partId);
      if (part) {
        const nx = d.origin!.x + Math.round(raw.x - d.startX);
        const ny = d.origin!.y + Math.round(raw.y - d.startY);
        if (nx !== part.x || ny !== part.y) {
          part.x = nx;
          part.y = ny;
          d.moved = true;
          const pins = pinPositions(part);
          for (const a of d.attached!) {
            const pin = pins[a.pin];
            const corner = a.horizontal ? { x: pin.x, y: a.far.y } : { x: a.far.x, y: pin.y };
            if (a.end === 1) {
              a.wire.x1 = corner.x;
              a.wire.y1 = corner.y;
            } else {
              a.wire.x2 = corner.x;
              a.wire.y2 = corner.y;
            }
            Object.assign(a.elbow, { x1: corner.x, y1: corner.y, x2: pin.x, y2: pin.y });
          }
        }
      }
    }
    this.render();
  }

  private pointerUp(e: PointerEvent) {
    const d = this.drag;
    this.drag = null;
    if (this.canvas.hasPointerCapture(e.pointerId)) this.canvas.releasePointerCapture(e.pointerId);
    if (d?.kind === 'part') {
      // Drop wires that collapsed to a single point (including unused elbows).
      this.store.doc.wires = this.store.doc.wires.filter((w) => w.x1 !== w.x2 || w.y1 !== w.y2);
      if (d.moved) {
        this.store.pushUndo(d.before!);
        this.store.emit();
      }
    }
    this.canvas.style.cursor = this.tool === 'select' ? 'default' : 'crosshair';
  }

  // ----------------------------------------------------------- editing

  private placePart(type: PartType, at: Point) {
    let id = 0;
    this.store.mutate((doc) => {
      id = this.store.newId();
      doc.parts.push({ id, type, name: nextName(doc, type), x: at.x, y: at.y, rot: this.ghostRot, props: { ...DEFAULT_PROPS[type] } });
    });
    this.setTool('select');
    this.select({ kind: 'part', id });
    // A new label is only useful once named, so jump straight to its name field.
    if (type === 'LABEL') this.onEditRequest(id);
  }

  /** L-shaped route from a to b: horizontal first, then vertical. */
  private route(a: Point, b: Point): Point[] {
    if (a.x === b.x || a.y === b.y) return [a, b];
    return [a, { x: b.x, y: a.y }, b];
  }

  private wireClick(p: Point, isDouble: boolean) {
    if (!this.wirePath.length) {
      this.wirePath = [p];
      this.render();
      return;
    }
    const last = this.wirePath[this.wirePath.length - 1];
    if (isDouble || (p.x === last.x && p.y === last.y)) {
      this.wirePath = [];
      this.render();
      return;
    }
    const pts = this.route(last, p);
    const endsOnConnection = this.isConnection(p);
    this.store.mutate((doc) => {
      for (let i = 1; i < pts.length; i++) {
        doc.wires.push({ id: this.store.newId(), x1: pts[i - 1].x, y1: pts[i - 1].y, x2: pts[i].x, y2: pts[i].y });
      }
    });
    this.wirePath = endsOnConnection ? [] : [p];
    this.render();
  }

  rotateSelection() {
    if (this.tool !== 'select' && this.tool !== 'wire') {
      this.ghostRot = (this.ghostRot + 1) % 4;
      this.render();
      return;
    }
    if (this.selection?.kind !== 'part') return;
    const id = this.selection.id;
    this.store.mutate((doc) => {
      const p = doc.parts.find((q) => q.id === id);
      if (p) p.rot = (p.rot + 1) % 4;
    });
  }

  deleteSelection() {
    const sel = this.selection;
    if (!sel) return;
    this.store.mutate((doc) => {
      if (sel.kind === 'part') doc.parts = doc.parts.filter((p) => p.id !== sel.id);
      else doc.wires = doc.wires.filter((w) => w.id !== sel.id);
    });
    this.select(null);
  }

  cancel() {
    if (this.wirePath.length) this.wirePath = [];
    else if (this.tool !== 'select') this.setTool('select');
    else this.select(null);
    this.render();
  }

  // ----------------------------------------------------------- drawing

  render() {
    const ctx = this.canvas.getContext('2d');
    if (!ctx) return;
    const W = this.canvas.width / this.dpr;
    const H = this.canvas.height / this.dpr;
    const z = this.zoom;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = COLORS.paper;
    ctx.fillRect(0, 0, W, H);

    // Grid dots
    if (z >= 9) {
      const gx0 = Math.floor(-this.viewX / z);
      const gy0 = Math.floor(-this.viewY / z);
      const gx1 = Math.ceil((W - this.viewX) / z);
      const gy1 = Math.ceil((H - this.viewY) / z);
      for (let gx = gx0; gx <= gx1; gx++) {
        for (let gy = gy0; gy <= gy1; gy++) {
          const major = gx % 5 === 0 && gy % 5 === 0;
          ctx.fillStyle = major ? COLORS.gridMajor : COLORS.grid;
          const s = major ? 2 : 1.4;
          ctx.fillRect(this.viewX + gx * z - s / 2, this.viewY + gy * z - s / 2, s, s);
        }
      }
    }

    const doc = this.store.doc;
    const conn = connectivity(doc);
    const hoverNet = this.inside && this.tool === 'select' && !this.drag ? conn.netOf(this.mouse) ?? (this.hitWire(this.mouseRaw) ? conn.wireNets.get(this.hitWire(this.mouseRaw)!.id) : undefined) : undefined;

    ctx.save();
    ctx.translate(this.viewX, this.viewY);
    ctx.scale(z, z);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    // Net highlight under hovered net
    if (hoverNet) {
      ctx.strokeStyle = COLORS.accentSoft;
      ctx.lineWidth = 9 / z;
      for (const w of doc.wires) {
        if (conn.wireNets.get(w.id) !== hoverNet) continue;
        ctx.beginPath();
        ctx.moveTo(w.x1, w.y1);
        ctx.lineTo(w.x2, w.y2);
        ctx.stroke();
      }
    }

    // Wires
    for (const w of doc.wires) {
      const sel = this.selection?.kind === 'wire' && this.selection.id === w.id;
      ctx.strokeStyle = sel ? COLORS.accent : COLORS.ink;
      ctx.lineWidth = (sel ? 3 : 2) / z;
      ctx.beginPath();
      ctx.moveTo(w.x1, w.y1);
      ctx.lineTo(w.x2, w.y2);
      ctx.stroke();
    }
    ctx.fillStyle = COLORS.ink;
    for (const j of conn.junctions) {
      ctx.beginPath();
      ctx.arc(j.x, j.y, 4 / z, 0, Math.PI * 2);
      ctx.fill();
    }

    // Count connections per net to flag unconnected pins.
    const netCount = new Map<string, number>();
    for (const nets of conn.partNets.values()) for (const n of nets) netCount.set(n, (netCount.get(n) ?? 0) + 1);
    for (const n of conn.wireNets.values()) netCount.set(n, (netCount.get(n) ?? 0) + 1);

    // Parts
    for (const p of doc.parts) {
      const sel = this.selection?.kind === 'part' && this.selection.id === p.id;
      this.drawPart(ctx, p, sel ? COLORS.accent : COLORS.ink, 1);
      if (p.type !== 'LABEL') {
        const nets = conn.partNets.get(p.id)!;
        pinPositions(p).forEach((pin, i) => {
          if ((netCount.get(nets[i]) ?? 0) <= 1 && p.type !== 'GND') {
            ctx.strokeStyle = COLORS.warn;
            ctx.lineWidth = 1.5 / z;
            ctx.beginPath();
            ctx.arc(pin.x, pin.y, 3.5 / z, 0, Math.PI * 2);
            ctx.stroke();
          }
        });
      }
    }

    // Placement ghost
    if (this.inside && this.tool !== 'select' && this.tool !== 'wire') {
      const ghost: Part = {
        id: -1,
        type: this.tool,
        name: this.tool === 'LABEL' ? 'net' : nextName(doc, this.tool),
        x: this.mouse.x,
        y: this.mouse.y,
        rot: this.ghostRot,
        props: { ...DEFAULT_PROPS[this.tool] },
      };
      this.drawPart(ctx, ghost, COLORS.accent, 0.55);
    }

    // Wire preview
    if (this.tool === 'wire' && this.inside) {
      ctx.fillStyle = COLORS.accent;
      ctx.beginPath();
      ctx.arc(this.mouse.x, this.mouse.y, 3 / z, 0, Math.PI * 2);
      ctx.fill();
      if (this.wirePath.length) {
        const last = this.wirePath[this.wirePath.length - 1];
        const pts = this.route(last, this.mouse);
        ctx.strokeStyle = COLORS.accent;
        ctx.lineWidth = 2 / z;
        ctx.setLineDash([4 / z, 3 / z]);
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        pts.slice(1).forEach((q) => ctx.lineTo(q.x, q.y));
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }
    ctx.restore();

    // Hover read-out for the net under the cursor
    if (hoverNet) {
      const v = this.dcVoltages?.[hoverNet];
      const name = hoverNet === '0' ? 'ground' : hoverNet;
      const text = v !== undefined ? `${name}: ${formatValue(v, 'V', 4)} at DC` : name;
      ctx.font = '500 12px Barlow, sans-serif';
      const tw = ctx.measureText(text).width;
      let x = this.viewX + this.mouseRaw.x * z + 14;
      let y = this.viewY + this.mouseRaw.y * z - 14;
      x = Math.min(x, W - tw - 16);
      y = Math.max(y, 22);
      ctx.fillStyle = COLORS.ink;
      ctx.beginPath();
      ctx.roundRect(x - 6, y - 15, tw + 12, 21, 3);
      ctx.fill();
      ctx.fillStyle = '#f3f6f7';
      ctx.fillText(text, x, y);
    }

    if (!doc.parts.length && !doc.wires.length) {
      ctx.fillStyle = COLORS.inkSoft;
      ctx.font = '500 15px Barlow, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Pick a part on the left, then click here to place it.', W / 2, H / 2 - 8);
      ctx.font = '400 13px Barlow, sans-serif';
      ctx.fillText('Or open one of the example circuits above.', W / 2, H / 2 + 14);
      ctx.textAlign = 'left';
    }
  }

  private drawPart(ctx: CanvasRenderingContext2D, p: Part, color: string, alpha: number) {
    const z = this.zoom;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = 2 / z;

    if (p.type === 'LABEL') {
      const fill = this.netColors.get(p.name.trim().toLowerCase());
      ctx.beginPath();
      ctx.arc(p.x, p.y, 3 / z, 0, Math.PI * 2);
      ctx.fill();
      ctx.font = `600 ${0.62}px Barlow, sans-serif`;
      const tw = ctx.measureText(p.name).width;
      const x0 = p.x - 0.2;
      const y0 = p.y - 1.45;
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
      ctx.lineTo(p.x, y0 + 0.95);
      ctx.lineWidth = 1.2 / z;
      ctx.stroke();
      ctx.beginPath();
      ctx.roundRect(x0, y0, tw + 0.5, 0.95, 0.12);
      ctx.fillStyle = fill ?? COLORS.paper;
      ctx.fill();
      ctx.lineWidth = 1.5 / z;
      ctx.strokeStyle = fill ? '#0e1f22' : color;
      ctx.stroke();
      ctx.fillStyle = fill ? '#0e1f22' : color;
      ctx.fillText(p.name, x0 + 0.25, y0 + 0.7);
      ctx.restore();
      return;
    }

    ctx.save();
    ctx.translate(p.x, p.y);
    ctx.rotate((p.rot * Math.PI) / 2);
    drawSymbol(ctx, p);
    ctx.restore();

    if (p.type === 'OPAMP') {
      ctx.font = `600 ${0.66}px Barlow, sans-serif`;
      ctx.textAlign = 'center';
      const top = rotate({ x: 0, y: -2.2 }, p.rot);
      const bottomish = Math.min(top.y, rotate({ x: 0, y: 2.2 }, p.rot).y, rotate({ x: 2.1, y: 0 }, p.rot).y, rotate({ x: -2, y: 0 }, p.rot).y);
      ctx.fillText(p.name, p.x, p.y + bottomish - 0.5);
      ctx.textAlign = 'left';
    } else if (p.type !== 'GND') {
      const vertical = ['V', 'I'].includes(p.type) ? p.rot % 2 === 0 : ['NPN', 'PNP', 'OPAMP'].includes(p.type) ? true : p.rot % 2 === 1;
      const val = valueText(p);
      ctx.font = `600 ${0.66}px Barlow, sans-serif`;
      if (vertical) {
        const b = BOUNDS[p.type];
        const corners = [rotate({ x: b[0], y: b[1] }, p.rot), rotate({ x: b[2], y: b[3] }, p.rot)];
        const right = Math.max(corners[0].x, corners[1].x) + 0.45;
        ctx.textAlign = 'left';
        ctx.fillText(p.name, p.x + right, p.y - (val ? 0.15 : -0.25));
        ctx.font = `400 ${0.62}px Barlow, sans-serif`;
        if (val) ctx.fillText(val, p.x + right, p.y + 0.65);
      } else {
        ctx.textAlign = 'center';
        ctx.fillText(p.name, p.x, p.y - 1.05);
        ctx.font = `400 ${0.62}px Barlow, sans-serif`;
        if (val) ctx.fillText(val, p.x, p.y + 1.6);
      }
      ctx.textAlign = 'left';
    }
    ctx.restore();
  }
}
