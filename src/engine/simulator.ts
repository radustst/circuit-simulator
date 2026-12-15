/**
 * Modified Nodal Analysis (MNA) circuit simulator.
 *
 * Unknown vector x = [node voltages (ground excluded) | branch currents].
 * Branch currents exist for voltage sources, inductors and VCVS elements.
 *
 * Analyses:
 *  - DC operating point: Newton-Raphson with SPICE-style junction limiting,
 *    falling back to gmin stepping and then source stepping.
 *  - Transient: trapezoidal integration (backward Euler on the first step and
 *    after every source breakpoint), with step halving when Newton fails.
 *  - AC small-signal: complex MNA linearised around the operating point.
 */

import { solveComplex, solveReal, zeros, SingularMatrixError } from './linalg';
import { isGround, type Analysis, type Element, type Netlist, type Source } from './netlist';

export const BOLTZMANN = 1.380649e-23;
export const CHARGE = 1.602176634e-19;
export const TEMP = 300.15; // 27 °C, the SPICE default
export const VT = (BOLTZMANN * TEMP) / CHARGE;
export const GMIN = 1e-12;

const RELTOL = 1e-3;
const VNTOL = 1e-6;
const ABSTOL = 1e-12;
const MAX_NR_ITER = 150;

export class ConvergenceError extends Error {}

export interface OpResult {
  voltages: Record<string, number>;
  currents: Record<string, number>;
  iterations: number;
  strategy: 'newton' | 'gmin-stepping' | 'source-stepping';
}

export interface TranResult {
  time: number[];
  signals: Record<string, number[]>;
  steps: number;
  rejectedSteps: number;
}

export interface AcResult {
  freq: number[];
  /** Complex phasors per signal, stored as separate real and imaginary arrays. */
  signals: Record<string, { re: number[]; im: number[] }>;
}

export interface SimulationResult {
  op?: OpResult;
  tran?: TranResult;
  ac?: AcResult;
  elapsedMs: number;
}

type Mode =
  | { kind: 'dc'; srcScale: number; gshunt: number }
  | { kind: 'tran'; t: number; h: number; method: 'be' | 'trap' }
  | { kind: 'uic-start' };

interface ReactiveState {
  v: number;
  i: number;
}

/** SPICE pn-junction voltage limiting: keeps Newton from overshooting on exp(). */
export function pnjlim(vnew: number, vold: number, vt: number, vcrit: number): [number, boolean] {
  if (vnew > vcrit && Math.abs(vnew - vold) > 2 * vt) {
    if (vold > 0) {
      const arg = 1 + (vnew - vold) / vt;
      return [arg > 0 ? vold + vt * Math.log(arg) : vcrit, true];
    }
    return [vt * Math.log(vnew / vt), true];
  }
  return [vnew, false];
}

export function sourceValue(src: Source, t: number): number {
  if (src.pulse) {
    const { v1, v2, td, tr, tf, pw, per } = src.pulse;
    if (t < td) return v1;
    let tl = t - td;
    if (isFinite(per) && per > 0) tl = tl % per;
    const trE = tr > 0 ? tr : 1e-12;
    const tfE = tf > 0 ? tf : 1e-12;
    if (tl < trE) return v1 + ((v2 - v1) * tl) / trE;
    if (tl < trE + pw) return v2;
    if (tl < trE + pw + tfE) return v2 + ((v1 - v2) * (tl - trE - pw)) / tfE;
    return v1;
  }
  if (src.sin) {
    const { vo, va, freq, td, theta } = src.sin;
    if (t < td) return vo;
    const tt = t - td;
    return vo + va * Math.exp(-theta * tt) * Math.sin(2 * Math.PI * freq * tt);
  }
  return src.dc ?? 0;
}

function dcValue(src: Source): number {
  if (src.dc !== undefined) return src.dc;
  return sourceValue(src, 0);
}

function sourceBreakpoints(src: Source, tstop: number): number[] {
  const out: number[] = [];
  if (src.pulse) {
    const { td, tr, tf, pw, per } = src.pulse;
    const edges = [0, tr, tr + pw, tr + pw + tf];
    const period = isFinite(per) && per > 0 ? per : Infinity;
    for (let k = 0; td + k * period < tstop && k < 100000; k++) {
      for (const e of edges) {
        const t = td + k * period + e;
        if (t > 0 && t < tstop && isFinite(t)) out.push(t);
      }
      if (!isFinite(period)) break;
    }
  }
  if (src.sin && src.sin.td > 0 && src.sin.td < tstop) out.push(src.sin.td);
  return out;
}

