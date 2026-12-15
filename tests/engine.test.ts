import { describe, expect, it } from 'vitest';
import { parseNetlist, parseValue, formatValue, NetlistError } from '../src/engine/netlist';
import { simulate, VT, ConvergenceError } from '../src/engine/simulator';

const run = (text: string) => simulate(parseNetlist(text));

/** Linear interpolation of (xs, ys) at x. */
function interp(xs: number[], ys: number[], x: number): number {
  let lo = 0;
  let hi = xs.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] <= x) lo = mid;
    else hi = mid;
  }
  const t = (x - xs[lo]) / (xs[hi] - xs[lo] || 1);
  return ys[lo] + t * (ys[hi] - ys[lo]);
}

describe('value parsing', () => {
  it('understands SPICE suffixes', () => {
    expect(parseValue('4.7k')).toBeCloseTo(4700);
    expect(parseValue('10uF')).toBeCloseTo(10e-6);
    expect(parseValue('1meg')).toBeCloseTo(1e6);
    expect(parseValue('2.2e-3')).toBeCloseTo(2.2e-3);
    expect(parseValue('3mV')).toBeCloseTo(3e-3);
    expect(parseValue('100p')).toBeCloseTo(100e-12);
    expect(parseValue('abc')).toBeNaN();
  });
  it('formats engineering values', () => {
    expect(formatValue(4700, 'Ω')).toBe('4.7 kΩ');
    expect(formatValue(1e-6, 'F')).toBe('1 µF');
    expect(formatValue(0.0333, 'V')).toBe('33.3 mV');
  });
});

describe('netlist errors', () => {
  it('rejects a circuit without ground', () => {
    expect(() => parseNetlist('t\nR1 a b 1k\nV1 a b 1')).toThrow(NetlistError);
  });
  it('reports the line of an unknown element', () => {
    expect(() => parseNetlist('t\nV1 a 0 1\nX1 a 0 foo')).toThrow(/Line 3/);
  });
  it('explains a floating node instead of returning garbage', () => {
    // Two voltage sources in parallel with different values form an impossible loop.
    expect(() => run('t\nV1 a 0 1\nV2 a 0 2\n.op')).toThrow(ConvergenceError);
  });
});

describe('DC operating point', () => {
  it('solves a resistive divider exactly', () => {
    const r = run('divider\nV1 in 0 10\nR1 in out 1k\nR2 out 0 2k\n.op');
    expect(r.op!.voltages.out).toBeCloseTo(20 / 3, 7);
    expect(r.op!.currents.V1).toBeCloseTo(-10 / 3000, 9);
  });

  it('matches the Shockley equation for a diode and resistor', () => {
    const is = 1e-14;
    const r = run(`diode\nV1 in 0 5\nR1 in a 1k\nD1 a 0 dmod\n.model dmod D(IS=${is})\n.op`);
    // Reference: bisection on 5 = Vd + 1k * Is (exp(Vd/Vt) - 1)
    let lo = 0;
    let hi = 1;
    for (let k = 0; k < 200; k++) {
      const vd = (lo + hi) / 2;
      const f = vd + 1000 * is * (Math.exp(vd / VT) - 1) - 5;
      if (f > 0) hi = vd;
      else lo = vd;
    }
    expect(r.op!.voltages.a).toBeCloseTo(lo, 6);
  });

  it('gives the ideal inverting amplifier gain with a high-gain op-amp', () => {
    const r = run('inv\nV1 in 0 0.5\nR1 in n 1k\nR2 n out 10k\nE1 out 0 0 n 1e6\n.op');
    expect(r.op!.voltages.out).toBeCloseTo(-5, 3);
  });

  it('biases an NPN transistor in the active region', () => {
    const r = run(
      'ce\nVCC vcc 0 12\nRB vcc b 1meg\nRC vcc c 2.2k\nQ1 c b 0 qn\n.model qn NPN(IS=1e-15 BF=100)\n.op',
    );
    const vb = r.op!.voltages.b;
    const ib = (12 - vb) / 1e6;
    const ic = (12 - r.op!.voltages.c) / 2200;
    expect(vb).toBeGreaterThan(0.55);
    expect(vb).toBeLessThan(0.8);
    expect(ic / ib).toBeCloseTo(100, 0);
  });

  it('handles a PNP transistor (mirror of the NPN case)', () => {
    const r = run('pnp\nVEE vee 0 -12\nRB vee b 1meg\nRC vee c 2.2k\nQ1 c b 0 qp\n.model qp PNP(IS=1e-15 BF=100)\n.op');
    const ib = (r.op!.voltages.b - -12) / 1e6;
    const ic = (r.op!.voltages.c - -12) / 2200;
    expect(r.op!.voltages.b).toBeLessThan(-0.55);
    expect(ic / ib).toBeCloseTo(100, 0);
  });

  it('converges on a diode bridge that needs junction limiting', () => {
    const r = run(
      'bridge\nV1 a b 20\nRg b 0 1meg\nD1 a p d\nD2 b p d\nD3 n a d\nD4 n b d\nRL p n 100\n.model d D(IS=1e-14)\n.op',
    );
    const vout = r.op!.voltages.p - r.op!.voltages.n;
    expect(vout).toBeGreaterThan(18);
    expect(vout).toBeLessThan(19);
  });
});

