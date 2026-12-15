/**
 * Dense linear solvers for the MNA system.
 * Circuits drawn by hand stay small (tens of unknowns), so dense LU with
 * partial pivoting is fast and simpler to verify than a sparse solver.
 */

export class SingularMatrixError extends Error {
  constructor(public readonly row: number) {
    super(`Matrix is singular at row ${row}`);
  }
}

/** Solves A x = b in place (A and b are overwritten). Returns x. */
export function solveReal(A: Float64Array[], b: Float64Array): Float64Array {
  const n = b.length;
  for (let k = 0; k < n; k++) {
    // Partial pivoting: pick the largest magnitude in column k.
    let p = k;
    let max = Math.abs(A[k][k]);
    for (let i = k + 1; i < n; i++) {
      const v = Math.abs(A[i][k]);
      if (v > max) {
        max = v;
        p = i;
      }
    }
    if (max < 1e-300) throw new SingularMatrixError(k);
    if (p !== k) {
      const tmp = A[k];
      A[k] = A[p];
      A[p] = tmp;
      const tb = b[k];
      b[k] = b[p];
      b[p] = tb;
    }
    const rowK = A[k];
    const pivot = rowK[k];
    for (let i = k + 1; i < n; i++) {
      const rowI = A[i];
      const f = rowI[k] / pivot;
      if (f === 0) continue;
      rowI[k] = 0;
      for (let j = k + 1; j < n; j++) rowI[j] -= f * rowK[j];
      b[i] -= f * b[k];
    }
  }
  const x = new Float64Array(n);
  for (let i = n - 1; i >= 0; i--) {
    let s = b[i];
    const row = A[i];
    for (let j = i + 1; j < n; j++) s -= row[j] * x[j];
    x[i] = s / row[i];
  }
  return x;
}

/** Complex system (A_re + j A_im)(x_re + j x_im) = b_re + j b_im. */
export function solveComplex(
  Ar: Float64Array[],
  Ai: Float64Array[],
  br: Float64Array,
  bi: Float64Array,
): { re: Float64Array; im: Float64Array } {
  const n = br.length;
  for (let k = 0; k < n; k++) {
    let p = k;
    let max = Math.hypot(Ar[k][k], Ai[k][k]);
    for (let i = k + 1; i < n; i++) {
      const v = Math.hypot(Ar[i][k], Ai[i][k]);
      if (v > max) {
        max = v;
        p = i;
      }
    }
    if (max < 1e-300) throw new SingularMatrixError(k);
    if (p !== k) {
      [Ar[k], Ar[p]] = [Ar[p], Ar[k]];
      [Ai[k], Ai[p]] = [Ai[p], Ai[k]];
      [br[k], br[p]] = [br[p], br[k]];
      [bi[k], bi[p]] = [bi[p], bi[k]];
    }
    const pr = Ar[k][k];
    const pi = Ai[k][k];
    const den = pr * pr + pi * pi;
    for (let i = k + 1; i < n; i++) {
      const ar = Ar[i][k];
      const ai = Ai[i][k];
      if (ar === 0 && ai === 0) continue;
      // f = a / pivot
      const fr = (ar * pr + ai * pi) / den;
      const fi = (ai * pr - ar * pi) / den;
      Ar[i][k] = 0;
      Ai[i][k] = 0;
      for (let j = k + 1; j < n; j++) {
        const kr = Ar[k][j];
        const ki = Ai[k][j];
        Ar[i][j] -= fr * kr - fi * ki;
        Ai[i][j] -= fr * ki + fi * kr;
      }
      const kbr = br[k];
      const kbi = bi[k];
      br[i] -= fr * kbr - fi * kbi;
      bi[i] -= fr * kbi + fi * kbr;
    }
  }
  const xr = new Float64Array(n);
  const xi = new Float64Array(n);
  for (let i = n - 1; i >= 0; i--) {
    let sr = br[i];
    let si = bi[i];
    for (let j = i + 1; j < n; j++) {
      sr -= Ar[i][j] * xr[j] - Ai[i][j] * xi[j];
      si -= Ar[i][j] * xi[j] + Ai[i][j] * xr[j];
    }
    const dr = Ar[i][i];
    const di = Ai[i][i];
    const den = dr * dr + di * di;
    xr[i] = (sr * dr + si * di) / den;
    xi[i] = (si * dr - sr * di) / den;
  }
  return { re: xr, im: xi };
}

export function zeros(n: number): Float64Array[] {
  const m: Float64Array[] = [];
  for (let i = 0; i < n; i++) m.push(new Float64Array(n));
  return m;
}
