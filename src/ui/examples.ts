import { DEFAULT_PROPS, type AnalysisSettings, type Part, type PartType, type Schematic, type Wire } from './schematic';

let nextId = 1;
function part(type: PartType, name: string, x: number, y: number, rot = 0, props: Record<string, string> = {}): Part {
  return { id: nextId++, type, name, x, y, rot, props: { ...DEFAULT_PROPS[type], ...props } };
}
/** A wire path through the given points, as one wire per segment. */
function path(...pts: [number, number][]): Wire[] {
  const out: Wire[] = [];
  for (let i = 1; i < pts.length; i++) {
    out.push({ id: nextId++, x1: pts[i - 1][0], y1: pts[i - 1][1], x2: pts[i][0], y2: pts[i][1] });
  }
  return out;
}
function make(parts: Part[], wires: Wire[][], analysis: AnalysisSettings): Schematic {
  return { parts, wires: wires.flat(), analysis };
}

export interface Example {
  id: string;
  title: string;
  blurb: string;
  build: () => Schematic;
}

export const EXAMPLES: Example[] = [
  {
    id: 'rc-lowpass',
    title: 'RC low-pass filter',
    blurb: 'A square wave rounded off by a 1 kΩ / 470 nF filter. Time constant τ = RC = 0.47 ms.',
    build: () =>
      make(
        [
          part('V', 'V1', 0, 0, 0, { wave: 'pulse', v1: '0', v2: '5', delay: '0', rise: '1u', fall: '1u', width: '2.5m', period: '5m', ac: '1' }),
          part('R', 'R1', 4, -4, 0, { value: '1k' }),
          part('C', 'C1', 8, 0, 1, { value: '470n' }),
          part('GND', 'GND', 4, 4),
          part('LABEL', 'in', 1, -4),
          part('LABEL', 'out', 7, -4),
        ],
        [path([0, -2], [0, -4], [2, -4]), path([6, -4], [8, -4], [8, -2]), path([0, 2], [0, 4], [8, 4], [8, 2])],
        { type: 'tran', tstop: '10m', tstep: '10u' },
      ),
  },
  {
    id: 'rlc',
    title: 'RLC step response',
    blurb: 'An underdamped series RLC circuit rings at f₀ = 1/(2π√LC) ≈ 5 kHz and decays with α = R/2L.',
    build: () =>
      make(
        [
          part('V', 'V1', 0, 0, 0, { wave: 'pulse', v1: '0', v2: '1', delay: '0.1m', rise: '1u', fall: '1u', width: '10m', period: '20m' }),
          part('R', 'R1', 4, -4, 0, { value: '20' }),
          part('L', 'L1', 10, -4, 0, { value: '1m' }),
          part('C', 'C1', 14, 0, 1, { value: '1u' }),
          part('GND', 'GND', 7, 4),
          part('LABEL', 'in', 1, -4),
          part('LABEL', 'out', 13, -4),
        ],
        [path([0, -2], [0, -4], [2, -4]), path([6, -4], [8, -4]), path([12, -4], [14, -4], [14, -2]), path([0, 2], [0, 4], [14, 4], [14, 2])],
        { type: 'tran', tstop: '2m', tstep: '1u' },
      ),
  },
  {
    id: 'rectifier',
    title: 'Half-wave rectifier',
    blurb: 'A diode passes the positive half of a 12 V, 50 Hz sine; the 100 µF capacitor holds the peak between cycles.',
    build: () =>
      make(
        [
          part('V', 'V1', 0, 0, 0, { wave: 'sin', offset: '0', ampl: '12', freq: '50' }),
          part('D', 'D1', 4, -4, 0, { is: '2.52n', n: '1.752' }),
          part('C', 'C1', 8, 0, 1, { value: '100u' }),
          part('R', 'RL', 12, 0, 1, { value: '1k' }),
          part('GND', 'GND', 4, 4),
          part('LABEL', 'in', 1, -4),
          part('LABEL', 'out', 10, -4),
        ],
        [
          path([0, -2], [0, -4], [2, -4]),
          path([6, -4], [12, -4], [12, -2]),
          path([8, -4], [8, -2]),
          path([0, 2], [0, 4], [12, 4], [12, 2]),
          path([8, 2], [8, 4]),
        ],
        { type: 'tran', tstop: '60m', tstep: '20u' },
      ),
  },
  {
    id: 'ce-amp',
    title: 'Common-emitter amplifier',
    blurb: 'A voltage-divider-biased NPN stage. The frequency sweep shows a midband gain of about 44 dB and the low-frequency roll-off set by the coupling and bypass capacitors.',
    build: () =>
      make(
        [
          part('V', 'VIN', 2, 4, 0, { wave: 'sin', offset: '0', ampl: '10m', freq: '1k', ac: '1' }),
          part('C', 'CIN', 6, 0, 0, { value: '10u' }),
          part('R', 'R1', 10, -6, 1, { value: '47k' }),
          part('R', 'R2', 10, 4, 1, { value: '10k' }),
          part('NPN', 'Q1', 14, 0, 0, { bf: '150', is: '1e-15' }),
          part('R', 'RC', 15, -6, 1, { value: '4.7k' }),
          part('R', 'RE', 15, 6, 1, { value: '1k' }),
          part('C', 'CE', 19, 6, 1, { value: '100u' }),
          part('C', 'COUT', 19, -3, 0, { value: '10u' }),
          part('R', 'RL', 23, 4, 1, { value: '10k' }),
          part('V', 'VCC', 27, 0, 0, { wave: 'dc', dc: '12', ac: '0' }),
          part('GND', 'GND', 14, 10),
          part('LABEL', 'in', 3, 0),
          part('LABEL', 'out', 22, -3),
        ],
        [
          path([2, 2], [2, 0], [4, 0]),
          path([8, 0], [12, 0]),
          path([10, -4], [10, 0], [10, 2]),
          path([15, -4], [15, -2]),
          path([15, -3], [17, -3]),
          path([15, 2], [15, 4]),
          path([15, 2], [19, 2], [19, 4]),
          path([21, -3], [23, -3], [23, 2]),
          path([10, -8], [27, -8], [27, -2]),
          path([2, 6], [2, 10], [27, 10], [27, 2]),
          path([10, 6], [10, 10]),
          path([15, 8], [15, 10]),
          path([19, 8], [19, 10]),
          path([23, 6], [23, 10]),
        ],
        { type: 'ac', fstart: '1', fstop: '10meg', points: '20' },
      ),
  },
  {
    id: 'inverting',
    title: 'Inverting op-amp amplifier',
    blurb: 'Gain = −Rf/R1 = −10. A 0.5 V sine comes out as a 5 V sine, flipped in phase.',
    build: () =>
      make(
        [
          part('V', 'VIN', 0, 2, 0, { wave: 'sin', offset: '0', ampl: '0.5', freq: '1k', ac: '1' }),
          part('R', 'R1', 5, -1, 0, { value: '1k' }),
          part('R', 'RF', 12, -5, 0, { value: '10k' }),
          part('OPAMP', 'U1', 12, 0, 0, { gain: '100k' }),
          part('GND', 'GND', 0, 4),
          part('GND', 'GND', 9, 3),
          part('LABEL', 'in', 1, -1),
          part('LABEL', 'out', 18, 0),
        ],
        [
          path([0, 0], [0, -1], [3, -1]),
          path([7, -1], [9, -1]),
          path([8, -1], [8, -5], [10, -5]),
          path([14, -5], [16, -5], [16, 0]),
          path([15, 0], [18, 0]),
          path([9, 1], [9, 3]),
        ],
        { type: 'tran', tstop: '3m', tstep: '3u' },
      ),
  },
];
