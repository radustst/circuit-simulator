/**
 * Netlist data model and a parser for a practical subset of SPICE syntax.
 *
 * Supported elements: R, C, L, V, I, D, Q (BJT), E (VCVS).
 * Supported sources: DC, AC, SIN(...), PULSE(...).
 * Supported directives: .op, .tran, .ac, .model, .end
 */

export interface SinSpec {
  vo: number;
  va: number;
  freq: number;
  td: number;
  theta: number;
}

export interface PulseSpec {
  v1: number;
  v2: number;
  td: number;
  tr: number;
  tf: number;
  pw: number;
  per: number;
}

export interface Source {
  dc?: number;
  acMag?: number;
  acPhase?: number; // degrees
  sin?: SinSpec;
  pulse?: PulseSpec;
}

export interface DiodeModel {
  is: number;
  n: number;
}

export interface BjtModel {
  type: 'NPN' | 'PNP';
  is: number;
  bf: number;
  br: number;
}

export type Element =
  | { kind: 'R'; name: string; nodes: [string, string]; value: number }
  | { kind: 'C'; name: string; nodes: [string, string]; value: number; ic?: number }
  | { kind: 'L'; name: string; nodes: [string, string]; value: number; ic?: number }
  | { kind: 'V'; name: string; nodes: [string, string]; src: Source }
  | { kind: 'I'; name: string; nodes: [string, string]; src: Source }
  | { kind: 'D'; name: string; nodes: [string, string]; model: DiodeModel }
  | { kind: 'Q'; name: string; nodes: [string, string, string]; model: BjtModel } // C B E
  | { kind: 'E'; name: string; nodes: [string, string, string, string]; gain: number };

export type Analysis =
  | { type: 'op' }
  | { type: 'tran'; tstep: number; tstop: number; uic: boolean }
  | { type: 'ac'; sweep: 'dec' | 'lin' | 'oct'; points: number; fstart: number; fstop: number };

export interface Netlist {
  title: string;
  elements: Element[];
  analyses: Analysis[];
}

export class NetlistError extends Error {
  constructor(message: string, public readonly line?: number) {
    super(line !== undefined ? `Line ${line}: ${message}` : message);
  }
}

const SUFFIXES: [string, number][] = [
  ['meg', 1e6],
  ['mil', 25.4e-6],
  ['t', 1e12],
  ['g', 1e9],
  ['k', 1e3],
  ['m', 1e-3],
  ['u', 1e-6],
  ['µ', 1e-6],
  ['n', 1e-9],
  ['p', 1e-12],
  ['f', 1e-15],
];

/** Parses a SPICE number such as `4.7k`, `10uF`, `1meg`, `2.2e-6`. */
export function parseValue(token: string): number {
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(.*)$/i.exec(token.trim());
  if (!m) return NaN;
  const base = parseFloat(m[1]);
  const rest = m[2].toLowerCase();
  for (const [suffix, mult] of SUFFIXES) {
    if (rest.startsWith(suffix)) return base * mult;
  }
  return base; // trailing unit letters such as "V", "Hz", "ohm" are ignored
}

/** Formats a number with an engineering suffix: 4700 -> "4.7k". */
export function formatValue(v: number, unit = '', digits = 3): string {
  if (v === 0 || !isFinite(v)) return unit ? `${v === 0 ? 0 : v} ${unit}` : `${v === 0 ? 0 : v}`;
  const table: [number, string][] = [
    [1e12, 'T'],
    [1e9, 'G'],
    [1e6, 'M'],
    [1e3, 'k'],
    [1, ''],
    [1e-3, 'm'],
    [1e-6, 'µ'],
    [1e-9, 'n'],
    [1e-12, 'p'],
    [1e-15, 'f'],
  ];
  const a = Math.abs(v);
  for (const [mult, s] of table) {
    if (a >= mult * 0.9995) {
      const scaled = v / mult;
      const n = parseFloat(scaled.toPrecision(digits)) || 0; // `|| 0` drops a negative zero
      return unit ? `${n} ${s}${unit}` : `${n}${s}`;
    }
  }
  return unit ? `${v.toExponential(digits - 1)} ${unit}` : v.toExponential(digits - 1);
}