export class Simulator {
  readonly nodeNames: string[] = [];
  private readonly nodeIndex = new Map<string, number>();
  private readonly branchIndex = new Map<string, number>();
  private readonly size: number;
  private readonly numNodes: number;
  private junction = new Map<string, number[]>();
  private reactive = new Map<string, ReactiveState>();
  private limited = false;

  constructor(readonly netlist: Netlist) {
    for (const el of netlist.elements) {
      for (const n of el.nodes) {
        if (isGround(n)) continue;
        const key = n.toLowerCase();
        if (!this.nodeIndex.has(key)) {
          this.nodeIndex.set(key, this.nodeNames.length);
          this.nodeNames.push(n);
        }
      }
    }
    this.numNodes = this.nodeNames.length;
    let k = this.numNodes;
    for (const el of netlist.elements) {
      if (el.kind === 'V' || el.kind === 'L' || el.kind === 'E') {
        this.branchIndex.set(el.name.toLowerCase(), k++);
      }
    }
    this.size = k;
  }

  /** Index of a node in the unknown vector, or -1 for ground. */
  node(name: string): number {
    if (isGround(name)) return -1;
    const i = this.nodeIndex.get(name.toLowerCase());
    if (i === undefined) throw new Error(`unknown node ${name}`);
    return i;
  }

  private branch(name: string): number {
    return this.branchIndex.get(name.toLowerCase())!;
  }

  // ---------------------------------------------------------------- loading

