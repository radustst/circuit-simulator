/**
 * Validates this simulator against ngspice, the open-source reference SPICE.
 *
 *   npm run compare        (needs `ngspice` on PATH)
 *
 * Every benchmark circuit is run through both simulators. Transient and AC
 * results from ngspice are interpolated onto this simulator's points and the
 * worst-case difference is reported. The table is written to
 * docs/validation.md and pasted into the README.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseNetlist } from '../src/engine/netlist';
import { simulate } from '../src/engine/simulator';

interface Bench {
  name: string;
  netlist: string;
  kind: 'op' | 'tran' | 'ac';
  signals: string[]; // node names
}

const benches: Bench[] = [
  {
    name: 'Common-emitter bias point (NPN)',
    kind: 'op',
    signals: ['b', 'c', 'e'],
    netlist: `ce bias
VCC vcc 0 12
R1 vcc b 47k
R2 b 0 10k
RC vcc c 4.7k
RE e 0 1k
Q1 c b e qn
.model qn NPN(IS=1e-15 BF=150 BR=2)
.op`,
  },
  {
    name: 'Full-wave diode bridge, DC',
    kind: 'op',
    signals: ['p', 'n'],
    netlist: `bridge
V1 a 0 20
D1 a p d
D2 0 p d
D3 n a d
D4 n 0 d
RL p n 470
.model d D(IS=2.52e-9 N=1.752)
.op`,
  },
  {
    name: 'Half-wave rectifier with smoothing capacitor',
    kind: 'tran',
    signals: ['out'],
    netlist: `rect
V1 in 0 SIN(0 12 50)
D1 in out d
C1 out 0 100u
RL out 0 1k
.model d D(IS=2.52e-9 N=1.752)
.tran 50u 60m`,
  },
  {
    name: 'Series RLC step response',
    kind: 'tran',
    signals: ['b'],
    netlist: `rlc
V1 in 0 PULSE(0 1 0.1m 1u 1u 10m 20m)
R1 in a 20
L1 a b 1m
C1 b 0 1u
.tran 1u 2m`,
  },
  {
    name: 'Common-emitter amplifier, frequency response',
    kind: 'ac',
    signals: ['out'],
    netlist: `ce amp
VCC vcc 0 12
VIN in 0 AC 1
CIN in b 10u
R1 vcc b 47k
R2 b 0 10k
RC vcc c 4.7k
RE e 0 1k
CE e 0 100u
COUT c out 10u
RL out 0 10k
Q1 c b e qn
.model qn NPN(IS=1e-15 BF=150 BR=2)
.ac dec 20 1 10meg`,
  },
  {
    name: 'Third-order RC ladder low-pass',
    kind: 'ac',
    signals: ['o3'],
    netlist: `ladder
V1 in 0 AC 1
R1 in o1 1k
C1 o1 0 100n
R2 o1 o2 1k
C2 o2 0 100n
R3 o2 o3 1k
C3 o3 0 100n
.ac dec 20 10 1meg`,
  },
];

function runNgspice(b: Bench, dir: string): { x: number[]; cols: number[][] } {
  const vecs = b.signals.map((s) => (b.kind === 'ac' ? `vdb(${s}) vp(${s})` : `v(${s})`)).join(' ');
  const out = join(dir, `${b.name.replace(/\W+/g, '_')}.dat`);
  // Cap ngspice's step at TSTEP so its output is fine enough to interpolate.
  const netlist = b.netlist.replace(/^\.tran\s+(\S+)\s+(\S+)$/m, '.tran $1 $2 0 $1');
  const deck = netlist.replace(/\.(op|tran.*|ac.*)$/m, (m) => `${m}\n.control\nset wr_singlescale\nrun\n${b.kind === 'op' ? 'print' : 'wrdata'} ${b.kind === 'op' ? b.signals.map((s) => `v(${s})`).join(' ') : out + ' ' + vecs}\n.endc`) + '\n.end\n';
  const deckFile = join(dir, 'deck.cir');
  writeFileSync(deckFile, deck);
  const stdout = execFileSync('ngspice', ['-b', deckFile], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (b.kind === 'op') {
    const cols = b.signals.map((s) => {
      const m = new RegExp(`v\\(${s}\\)\\s*=\\s*([-+0-9.eE]+)`, 'i').exec(stdout);
      if (!m) throw new Error(`ngspice did not print v(${s})\n${stdout}`);
      return [parseFloat(m[1])];
    });
    return { x: [0], cols };
  }
  const rows = readFileSync(out, 'utf8')
    .trim()
    .split('\n')
    .map((l: string) => l.trim().split(/\s+/).map(Number));
  const ncols = rows[0].length - 1;
  const cols: number[][] = Array.from({ length: ncols }, (_, k) => rows.map((r: number[]) => r[k + 1]));
  return { x: rows.map((r: number[]) => r[0]), cols };
}

function interp(xs: number[], ys: number[], x: number): number {
  let lo = 0;
  let hi = xs.length - 1;
  if (x <= xs[0]) return ys[0];
  if (x >= xs[hi]) return ys[hi];
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] <= x) lo = mid;
    else hi = mid;
  }
  const t = (x - xs[lo]) / (xs[hi] - xs[lo]);
  return ys[lo] + t * (ys[hi] - ys[lo]);
}

const dir = mkdtempSync(join(tmpdir(), 'ngspice-'));
const lines: string[] = [
  '| Circuit | Analysis | Quantity | Worst-case difference vs ngspice |',
  '|---|---|---|---|',
];
const summary: Record<string, number> = {};
let failed = false;

for (const b of benches) {
  const ours = simulate(parseNetlist(b.netlist));
  const ref = runNgspice(b, dir);
  if (b.kind === 'op') {
    let worst = 0;
    b.signals.forEach((s, i) => {
      worst = Math.max(worst, Math.abs(ours.op!.voltages[s] - ref.cols[i][0]));
    });
    lines.push(`| ${b.name} | DC operating point | node voltages | ${(worst * 1e3).toFixed(4)} mV |`);
    summary[b.name] = worst;
    if (worst > 1e-3) failed = true;
  } else if (b.kind === 'tran') {
    const { time, signals } = ours.tran!;
    b.signals.forEach((s, i) => {
      const ys = signals[`V(${s})`];
      const span = Math.max(...ys) - Math.min(...ys);
      let worst = 0;
      time.forEach((t, k) => (worst = Math.max(worst, Math.abs(ys[k] - interp(ref.x, ref.cols[i], t)))));
      const pct = (worst / span) * 100;
      lines.push(`| ${b.name} | Transient | V(${s}) | ${(worst * 1e3).toFixed(2)} mV (${pct.toFixed(2)} % of swing) |`);
      summary[b.name] = pct;
      if (pct > 1) failed = true;
    });
  } else {
    const { freq, signals } = ours.ac!;
    b.signals.forEach((s, i) => {
      const sig = signals[`V(${s})`];
      let worstDb = 0;
      let worstPh = 0;
      freq.forEach((f, k) => {
        const db = 20 * Math.log10(Math.hypot(sig.re[k], sig.im[k]));
        const ph = Math.atan2(sig.im[k], sig.re[k]);
        const refDb = interp(ref.x, ref.cols[2 * i], f);
        const refPh = interp(ref.x, ref.cols[2 * i + 1], f);
        worstDb = Math.max(worstDb, Math.abs(db - refDb));
        let dph = Math.abs(ph - refPh) % (2 * Math.PI);
        if (dph > Math.PI) dph = 2 * Math.PI - dph;
        worstPh = Math.max(worstPh, (dph * 180) / Math.PI);
      });
      lines.push(`| ${b.name} | AC sweep | V(${s}) | ${worstDb.toFixed(4)} dB, ${worstPh.toFixed(3)}° |`);
      summary[b.name] = worstDb;
      if (worstDb > 0.1) failed = true;
    });
  }
}

const version = execFileSync('ngspice', ['-v'], { encoding: 'utf8' }).match(/ngspice-\S+/)?.[0] ?? 'ngspice';
const table = lines.join('\n');
mkdirSync('docs', { recursive: true });
writeFileSync(
  'docs/validation.md',
  `# Validation against ${version}\n\nGenerated by \`npm run compare\` on ${new Date().toISOString().slice(0, 10)}.\n\n${table}\n`,
);
console.log(table);
if (failed) {
  console.error('\nAt least one benchmark is outside tolerance.');
  process.exit(1);
}