export function isGround(node: string): boolean {
  const n = node.toLowerCase();
  return n === '0' || n === 'gnd';
}

function num(token: string | undefined, line: number, what: string): number {
  if (token === undefined) throw new NetlistError(`missing ${what}`, line);
  const v = parseValue(token);
  if (!isFinite(v)) throw new NetlistError(`"${token}" is not a number (${what})`, line);
  return v;
}

/** Splits a line into tokens, treating "(", ")", "," and "=" as separators but keeping "=" pairs. */
function tokenize(line: string): string[] {
  return line
    .replace(/[(),]/g, ' ')
    .replace(/\s*=\s*/g, '=')
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0);
}

function parseParams(tokens: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const t of tokens) {
    const [k, v] = t.split('=');
    if (v !== undefined) out[k.toLowerCase()] = parseValue(v);
  }
  return out;
}

function parseSource(tokens: string[], line: number): Source {
  const src: Source = {};
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i].toLowerCase();
    if (t === 'dc') {
      src.dc = num(tokens[i + 1], line, 'DC value');
      i += 2;
    } else if (t === 'ac') {
      src.acMag = num(tokens[i + 1], line, 'AC magnitude');
      i += 2;
      if (i < tokens.length && isFinite(parseValue(tokens[i]))) {
        src.acPhase = parseValue(tokens[i]);
        i += 1;
      }
    } else if (t === 'sin') {
      const a = tokens.slice(i + 1).map(parseValue);
      let k = 0;
      while (k < a.length && isFinite(a[k])) k++;
      if (k < 3) throw new NetlistError('SIN needs at least VO VA FREQ', line);
      src.sin = { vo: a[0], va: a[1], freq: a[2], td: k > 3 ? a[3] : 0, theta: k > 4 ? a[4] : 0 };
      i += 1 + k;
    } else if (t === 'pulse') {
      const a = tokens.slice(i + 1).map(parseValue);
      let k = 0;
      while (k < a.length && isFinite(a[k])) k++;
      if (k < 2) throw new NetlistError('PULSE needs at least V1 V2', line);
      src.pulse = {
        v1: a[0],
        v2: a[1],
        td: k > 2 ? a[2] : 0,
        tr: k > 3 ? a[3] : 0,
        tf: k > 4 ? a[4] : 0,
        pw: k > 5 ? a[5] : Infinity,
        per: k > 6 ? a[6] : Infinity,
      };
      i += 1 + k;
    } else if (isFinite(parseValue(t))) {
      src.dc = parseValue(t);
      i += 1;
    } else {
      throw new NetlistError(`unknown source keyword "${tokens[i]}"`, line);
    }
  }
  return src;
}