  private load(x: Float64Array, mode: Mode, A: Float64Array[], b: Float64Array): void {
    const v = (i: number) => (i < 0 ? 0 : x[i]);
    const addG = (i: number, j: number, g: number) => {
      if (i >= 0 && j >= 0) A[i][j] += g;
    };
    const stampG = (a: number, c: number, g: number) => {
      addG(a, a, g);
      addG(c, c, g);
      addG(a, c, -g);
      addG(c, a, -g);
    };
    /** Current `i` flowing out of node a, through the element, into node c. */
    const stampI = (a: number, c: number, i: number) => {
      if (a >= 0) b[a] -= i;
      if (c >= 0) b[c] += i;
    };
    const time = mode.kind === 'tran' ? mode.t : 0;

    for (const el of this.netlist.elements) {
      switch (el.kind) {
        case 'R': {
          stampG(this.node(el.nodes[0]), this.node(el.nodes[1]), 1 / el.value);
          break;
        }
        case 'C': {
          const a = this.node(el.nodes[0]);
          const c = this.node(el.nodes[1]);
          if (mode.kind === 'tran') {
            const st = this.reactive.get(el.name)!;
            if (mode.method === 'trap') {
              const geq = (2 * el.value) / mode.h;
              stampG(a, c, geq);
              stampI(a, c, -(geq * st.v + st.i));
            } else {
              const geq = el.value / mode.h;
              stampG(a, c, geq);
              stampI(a, c, -geq * st.v);
            }
          } else if (mode.kind === 'uic-start') {
            // Pin the capacitor to its initial voltage with a stiff conductance.
            const g = 1e6;
            stampG(a, c, g);
            stampI(a, c, -g * (el.ic ?? 0));
          }
          break;
        }
        case 'L': {
          const a = this.node(el.nodes[0]);
          const c = this.node(el.nodes[1]);
          const k = this.branch(el.name);
          addG(a, k, 1);
          addG(c, k, -1);
          if (mode.kind === 'tran') {
            const st = this.reactive.get(el.name)!;
            addG(k, a, 1);
            addG(k, c, -1);
            if (mode.method === 'trap') {
              const req = (2 * el.value) / mode.h;
              A[k][k] -= req;
              b[k] = -req * st.i - st.v;
            } else {
              const req = el.value / mode.h;
              A[k][k] -= req;
              b[k] = -req * st.i;
            }
          } else if (mode.kind === 'uic-start') {
            // Inductor behaves as a current source holding its initial current.
            A[k][k] = 1;
            b[k] = el.ic ?? 0;
          } else {
            addG(k, a, 1);
            addG(k, c, -1);
          }
          break;
        }
        case 'V': {
          const a = this.node(el.nodes[0]);
          const c = this.node(el.nodes[1]);
          const k = this.branch(el.name);
          addG(a, k, 1);
          addG(c, k, -1);
          addG(k, a, 1);
          addG(k, c, -1);
          b[k] = mode.kind === 'dc' ? dcValue(el.src) * mode.srcScale : sourceValue(el.src, time);
          break;
        }
        case 'I': {
          const val = mode.kind === 'dc' ? dcValue(el.src) * mode.srcScale : sourceValue(el.src, time);
          stampI(this.node(el.nodes[0]), this.node(el.nodes[1]), val);
          break;
        }
        case 'E': {
          const [a, c, cp, cn] = el.nodes.map((n) => this.node(n));
          const k = this.branch(el.name);
          addG(a, k, 1);
          addG(c, k, -1);
          addG(k, a, 1);
          addG(k, c, -1);
          addG(k, cp, -el.gain);
          addG(k, cn, el.gain);
          break;
        }
        case 'D': {
          const a = this.node(el.nodes[0]);
          const c = this.node(el.nodes[1]);
          const { is, n } = el.model;
          const nvt = n * VT;
          const vcrit = nvt * Math.log(nvt / (Math.SQRT2 * is));
          const prev = this.junction.get(el.name) ?? [0];
          const [vd, lim] = pnjlim(v(a) - v(c), prev[0], nvt, vcrit);
          if (lim) this.limited = true;
          this.junction.set(el.name, [vd]);
          const ex = Math.exp(Math.min(vd / nvt, 700));
          const id = is * (ex - 1) + GMIN * vd;
          const gd = (is * ex) / nvt + GMIN;
          stampG(a, c, gd);
          stampI(a, c, id - gd * vd);
          break;
        }
        case 'Q': {
          const [nc, nb, ne] = el.nodes.map((n) => this.node(n));
          const { is, bf, br, type } = el.model;
          const p = type === 'NPN' ? 1 : -1;
          const vcrit = VT * Math.log(VT / (Math.SQRT2 * is));
          const prev = this.junction.get(el.name) ?? [0, 0];
          const [vbe, l1] = pnjlim(p * (v(nb) - v(ne)), prev[0], VT, vcrit);
          const [vbc, l2] = pnjlim(p * (v(nb) - v(nc)), prev[1], VT, vcrit);
          if (l1 || l2) this.limited = true;
          this.junction.set(el.name, [vbe, vbc]);
          const ebe = Math.exp(Math.min(vbe / VT, 700));
          const ebc = Math.exp(Math.min(vbc / VT, 700));
          const ibe = is * (ebe - 1);
          const ibc = is * (ebc - 1);
          const gbe = (is * ebe) / VT;
          const gbc = (is * ebc) / VT;
          // Ebers-Moll transport model, currents flowing into the device.
          const ic = ibe - ibc - ibc / br - GMIN * vbc;
          const ib = ibe / bf + ibc / br + GMIN * (vbe + vbc);
          const dic = [gbe, -gbc - gbc / br - GMIN]; // d/dvbe, d/dvbc
          const dib = [gbe / bf + GMIN, gbc / br + GMIN];
          const die = [-(dic[0] + dib[0]), -(dic[1] + dib[1])];
          const I0 = [ic, ib, -(ic + ib)];
          const J = [dic, dib, die];
          const nodes = [nc, nb, ne];
          // Junction voltages in terms of node voltages (times polarity p).
          const coef = [
            [0, p, -p], // vbe = p (Vb - Ve)
            [-p, p, 0], // vbc = p (Vb - Vc)
          ];
          const vj = [vbe, vbc];
          for (let k = 0; k < 3; k++) {
            const row = nodes[k];
            if (row < 0) continue;
            let ieq = p * I0[k];
            for (let m = 0; m < 2; m++) {
              const d = p * J[k][m];
              ieq -= d * vj[m];
              for (let t = 0; t < 3; t++) {
                const col = nodes[t];
                if (col >= 0 && coef[m][t] !== 0) A[row][col] += d * coef[m][t];
              }
            }
            b[row] -= ieq;
          }
          break;
        }
      }
    }

    // A tiny conductance to ground keeps floating nodes (e.g. behind a capacitor) solvable.
    const gshunt = mode.kind === 'dc' ? mode.gshunt : 0;
    for (let i = 0; i < this.numNodes; i++) A[i][i] += GMIN + gshunt;
  }

  // --------------------------------------------------------- newton solver