describe('transient analysis', () => {
  it('charges an RC circuit along 1 - exp(-t/RC)', () => {
    const r = run('rc\nV1 in 0 5\nR1 in out 1k\nC1 out 0 1u ic=0\n.tran 10u 5m uic');
    const { time, signals } = r.tran!;
    let maxErr = 0;
    time.forEach((t, i) => {
      const exact = 5 * (1 - Math.exp(-t / 1e-3));
      maxErr = Math.max(maxErr, Math.abs(signals['V(out)'][i] - exact));
    });
    expect(maxErr).toBeLessThan(5e-3); // < 0.1 % of the 5 V step
  });

  it('rings an underdamped RLC circuit at the right frequency and decay', () => {
    const R = 10;
    const L = 1e-3;
    const C = 1e-6;
    const r = run(`rlc\nV1 in 0 1\nR1 in a ${R}\nL1 a b ${L} ic=0\nC1 b 0 ${C} ic=0\n.tran 1u 2m uic`);
    const alpha = R / (2 * L);
    const w0 = 1 / Math.sqrt(L * C);
    const wd = Math.sqrt(w0 * w0 - alpha * alpha);
    const { time, signals } = r.tran!;
    let maxErr = 0;
    time.forEach((t, i) => {
      const exact = 1 - Math.exp(-alpha * t) * (Math.cos(wd * t) + (alpha / wd) * Math.sin(wd * t));
      maxErr = Math.max(maxErr, Math.abs(signals['V(b)'][i] - exact));
    });
    expect(maxErr).toBeLessThan(0.01); // < 1 % of the step
  });

  it('follows a pulse source through its breakpoints', () => {
    const r = run('pulse\nV1 in 0 PULSE(0 1 1m 1n 1n 2m 4m)\nR1 in 0 1k\n.tran 10u 10m');
    const { time, signals } = r.tran!;
    expect(interp(time, signals['V(in)'], 0.5e-3)).toBeCloseTo(0, 6);
    expect(interp(time, signals['V(in)'], 2e-3)).toBeCloseTo(1, 6);
    expect(interp(time, signals['V(in)'], 3.5e-3)).toBeCloseTo(0, 6);
    expect(interp(time, signals['V(in)'], 6e-3)).toBeCloseTo(1, 6);
  });

  it('rectifies a sine wave with a diode', () => {
    const r = run(
      'rect\nV1 in 0 SIN(0 10 50)\nD1 in out d\nR1 out 0 1k\n.model d D(IS=1e-14)\n.tran 0.1m 40m',
    );
    const v = r.tran!.signals['V(out)'];
    expect(Math.min(...v)).toBeGreaterThan(-1e-3);
    const peak = Math.max(...v);
    expect(peak).toBeGreaterThan(9.2);
    expect(peak).toBeLessThan(9.5);
  });
});

describe('AC analysis', () => {
  it('reproduces the RC low-pass transfer function', () => {
    const R = 1e3;
    const C = 159.155e-9; // fc = 1 kHz
    const r = run(`lp\nV1 in 0 AC 1\nR1 in out ${R}\nC1 out 0 ${C}\n.ac dec 20 10 100k`);
    const { freq, signals } = r.ac!;
    let maxDb = 0;
    let maxPh = 0;
    freq.forEach((f, i) => {
      const w = 2 * Math.PI * f;
      const re = signals['V(out)'].re[i];
      const im = signals['V(out)'].im[i];
      const db = 20 * Math.log10(Math.hypot(re, im));
      const exactDb = -10 * Math.log10(1 + (w * R * C) ** 2);
      const ph = (Math.atan2(im, re) * 180) / Math.PI;
      const exactPh = (-Math.atan(w * R * C) * 180) / Math.PI;
      maxDb = Math.max(maxDb, Math.abs(db - exactDb));
      maxPh = Math.max(maxPh, Math.abs(ph - exactPh));
    });
    expect(maxDb).toBeLessThan(1e-6);
    expect(maxPh).toBeLessThan(1e-6);
  });

  it('peaks at the resonant frequency of a series RLC band-pass', () => {
    const r = run('bp\nV1 in 0 AC 1\nL1 in a 10m\nC1 a out 100n\nR1 out 0 50\n.ac dec 200 100 100k');
    const { freq, signals } = r.ac!;
    const mags = freq.map((_, i) => Math.hypot(signals['V(out)'].re[i], signals['V(out)'].im[i]));
    const fpeak = freq[mags.indexOf(Math.max(...mags))];
    const f0 = 1 / (2 * Math.PI * Math.sqrt(10e-3 * 100e-9));
    expect(Math.abs(fpeak - f0) / f0).toBeLessThan(0.012);
    expect(Math.max(...mags)).toBeGreaterThan(0.99);
  });
});
