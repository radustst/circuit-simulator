/**
 * Schematic data model and conversion to a SPICE netlist.
 *
 * Coordinates are in grid units. Components carry local pin offsets that are
 * rotated in 90° steps. Connectivity is found with union-find over connection
 * points: wires join their two ends, and any pin or wire end that lies on a
 * wire segment joins that wire (a T-junction). Net labels with the same text
 * are joined as well, like in real schematic editors.
 */

export type PartType = 'R' | 'C' | 'L' | 'V' | 'I' | 'D' | 'NPN' | 'PNP' | 'OPAMP' | 'GND' | 'LABEL';

export interface Part {
  id: number;
  type: PartType;
  name: string;
  x: number;
  y: number;
  rot: number; // 0..3, quarter turns clockwise
  props: Record<string, string>;
}

export interface Wire {
  id: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export type AnalysisSettings =
  | { type: 'tran'; tstop: string; tstep: string }
  | { type: 'ac'; fstart: string; fstop: string; points: string }
  | { type: 'op' };

export interface Schematic {
  parts: Part[];
  wires: Wire[];
  analysis: AnalysisSettings;
}

export interface Point {
  x: number;
  y: number;
}

export const LOCAL_PINS: Record<PartType, Point[]> = {
  R: [{ x: -2, y: 0 }, { x: 2, y: 0 }],
  C: [{ x: -2, y: 0 }, { x: 2, y: 0 }],
  L: [{ x: -2, y: 0 }, { x: 2, y: 0 }],
  D: [{ x: -2, y: 0 }, { x: 2, y: 0 }], // anode, cathode
  V: [{ x: 0, y: -2 }, { x: 0, y: 2 }], // +, -
  I: [{ x: 0, y: -2 }, { x: 0, y: 2 }], // current flows from pin 0 through the source to pin 1
  NPN: [{ x: 1, y: -2 }, { x: -2, y: 0 }, { x: 1, y: 2 }], // C, B, E
  PNP: [{ x: 1, y: 2 }, { x: -2, y: 0 }, { x: 1, y: -2 }], // C, B, E (emitter on top)
  OPAMP: [{ x: -3, y: -1 }, { x: -3, y: 1 }, { x: 3, y: 0 }], // in-, in+, out
  GND: [{ x: 0, y: 0 }],
  LABEL: [{ x: 0, y: 0 }],
};

export const PREFIX: Record<PartType, string> = {
  R: 'R',
  C: 'C',
  L: 'L',
  V: 'V',
  I: 'I',
  D: 'D',
  NPN: 'Q',
  PNP: 'Q',
  OPAMP: 'U',
  GND: 'GND',
  LABEL: 'net',
};

export const DEFAULT_PROPS: Record<PartType, Record<string, string>> = {
  R: { value: '1k' },
  C: { value: '1u' },
  L: { value: '1m' },
  V: { wave: 'dc', dc: '5', ampl: '1', freq: '1k', offset: '0', v1: '0', v2: '5', delay: '0', rise: '1u', fall: '1u', width: '0.5m', period: '1m', ac: '1' },
  I: { wave: 'dc', dc: '1m', ampl: '1m', freq: '1k', offset: '0', v1: '0', v2: '1m', delay: '0', rise: '1u', fall: '1u', width: '0.5m', period: '1m', ac: '0' },
  D: { is: '1e-14', n: '1' },
  NPN: { bf: '100', is: '1e-15' },
  PNP: { bf: '100', is: '1e-15' },
  OPAMP: { gain: '100k' },
  GND: {},
  LABEL: {},
};

export function rotate(p: Point, rot: number): Point {
  let { x, y } = p;
  for (let i = 0; i < ((rot % 4) + 4) % 4; i++) [x, y] = [-y, x];
  return { x, y };
}

export function pinPositions(part: Part): Point[] {
  return LOCAL_PINS[part.type].map((p) => {
    const r = rotate(p, part.rot);
    return { x: part.x + r.x, y: part.y + r.y };
  });
}

const key = (p: Point) => `${p.x},${p.y}`;

/** True if p lies on the segment of w (ends included). */
export function onWire(p: Point, w: Wire): boolean {
  const cross = (w.x2 - w.x1) * (p.y - w.y1) - (w.y2 - w.y1) * (p.x - w.x1);
  if (Math.abs(cross) > 1e-9) return false;
  return (
    p.x >= Math.min(w.x1, w.x2) - 1e-9 &&
    p.x <= Math.max(w.x1, w.x2) + 1e-9 &&
    p.y >= Math.min(w.y1, w.y2) - 1e-9 &&
    p.y <= Math.max(w.y1, w.y2) + 1e-9
  );
}

class UnionFind {
  private parent = new Map<string, string>();
  find(a: string): string {
    if (!this.parent.has(a)) this.parent.set(a, a);
    let r = a;
    while (this.parent.get(r) !== r) r = this.parent.get(r)!;
    let c = a;
    while (c !== r) {
      const n = this.parent.get(c)!;
      this.parent.set(c, r);
      c = n;
    }
    return r;
  }
  union(a: string, b: string): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent.set(ra, rb);
  }
}