  private newton(x0: Float64Array, mode: Mode, maxIter = MAX_NR_ITER): { x: Float64Array; iterations: number } {
    let x = Float64Array.from(x0) as Float64Array;
    for (let iter = 1; iter <= maxIter; iter++) {
      const A = zeros(this.size);
      const b = new Float64Array(this.size);
      this.limited = false;
      this.load(x, mode, A, b);
      let xn: Float64Array;
      try {
        xn = solveReal(A, b);
      } catch (e) {
        if (e instanceof SingularMatrixError) {
          const label = e.row < this.numNodes ? `node "${this.nodeNames[e.row]}"` : 'a voltage source or inductor loop';
          throw new ConvergenceError(`The circuit cannot be solved at ${label}. Check for a floating node or a loop of voltage sources.`);
        }
        throw e;
      }
      let converged = true;
      for (let i = 0; i < this.size; i++) {
        if (!isFinite(xn[i])) throw new ConvergenceError('Newton iteration diverged');
        const tol = RELTOL * Math.max(Math.abs(xn[i]), Math.abs(x[i])) + (i < this.numNodes ? VNTOL : ABSTOL);
        if (Math.abs(xn[i] - x[i]) > tol) converged = false;
      }
      x = xn;
      if (converged && !this.limited && iter > 1) return { x, iterations: iter };
    }
    throw new ConvergenceError('Newton iteration did not converge');
  }

  // ------------------------------------------------------------ analyses

  operatingPoint(): { x: Float64Array; result: OpResult } {
    const zero = new Float64Array(this.size) as Float64Array;
    const pack = (x: Float64Array, iterations: number, strategy: OpResult['strategy']) => ({
      x,
      result: { ...this.unpack(x), iterations, strategy },
    });
    this.junction.clear();
    try {
      const r = this.newton(zero, { kind: 'dc', srcScale: 1, gshunt: 0 });
      return pack(r.x, r.iterations, 'newton');
    } catch (e) {
      if (!(e instanceof ConvergenceError) || e.message.includes('cannot be solved')) throw e;
    }
    // gmin stepping: start with heavily damped nodes and relax towards the real circuit.
    try {
      this.junction.clear();
      let x = zero;
      let total = 0;
      for (let g = 1e-2; g >= 1e-13; g /= 10) {
        const r = this.newton(x, { kind: 'dc', srcScale: 1, gshunt: g < 1e-12 ? 0 : g });
        x = r.x;
        total += r.iterations;
      }
      return pack(x, total, 'gmin-stepping');
    } catch (e) {
      if (!(e instanceof ConvergenceError)) throw e;
    }
    // Source stepping: ramp every independent source from 0 to its full value.
    this.junction.clear();
    let x = zero;
    let total = 0;
    for (let s = 0.05; s <= 1.0001; s += 0.05) {
      const r = this.newton(x, { kind: 'dc', srcScale: Math.min(s, 1), gshunt: 0 });
      x = r.x;
      total += r.iterations;
    }
    return pack(x, total, 'source-stepping');
  }

  private unpack(x: Float64Array): { voltages: Record<string, number>; currents: Record<string, number> } {
    const voltages: Record<string, number> = {};
    const currents: Record<string, number> = {};
    this.nodeNames.forEach((n, i) => (voltages[n] = x[i]));
    for (const el of this.netlist.elements) {
      if (el.kind === 'V' || el.kind === 'L' || el.kind === 'E') currents[el.name] = x[this.branch(el.name)];
      else if (el.kind === 'R') {
        const va = this.volt(x, el.nodes[0]);
        const vb = this.volt(x, el.nodes[1]);
        currents[el.name] = (va - vb) / el.value;
      } else if (el.kind === 'D') {
        const vd = this.volt(x, el.nodes[0]) - this.volt(x, el.nodes[1]);
        currents[el.name] = el.model.is * (Math.exp(Math.min(vd / (el.model.n * VT), 700)) - 1);
      }
    }
    return { voltages, currents };
  }

  private volt(x: Float64Array, node: string): number {
    const i = this.node(node);
    return i < 0 ? 0 : x[i];
  }

