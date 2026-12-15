# Nodal: a circuit simulator in the browser

[![CI](https://github.com/radustst/circuit-simulator/actions/workflows/ci.yml/badge.svg)](https://github.com/radustst/circuit-simulator/actions/workflows/ci.yml)

**Live demo: [radustst.github.io/circuit-simulator](https://radustst.github.io/circuit-simulator/)**

Draw a circuit, press nothing, and watch it simulate. Nodal is a SPICE-style circuit simulator that I wrote from scratch in TypeScript: the schematic editor, the netlist compiler and the numerical engine. It uses no simulation library.

![Changing a capacitor value reshapes the RC filter's output on the scope](docs/demo.gif)

## What it does

- **Schematic editor**: resistors, capacitors, inductors, voltage and current sources (DC, sine, pulse), diodes, NPN and PNP transistors, op-amps, ground and net labels. Parts snap to a grid, wires stay horizontal and vertical when you move a part, and undo, redo and keyboard shortcuts work as you would expect.
- **Three analyses**:
  - *Over time* (transient): waveforms such as a capacitor charging or a rectifier's ripple.
  - *Frequency* (AC small-signal): Bode plots of gain and phase.
  - *DC point*: every node voltage and branch current at rest.
- **Oscilloscope view**: named nets become scope channels, with a measuring cursor.
- **SPICE netlists**: see the netlist a schematic compiles to, edit it, and run SPICE syntax directly.
- **Sharing**: the circuit is saved in the browser, and *Copy link* encodes it into a URL.

![Common-emitter amplifier with its frequency response](docs/ce-amp.png)

## How the engine works

The engine lives in [`src/engine`](src/engine) and has no dependencies.

**1. Modified Nodal Analysis (MNA).** Every node voltage is an unknown. Every voltage source, inductor and controlled source also gets its branch current as an unknown. Each element *stamps* its contribution into a matrix equation **A x = b**. A resistor adds a conductance between two nodes. A voltage source adds a row that fixes the difference between two node voltages.

**2. Newton-Raphson for nonlinear parts.** Diodes and transistors follow the Shockley equation, I = Iₛ(e^(V/nVₜ) − 1). Each iteration replaces every junction with its tangent: a conductance in parallel with a current source. The engine then solves the linear system and repeats until the voltages stop moving (relative tolerance 10⁻³, absolute 1 µV).
   The exponential makes plain Newton overshoot badly, so the engine uses:
   - **SPICE junction-voltage limiting** (`pnjlim`), which caps how far a junction voltage can jump in one iteration;
   - **gmin stepping**, used if Newton still fails: it starts with every node tied to ground through a large conductance and relaxes towards the real circuit;
   - **source stepping**, the last resort: it ramps every source up from zero.

**3. Transient integration.** Capacitors and inductors become *companion models*, a conductance plus a source that carries the previous time step's state. Integration uses the **trapezoidal rule**, which is second-order accurate. At each source edge (a breakpoint) it switches to a short **backward-Euler** step to avoid the trapezoidal rule's numerical ringing. When Newton fails at a time step, the step is cut by a factor of four and retried.

**4. AC analysis.** The circuit is linearised around its DC operating point. Capacitors become admittances jωC and inductors impedances jωL. A complex-valued MNA system is then solved at each frequency of a logarithmic sweep.

**5. Linear algebra.** Dense LU decomposition with partial pivoting, in both real and complex versions. Hand-drawn circuits have tens of unknowns, so a dense solver is fast and simple to verify. A singular matrix is reported as a floating node or a loop of voltage sources, instead of failing silently.

The schematic side ([`src/ui/schematic.ts`](src/ui/schematic.ts)) turns drawings into nets with **union-find**. Wire ends join, a pin that lands mid-wire forms a T-junction, and net labels with the same name join even when no wire connects them.

## Accuracy

Every result is checked against **ngspice**, the open-source reference SPICE. `npm run compare` runs six benchmark circuits through both simulators. It interpolates ngspice's output onto Nodal's points and reports the worst-case difference:

| Circuit | Analysis | Quantity | Worst-case difference vs ngspice-42 |
|---|---|---|---|
| Common-emitter bias point (NPN) | DC operating point | node voltages | 0.0825 mV |
| Full-wave diode bridge, DC | DC operating point | node voltages | 0.0047 mV |
| Half-wave rectifier with smoothing capacitor | Transient | V(out) | 4.51 mV (0.04 % of swing) |
| Series RLC step response | Transient | V(b) | 0.08 mV (0.01 % of swing) |
| Common-emitter amplifier, frequency response | AC sweep | V(out) | 0.0063 dB, 0.020° |
| Third-order RC ladder low-pass | AC sweep | V(o3) | 0.0000 dB, 0.000° |

The unit tests ([`tests/`](tests)) also compare results with closed-form answers:
- the RC charging curve 1 − e^(−t/RC);
- the underdamped RLC step response;
- the Shockley equation for a diode and resistor, solved by bisection;
- the RC low-pass transfer function, matched within 10⁻⁶ dB;
- an RLC band-pass resonance;
- inverting op-amp gain;
- NPN and PNP bias points.

One bug the comparison caught: a single backward-Euler step at a source edge left a 1 % amplitude error in the RLC ringing. Keeping those steps 100 times shorter took the error to 0.01 %.

## Run it locally

```bash
npm install
npm run dev       # editor at http://localhost:5173
npm test          # 26 unit tests
npm run compare   # validation against ngspice (needs ngspice installed)
npm run build     # static site in dist/
```

## Project layout

```
src/engine/linalg.ts      dense real and complex LU solvers
src/engine/netlist.ts     SPICE netlist parser and engineering-unit formatting
src/engine/simulator.ts   MNA stamping, Newton-Raphson, transient and AC analyses
src/ui/schematic.ts       schematic model, connectivity (union-find), netlist export
src/ui/editor.ts          canvas editor: placing, wiring, dragging, undo
src/ui/scope.ts           oscilloscope and Bode plot renderer
scripts/compare-ngspice.ts  validation harness
tests/                    unit tests (Vitest)
```

## Limits

- Transistors use the Ebers-Moll transport model, without junction capacitances or the Early effect. The amplifier example therefore has no high-frequency roll-off.
- The op-amp is ideal (a high-gain voltage-controlled source): it does not saturate at the supply rails.
- Transient analysis uses a fixed maximum step, plus refinement at source edges. It has no local truncation-error control.

## Possible next steps

Junction capacitances for diodes and BJTs, MOSFETs, a sparse matrix solver for large circuits, and adaptive time stepping.

## Author

Radu-Ștefan Munteanu, Electronics Engineering student at the National University of Science and Technology POLITEHNICA Bucharest. [GitHub](https://github.com/radustst)

Released under the MIT License.