export interface Connectivity {
  /** Net name for each point key ("x,y") that belongs to a net. */
  netOf: (p: Point) => string | undefined;
  /** Net names for the pins of each part, by part id. */
  partNets: Map<number, string[]>;
  /** Net name for each wire, by wire id. */
  wireNets: Map<number, string>;
  /** Points where three or more connections meet (drawn as dots). */
  junctions: Point[];
}

export function connectivity(s: Schematic): Connectivity {
  const uf = new UnionFind();
  const points: (Point & { label?: boolean })[] = [];
  const degree = new Map<string, number>();
  const bump = (p: Point, n = 1) => degree.set(key(p), (degree.get(key(p)) ?? 0) + n);

  for (const w of s.wires) {
    const a = { x: w.x1, y: w.y1 };
    const b = { x: w.x2, y: w.y2 };
    uf.union(key(a), key(b));
    points.push(a, b);
    bump(a);
    bump(b);
  }
  for (const p of s.parts) {
    for (const pin of pinPositions(p)) {
      uf.find(key(pin));
      const label = p.type === 'LABEL';
      points.push({ ...pin, label });
      if (!label) bump(pin);
    }
  }
  // T-junctions: a point on the interior of a wire joins that wire.
  for (const p of points) {
    for (const w of s.wires) {
      const isEnd = (p.x === w.x1 && p.y === w.y1) || (p.x === w.x2 && p.y === w.y2);
      if (!isEnd && onWire(p, w)) {
        uf.union(key(p), key({ x: w.x1, y: w.y1 }));
        if (!p.label) bump(p, 2);
      }
    }
  }
  // Ground symbols all join net 0; labels with the same text join each other.
  const labelRoots = new Map<string, string>();
  for (const p of s.parts) {
    const pin = key(pinPositions(p)[0]);
    if (p.type === 'GND') uf.union(pin, '__gnd__');
    if (p.type === 'LABEL') {
      const name = p.name.trim();
      if (!name) continue;
      const prev = labelRoots.get(name.toLowerCase());
      if (prev) uf.union(pin, prev);
      else labelRoots.set(name.toLowerCase(), pin);
    }
  }

  // Name each net: ground wins, then the first label, then an automatic name.
  const names = new Map<string, string>();
  const gndRoot = uf.find('__gnd__');
  names.set(gndRoot, '0');
  for (const p of s.parts) {
    if (p.type !== 'LABEL' || !p.name.trim()) continue;
    const root = uf.find(key(pinPositions(p)[0]));
    if (!names.has(root)) names.set(root, sanitize(p.name.trim()));
  }
  let auto = 1;
  const nameFor = (root: string) => {
    let n = names.get(root);
    if (!n) {
      n = `n${auto++}`;
      names.set(root, n);
    }
    return n;
  };

  const partNets = new Map<number, string[]>();
  for (const p of s.parts) partNets.set(p.id, pinPositions(p).map((pin) => nameFor(uf.find(key(pin)))));
  const wireNets = new Map<number, string>();
  for (const w of s.wires) wireNets.set(w.id, nameFor(uf.find(key({ x: w.x1, y: w.y1 }))));

  const junctions: Point[] = [];
  for (const [k, d] of degree) {
    if (d >= 3) {
      const [x, y] = k.split(',').map(Number);
      junctions.push({ x, y });
    }
  }

  return {
    netOf: (p) => {
      for (const w of s.wires) if (onWire(p, w)) return wireNets.get(w.id);
      for (const part of s.parts) {
        const pins = pinPositions(part);
        const i = pins.findIndex((q) => q.x === p.x && q.y === p.y);
        if (i >= 0) return partNets.get(part.id)![i];
      }
      return undefined;
    },
    partNets,
    wireNets,
    junctions,
  };
}