export function parseNetlist(text: string): Netlist {
  const rawLines = text.split(/\r?\n/);
  // Join continuation lines ("+ ...") and keep original line numbers.
  const lines: { text: string; no: number }[] = [];
  rawLines.forEach((raw, idx) => {
    const noComment = raw.replace(/;.*$/, '').replace(/\$.*$/, '');
    if (/^\s*\+/.test(noComment) && lines.length > 0) {
      lines[lines.length - 1].text += ' ' + noComment.replace(/^\s*\+/, '');
    } else {
      lines.push({ text: noComment, no: idx + 1 });
    }
  });

  const title = (lines.shift()?.text ?? '').trim();
  const models = new Map<string, { type: string; params: Record<string, number> }>();
  const pending: { tokens: string[]; no: number }[] = [];
  const analyses: Analysis[] = [];

  for (const { text: l, no } of lines) {
    const trimmed = l.trim();
    if (!trimmed || trimmed.startsWith('*')) continue;
    const tokens = tokenize(trimmed);
    const head = tokens[0].toLowerCase();
    if (head.startsWith('.')) {
      if (head === '.end') break;
      if (head === '.model') {
        if (tokens.length < 3) throw new NetlistError('.model needs a name and a type', no);
        models.set(tokens[1].toLowerCase(), {
          type: tokens[2].toUpperCase(),
          params: parseParams(tokens.slice(3)),
        });
      } else if (head === '.op') {
        analyses.push({ type: 'op' });
      } else if (head === '.tran') {
        const tstep = num(tokens[1], no, 'TSTEP');
        const tstop = num(tokens[2], no, 'TSTOP');
        if (tstop <= 0) throw new NetlistError('TSTOP must be positive', no);
        analyses.push({
          type: 'tran',
          tstep,
          tstop,
          uic: tokens.some((t) => t.toLowerCase() === 'uic'),
        });
      } else if (head === '.ac') {
        const sweep = (tokens[1] ?? '').toLowerCase();
        if (sweep !== 'dec' && sweep !== 'lin' && sweep !== 'oct')
          throw new NetlistError('.ac sweep must be DEC, OCT or LIN', no);
        analyses.push({
          type: 'ac',
          sweep,
          points: num(tokens[2], no, 'points'),
          fstart: num(tokens[3], no, 'FSTART'),
          fstop: num(tokens[4], no, 'FSTOP'),
        });
      }
      // Other directives (.options, .probe, ...) are ignored on purpose.
      continue;
    }
    pending.push({ tokens, no });
  }

  const elements: Element[] = [];
  const names = new Set<string>();
  for (const { tokens, no } of pending) {
    const name = tokens[0];
    const key = name.toLowerCase();
    if (names.has(key)) throw new NetlistError(`duplicate element name "${name}"`, no);
    names.add(key);
    const type = key[0];
    const need = (count: number) => {
      if (tokens.length < count) throw new NetlistError(`"${name}" is missing nodes or a value`, no);
    };
    const ic = () => {
      const p = parseParams(tokens.slice(4));
      return p.ic;
    };
    switch (type) {
      case 'r': {
        need(4);
        const value = num(tokens[3], no, 'resistance');
        if (value <= 0) throw new NetlistError(`"${name}" must have a positive resistance`, no);
        elements.push({ kind: 'R', name, nodes: [tokens[1], tokens[2]], value });
        break;
      }
      case 'c':
        need(4);
        elements.push({ kind: 'C', name, nodes: [tokens[1], tokens[2]], value: num(tokens[3], no, 'capacitance'), ic: ic() });
        break;
      case 'l':
        need(4);
        elements.push({ kind: 'L', name, nodes: [tokens[1], tokens[2]], value: num(tokens[3], no, 'inductance'), ic: ic() });
        break;
      case 'v':
      case 'i': {
        need(3);
        const src = parseSource(tokens.slice(3), no);
        elements.push({ kind: type === 'v' ? 'V' : 'I', name, nodes: [tokens[1], tokens[2]], src });
        break;
      }
      case 'd': {
        need(4);
        const m = models.get(tokens[3].toLowerCase());
        if (!m || m.type !== 'D') throw new NetlistError(`diode model "${tokens[3]}" not found`, no);
        elements.push({
          kind: 'D',
          name,
          nodes: [tokens[1], tokens[2]],
          model: { is: m.params.is ?? 1e-14, n: m.params.n ?? 1 },
        });
        break;
      }
      case 'q': {
        need(5);
        const m = models.get(tokens[4].toLowerCase());
        if (!m || (m.type !== 'NPN' && m.type !== 'PNP'))
          throw new NetlistError(`BJT model "${tokens[4]}" not found`, no);
        elements.push({
          kind: 'Q',
          name,
          nodes: [tokens[1], tokens[2], tokens[3]],
          model: { type: m.type, is: m.params.is ?? 1e-16, bf: m.params.bf ?? 100, br: m.params.br ?? 1 },
        });
        break;
      }
      case 'e':
        need(6);
        elements.push({
          kind: 'E',
          name,
          nodes: [tokens[1], tokens[2], tokens[3], tokens[4]],
          gain: num(tokens[5], no, 'gain'),
        });
        break;
      default:
        throw new NetlistError(`unsupported element type "${name}"`, no);
    }
  }

  if (!elements.some((e) => e.nodes.some(isGround)))
    throw new NetlistError('the circuit has no ground (node 0)');

  return { title, elements, analyses };
}