  transient(tstep: number, tstop: number, uic: boolean): TranResult {
    let x: Float64Array;
    this.reactive.clear();
    if (uic) {
      this.junction.clear();
      x = this.newton(new Float64Array(this.size), { kind: 'uic-start' }).x;
    } else {
      x = this.operatingPoint().x;
    }
    for (const el of this.netlist.elements) {
      if (el.kind === 'C') {
        const vc = uic ? (el.ic ?? 0) : this.volt(x, el.nodes[0]) - this.volt(x, el.nodes[1]);
        this.reactive.set(el.name, { v: vc, i: 0 });
      } else if (el.kind === 'L') {
        const il = uic ? (el.ic ?? 0) : x[this.branch(el.name)];
        this.reactive.set(el.name, { v: 0, i: il });
      }
    }

    // Step size: bounded by the requested step, the run length, and any sine period.
    let hmax = Math.min(tstep, tstop / 1000);
    for (const el of this.netlist.elements) {
      if ((el.kind === 'V' || el.kind === 'I') && el.src.sin && el.src.sin.freq > 0) {
        hmax = Math.min(hmax, 1 / (el.src.sin.freq * 100));
      }
    }
    const breaks = new Set<number>();
    for (const el of this.netlist.elements) {
      if (el.kind === 'V' || el.kind === 'I') sourceBreakpoints(el.src, tstop).forEach((t) => breaks.add(t));
    }
    const breakpoints = [...breaks].sort((a, b) => a - b);
    breakpoints.push(tstop);

    const names = this.signalNames();
    const signals: Record<string, number[]> = {};
    for (const n of names) signals[n] = [];
    const time: number[] = [];
    const record = (t: number, xs: Float64Array) => {
      time.push(t);
      const vals = this.signalValues(xs);
      names.forEach((n, i) => signals[n].push(vals[i]));
    };
    record(0, x);

    let t = 0;
    let bp = 0;
    let useBE = true;
    let steps = 0;
    let rejected = 0;
    const minStep = hmax * 1e-9;
    while (t < tstop * (1 - 1e-12)) {
      while (breakpoints[bp] <= t * (1 + 1e-12) + 1e-30) bp++;
      // Backward Euler is only first-order accurate, so its steps are kept very short.
      let h = Math.min(useBE ? hmax / 100 : hmax, breakpoints[bp] - t);
      let accepted = false;
      while (!accepted) {
        try {
          const r = this.newton(x, { kind: 'tran', t: t + h, h, method: useBE ? 'be' : 'trap' }, 60);
          this.commitReactive(r.x, h, useBE ? 'be' : 'trap');
          x = r.x;
          accepted = true;
        } catch (e) {
          if (!(e instanceof ConvergenceError)) throw e;
          h /= 4;
          rejected++;
          useBE = true;
          if (h < minStep) throw new ConvergenceError(`Transient analysis stalled at t = ${t.toExponential(3)} s`);
        }
      }
      t += h;
      steps++;
      // Restart with backward Euler after a source breakpoint to damp trapezoidal ringing.
      useBE = Math.abs(t - breakpoints[bp]) <= 1e-12 * Math.max(tstop, 1);
      record(t, x);
      if (steps > 2_000_000) throw new ConvergenceError('Transient analysis needs too many steps');
    }
    return { time, signals, steps, rejectedSteps: rejected };
  }

  private commitReactive(x: Float64Array, h: number, method: 'be' | 'trap'): void {
    for (const el of this.netlist.elements) {
      if (el.kind === 'C') {
        const st = this.reactive.get(el.name)!;
        const vn = this.volt(x, el.nodes[0]) - this.volt(x, el.nodes[1]);
        const i = method === 'trap' ? ((2 * el.value) / h) * (vn - st.v) - st.i : (el.value / h) * (vn - st.v);
        st.v = vn;
        st.i = i;
      } else if (el.kind === 'L') {
        const st = this.reactive.get(el.name)!;
        st.v = this.volt(x, el.nodes[0]) - this.volt(x, el.nodes[1]);
        st.i = x[this.branch(el.name)];
      }
    }
  }

  /** Names of all signals recorded in a transient run, e.g. V(out), I(R1). */
  signalNames(): string[] {
    const out = this.nodeNames.map((n) => `V(${n})`);
    for (const el of this.netlist.elements) {
      if (el.kind !== 'E' && el.kind !== 'Q') out.push(`I(${el.name})`);
    }
    return out;
  }

  private signalValues(x: Float64Array): number[] {
    const out: number[] = this.nodeNames.map((_, i) => x[i]);
    for (const el of this.netlist.elements) {
      if (el.kind === 'E' || el.kind === 'Q') continue;
      const vab = () => this.volt(x, el.nodes[0]) - this.volt(x, el.nodes[1]);
      switch (el.kind) {
        case 'V':
        case 'L':
          out.push(x[this.branch(el.name)]);
          break;
        case 'R':
          out.push(vab() / el.value);
          break;
        case 'C':
          out.push(this.reactive.get(el.name)?.i ?? 0);
          break;
        case 'I':
          out.push(sourceValue(el.src, 0));
          break;
        case 'D':
          out.push(el.model.is * (Math.exp(Math.min(vab() / (el.model.n * VT), 700)) - 1));
          break;
      }
    }
    return out;
  }