function sanitize(name: string): string {
  return name.replace(/[^A-Za-z0-9_+-]/g, '_');
}

function sourceSpec(p: Record<string, string>): string {
  const ac = p.ac && parseFloat(p.ac) !== 0 ? ` AC ${p.ac}` : '';
  switch (p.wave) {
    case 'sin':
      return `SIN(${p.offset} ${p.ampl} ${p.freq})${ac}`;
    case 'pulse':
      return `PULSE(${p.v1} ${p.v2} ${p.delay} ${p.rise} ${p.fall} ${p.width} ${p.period})${ac}`;
    default:
      return `DC ${p.dc}${ac}`;
  }
}

export function analysisLine(a: AnalysisSettings): string {
  if (a.type === 'tran') return `.tran ${a.tstep} ${a.tstop}`;
  if (a.type === 'ac') return `.ac dec ${a.points} ${a.fstart} ${a.fstop}`;
  return '.op';
}

/** Default transient step: 1/1000 of the stop time, rounded to a readable SPICE value. */
export function defaultStep(tstop: number): number {
  return tstop / 1000;
}

export function toNetlist(s: Schematic, title = 'Schematic'): string {
  const conn = connectivity(s);
  const lines = [`* ${title}`];
  const models: string[] = [];
  for (const p of s.parts) {
    const n = conn.partNets.get(p.id)!;
    const pr = p.props;
    switch (p.type) {
      case 'R':
      case 'C':
      case 'L':
        lines.push(`${p.name} ${n[0]} ${n[1]} ${pr.value}`);
        break;
      case 'V':
      case 'I':
        lines.push(`${p.name} ${n[0]} ${n[1]} ${sourceSpec(pr)}`);
        break;
      case 'D':
        lines.push(`${p.name} ${n[0]} ${n[1]} D_${p.name}`);
        models.push(`.model D_${p.name} D(IS=${pr.is} N=${pr.n})`);
        break;
      case 'NPN':
      case 'PNP':
        lines.push(`${p.name} ${n[0]} ${n[1]} ${n[2]} Q_${p.name}`);
        models.push(`.model Q_${p.name} ${p.type}(IS=${pr.is} BF=${pr.bf})`);
        break;
      case 'OPAMP':
        // Ideal op-amp: a voltage-controlled voltage source with very high gain.
        lines.push(`E${p.name} ${n[2]} 0 ${n[1]} ${n[0]} ${pr.gain}`);
        break;
    }
  }
  return [...lines, ...models, analysisLine(s.analysis), '.end'].join('\n');
}

/** Picks the next free name such as R3 for a new part. */
export function nextName(s: Schematic, type: PartType): string {
  const prefix = PREFIX[type];
  if (type === 'GND') return 'GND';
  const used = new Set(s.parts.map((p) => p.name.toLowerCase()));
  for (let i = 1; ; i++) {
    const name = type === 'LABEL' ? `${prefix}${i}` : `${prefix}${i}`;
    if (!used.has(name.toLowerCase())) return name;
  }
}
