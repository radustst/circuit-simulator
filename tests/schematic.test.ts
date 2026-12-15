import { describe, expect, it } from 'vitest';
import { EXAMPLES } from '../src/ui/examples';
import { connectivity, toNetlist, pinPositions, type Schematic } from '../src/ui/schematic';
import { parseNetlist } from '../src/engine/netlist';
import { simulate } from '../src/engine/simulator';

describe('schematic to netlist', () => {
  for (const ex of EXAMPLES) {
    it(`builds and simulates the "${ex.title}" example`, () => {
      const s = ex.build();
      const text = toNetlist(s, ex.title);
      const result = simulate(parseNetlist(text));
      expect(result.op || result.tran || result.ac).toBeTruthy();
      // Every pin of every part must be connected to something else.
      const conn = connectivity(s);
      const count = new Map<string, number>();
      for (const nets of conn.partNets.values()) for (const n of nets) count.set(n, (count.get(n) ?? 0) + 1);
      for (const p of s.parts) {
        if (p.type === 'LABEL' || p.type === 'GND') continue;
        conn.partNets.get(p.id)!.forEach((n, i) => {
          expect(count.get(n), `${p.name} pin ${i} (${n}) is floating`).toBeGreaterThan(1);
        });
      }
    });
  }

  it('gives the RC example the expected nets', () => {
    const text = toNetlist(EXAMPLES[0].build());
    expect(text).toMatch(/^R1 in out 1k$/m);
    expect(text).toMatch(/^C1 out 0 470n$/m);
  });

  it('joins a pin that lands on the middle of a wire (T-junction)', () => {
    const s: Schematic = {
      parts: [
        { id: 1, type: 'R', name: 'R1', x: 0, y: 0, rot: 1, props: { value: '1k' } },
        { id: 2, type: 'GND', name: 'GND', x: 0, y: 2, rot: 0, props: {} },
      ],
      wires: [{ id: 3, x1: -5, y1: -2, x2: 5, y2: -2 }],
      analysis: { type: 'op' },
    };
    const conn = connectivity(s);
    expect(pinPositions(s.parts[0])[0]).toEqual({ x: 0, y: -2 });
    expect(conn.partNets.get(1)![0]).toBe(conn.wireNets.get(3));
    expect(conn.partNets.get(1)![1]).toBe('0');
  });

  it('joins separate wires that carry the same net label', () => {
    const s: Schematic = {
      parts: [
        { id: 1, type: 'LABEL', name: 'vcc', x: 0, y: 0, rot: 0, props: {} },
        { id: 2, type: 'LABEL', name: 'VCC', x: 10, y: 10, rot: 0, props: {} },
      ],
      wires: [
        { id: 3, x1: 0, y1: 0, x2: 3, y2: 0 },
        { id: 4, x1: 10, y1: 10, x2: 12, y2: 10 },
      ],
      analysis: { type: 'op' },
    };
    const conn = connectivity(s);
    expect(conn.wireNets.get(3)).toBe(conn.wireNets.get(4));
  });

  it('gives the CE amplifier a midband gain near -RC||RL / re', () => {
    const ex = EXAMPLES.find((e) => e.id === 'ce-amp')!;
    const r = simulate(parseNetlist(toNetlist(ex.build())));
    const { freq, signals } = r.ac!;
    const k = freq.findIndex((f) => f >= 10e3);
    const gain = Math.hypot(signals['V(out)'].re[k], signals['V(out)'].im[k]);
    // Bias: VB ≈ 12·10k/57k ≈ 2.1 V, IE ≈ 1.4 mA, re ≈ 18 Ω, RC||RL ≈ 3.2 kΩ → |A| ≈ 170.
    expect(gain).toBeGreaterThan(120);
    expect(gain).toBeLessThan(220);
  });
});