  ac(sweep: 'dec' | 'lin' | 'oct', points: number, fstart: number, fstop: number): AcResult {
    const { x: xop } = this.operatingPoint();
    // Small-signal conductances: the DC Jacobian at the operating point.
    const G = zeros(this.size);
    const bDummy = new Float64Array(this.size);
    this.load(xop, { kind: 'dc', srcScale: 1, gshunt: 0 }, G, bDummy);

    const freq: number[] = [];
    if (sweep === 'lin') {
      for (let k = 0; k < points; k++) freq.push(points === 1 ? fstart : fstart + ((fstop - fstart) * k) / (points - 1));
    } else {
      const base = sweep === 'dec' ? 10 : 2;
      const n = Math.round((Math.log(fstop / fstart) / Math.log(base)) * points);
      for (let k = 0; k <= n; k++) freq.push(fstart * Math.pow(base, k / points));
    }

    const names = this.nodeNames.map((n) => `V(${n})`);
    const branchEls = this.netlist.elements.filter((e) => e.kind === 'V' || e.kind === 'L');
    names.push(...branchEls.map((e) => `I(${e.name})`));
    const signals: AcResult['signals'] = {};
    for (const n of names) signals[n] = { re: [], im: [] };

    for (const f of freq) {
      const w = 2 * Math.PI * f;
      const Ar = G.map((row) => Float64Array.from(row));
      const Ai = zeros(this.size);
      const br = new Float64Array(this.size);
      const bi = new Float64Array(this.size);
      for (const el of this.netlist.elements) {
        if (el.kind === 'C') {
          const a = this.node(el.nodes[0]);
          const c = this.node(el.nodes[1]);
          const y = w * el.value;
          if (a >= 0) Ai[a][a] += y;
          if (c >= 0) Ai[c][c] += y;
          if (a >= 0 && c >= 0) {
            Ai[a][c] -= y;
            Ai[c][a] -= y;
          }
        } else if (el.kind === 'L') {
          const k = this.branch(el.name);
          Ai[k][k] -= w * el.value;
        } else if (el.kind === 'V') {
          const k = this.branch(el.name);
          const mag = el.src.acMag ?? 0;
          const ph = ((el.src.acPhase ?? 0) * Math.PI) / 180;
          br[k] = mag * Math.cos(ph);
          bi[k] = mag * Math.sin(ph);
        } else if (el.kind === 'I') {
          const a = this.node(el.nodes[0]);
          const c = this.node(el.nodes[1]);
          const mag = el.src.acMag ?? 0;
          const ph = ((el.src.acPhase ?? 0) * Math.PI) / 180;
          const re = mag * Math.cos(ph);
          const im = mag * Math.sin(ph);
          if (a >= 0) {
            br[a] -= re;
            bi[a] -= im;
          }
          if (c >= 0) {
            br[c] += re;
            bi[c] += im;
          }
        }
      }
      const sol = solveComplex(Ar, Ai, br, bi);
      this.nodeNames.forEach((n, i) => {
        signals[`V(${n})`].re.push(sol.re[i]);
        signals[`V(${n})`].im.push(sol.im[i]);
      });
      for (const el of branchEls) {
        const k = this.branch(el.name);
        signals[`I(${el.name})`].re.push(sol.re[k]);
        signals[`I(${el.name})`].im.push(sol.im[k]);
      }
    }
    return { freq, signals };
  }
}

/** Runs every analysis listed in the netlist (an operating point if none is). */
export function simulate(netlist: Netlist): SimulationResult {
  const start = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const sim = new Simulator(netlist);
  const result: SimulationResult = { elapsedMs: 0 };
  const analyses: Analysis[] = netlist.analyses.length ? netlist.analyses : [{ type: 'op' }];
  for (const an of analyses) {
    if (an.type === 'op') result.op = sim.operatingPoint().result;
    else if (an.type === 'tran') result.tran = sim.transient(an.tstep, an.tstop, an.uic);
    else if (an.type === 'ac') result.ac = sim.ac(an.sweep, an.points, an.fstart, an.fstop);
  }
  const end = typeof performance !== 'undefined' ? performance.now() : Date.now();
  result.elapsedMs = end - start;
  return result;
}

export type { Element };
