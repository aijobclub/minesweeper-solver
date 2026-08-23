/*
 * Minesweeper probability solver — zero dependencies, pure ES module.
 *
 * Board representation (see README):
 *   -1 = unknown / covered
 *   -2 = flagged (treated as a known mine)
 *   0..8 = revealed cell showing that adjacent-mine count
 *
 * The whole point of this library is the part most naive solvers get wrong:
 * weighting each enumerated mine configuration by the *global* mine budget.
 * Two configurations of the same frontier are NOT equally likely if they spend
 * different numbers of mines, because the leftover mines still have to fit into
 * the cells outside the frontier — and the number of ways to do that is C(n, k),
 * which varies enormously with k. Details in the README.
 */

const NEIGHBOR_OFFSETS = [
  [-1, -1], [0, -1], [1, -1],
  [-1, 0], [1, 0],
  [-1, 1], [0, 1], [1, 1]
];

export const UNKNOWN = -1;
export const FLAG = -2;

/*
 * Enumeration budget. A component with more unknown cells than this falls back
 * to an approximation instead of enumerating 2^n configurations. 24 is chosen
 * because worst-case enumeration there is ~16.7M leaf visits, but real frontier
 * constraints prune so hard that observed work is orders of magnitude lower.
 * Exposed as an option so callers can trade accuracy for latency.
 */
/*
 * Enumeration cutoff per component.
 *
 * Was 24, which sounded safe and was not: measured over 200 random Beginner
 * (9x9) positions, *every single one* exceeded it and fell back to the
 * mean-field approximation. A cutoff that the smallest standard board never
 * clears isn't a safety valve, it's the default path.
 *
 * 32 is not a guess either — at this size exhaustive enumeration is actually
 * *faster* than approximating (~1.7ms vs ~3ms), because constraint pruning
 * kills most branches immediately. The approximation only earns its keep on
 * genuinely large Expert frontiers.
 */
const DEFAULT_MAX_COMPONENT_CELLS = 32;

/* ---------------------------------------------------------------- helpers */

function isUnknown(v) { return v === UNKNOWN; }
function isFlag(v) { return v === FLAG; }
function isNumber(v) { return v >= 0 && v <= 8; }

/*
 * Binomial coefficients as floats. Expert boards reach C(480, 99), which is
 * ~10^100 — far past Number.MAX_SAFE_INTEGER but comfortably inside the double
 * exponent range (max ~1.8e308). We only ever use these as relative weights and
 * immediately normalize, so float rounding at the 15th significant digit is
 * irrelevant to the output probabilities.
 *
 * BigInt would be exact but ~100x slower and would still need a float division
 * at the end. Not worth it for a value we normalize away.
 */
const binomCache = new Map();
function binom(n, k) {
  if (k < 0 || k > n || n < 0) return 0;
  if (k === 0 || k === n) return 1;
  const key = n * 1024 + k;
  const hit = binomCache.get(key);
  if (hit !== undefined) return hit;
  // Multiplicative formula, iterating over min(k, n-k) terms. Interleaving the
  // multiply and divide keeps intermediates small and each step is exact while
  // the running value stays integral.
  const kk = Math.min(k, n - k);
  let result = 1;
  for (let i = 0; i < kk; i++) {
    result = (result * (n - i)) / (i + 1);
  }
  binomCache.set(key, result);
  return result;
}

/*
 * Validate and normalize the input grid. We accept a plain 2D array and copy
 * nothing — but we do fail loudly on ragged rows, because a ragged board
 * silently produces garbage neighbor lookups that are miserable to debug.
 */
function normalizeBoard(board) {
  if (!Array.isArray(board) || board.length === 0 || !Array.isArray(board[0])) {
    throw new TypeError('board must be a non-empty 2D array');
  }
  const rows = board.length;
  const cols = board[0].length;
  for (let y = 0; y < rows; y++) {
    if (!Array.isArray(board[y]) || board[y].length !== cols) {
      throw new TypeError(`board row ${y} has inconsistent length`);
    }
    for (let x = 0; x < cols; x++) {
      const v = board[y][x];
      if (!Number.isInteger(v) || v < -2 || v > 8) {
        throw new TypeError(`board[${y}][${x}] = ${v} is not a valid cell value`);
      }
    }
  }
  return { rows, cols };
}

function neighborsOf(x, y, cols, rows) {
  const out = [];
  for (let i = 0; i < NEIGHBOR_OFFSETS.length; i++) {
    const nx = x + NEIGHBOR_OFFSETS[i][0];
    const ny = y + NEIGHBOR_OFFSETS[i][1];
    if (nx >= 0 && ny >= 0 && nx < cols && ny < rows) out.push(ny * cols + nx);
  }
  return out;
}

/* ------------------------------------------------------- constraint model */

/*
 * Turn every revealed number into a constraint: "exactly K mines among these
 * unknown cells", where K = number - adjacent flags. Flags are treated as known
 * mines and removed from the variable set, which is what lets a partially
 * flagged board still solve correctly.
 */
function extractConstraints(board, cols, rows) {
  const constraints = [];
  const frontierSet = new Set();
  let contradiction = null;

  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const v = board[y][x];
      if (!isNumber(v)) continue;
      const nb = neighborsOf(x, y, cols, rows);
      const cells = [];
      let flags = 0;
      for (let i = 0; i < nb.length; i++) {
        const nv = board[Math.floor(nb[i] / cols)][nb[i] % cols];
        if (isUnknown(nv)) cells.push(nb[i]);
        else if (isFlag(nv)) flags++;
      }
      const need = v - flags;
      // A constraint with no unknown cells is already satisfied (or violated);
      // either way it constrains nothing, so it must not enter the system.
      if (cells.length === 0) {
        if (need !== 0) {
          contradiction = contradiction ||
            `cell (${x},${y}) shows ${v} but has ${flags} flags and no unknown neighbors`;
        }
        continue;
      }
      if (need < 0 || need > cells.length) {
        contradiction = contradiction ||
          `cell (${x},${y}) shows ${v} with ${flags} flags — requires ${need} mines among ${cells.length} unknown neighbors`;
        continue;
      }
      constraints.push({ cells, need });
      for (let i = 0; i < cells.length; i++) frontierSet.add(cells[i]);
    }
  }
  return { constraints, frontierSet, contradiction };
}

/*
 * Split constraints into connected components via union-find over shared cells.
 * This is the single most important performance lever: an expert board has a
 * frontier of 40-60 unknown cells (2^60 configurations globally), but it almost
 * always decomposes into components of 5-15 cells that enumerate instantly.
 */
function splitComponents(constraints, frontierCells) {
  const parent = new Map();
  function find(a) {
    let r = a;
    while (parent.get(r) !== r) r = parent.get(r);
    // Path compression — frontier chains along a wall can get long.
    while (parent.get(a) !== r) { const nx = parent.get(a); parent.set(a, r); a = nx; }
    return r;
  }
  function union(a, b) {
    const ra = find(a), rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  }

  for (const c of frontierCells) parent.set(c, c);
  for (const con of constraints) {
    for (let i = 1; i < con.cells.length; i++) union(con.cells[0], con.cells[i]);
  }

  const byRoot = new Map();
  for (const con of constraints) {
    const root = find(con.cells[0]);
    let g = byRoot.get(root);
    if (!g) { g = { constraints: [], cells: new Set() }; byRoot.set(root, g); }
    g.constraints.push(con);
    for (let i = 0; i < con.cells.length; i++) g.cells.add(con.cells[i]);
  }
  return [...byRoot.values()].map((g) => ({
    constraints: g.constraints,
    cells: [...g.cells]
  }));
}

/* ------------------------------------------------------------ enumeration */

/*
 * Exhaustively enumerate valid mine assignments for one component.
 *
 * Returns tallies indexed by mine count k:
 *   total[k]        = number of valid configurations using exactly k mines
 *   perCell[i][k]   = number of those in which local cell i is a mine
 *
 * Keeping the tallies *split by k* (rather than collapsing to a single count)
 * is what makes global mine-count weighting possible later. Collapsing here is
 * exactly the bug this library exists to avoid.
 */
function enumerateComponent(component, cols) {
  const cells = component.cells;
  const n = cells.length;
  const indexOf = new Map();
  for (let i = 0; i < n; i++) indexOf.set(cells[i], i);

  // Re-express constraints over local indices.
  const cons = component.constraints.map((c) => ({
    idx: c.cells.map((cell) => indexOf.get(cell)),
    need: c.need
  }));

  /*
   * Order cells so that each constraint's cells are contiguous-ish: we assign
   * in an order that lets constraints "close" (all their cells assigned) as
   * early as possible, so violations are detected near the top of the tree
   * rather than at depth n. Ordering by first appearance across constraints is
   * a cheap heuristic that captures most of the win.
   */
  const order = [];
  const seen = new Uint8Array(n);
  for (const c of cons) {
    for (const i of c.idx) if (!seen[i]) { seen[i] = 1; order.push(i); }
  }
  for (let i = 0; i < n; i++) if (!seen[i]) order.push(i);
  const position = new Int32Array(n);
  for (let p = 0; p < n; p++) position[order[p]] = p;

  // For each constraint, the depth at which its last cell gets assigned. Once
  // depth passes that point the constraint must be exactly satisfied.
  const consClosedAt = cons.map((c) => Math.max(...c.idx.map((i) => position[i])));
  // Bucket constraints by their closing depth for O(1) lookup during descent.
  const closingAt = Array.from({ length: n }, () => []);
  cons.forEach((c, ci) => closingAt[consClosedAt[ci]].push(ci));
  // Constraints touching each cell, so we can update running sums incrementally.
  const consOfCell = Array.from({ length: n }, () => []);
  cons.forEach((c, ci) => c.idx.forEach((i) => consOfCell[i].push(ci)));
  // Remaining unassigned cell count per constraint, for the upper-bound prune.
  const remainingSlots = cons.map((c) => c.idx.length);

  const total = new Float64Array(n + 1);
  const perCell = Array.from({ length: n }, () => new Float64Array(n + 1));

  const assign = new Int8Array(n);
  const running = new Int32Array(cons.length); // mines placed so far per constraint
  const slotsLeft = Int32Array.from(remainingSlots);

  function descend(depth, mines) {
    if (depth === n) {
      total[mines] += 1;
      for (let i = 0; i < n; i++) if (assign[i]) perCell[i][mines] += 1;
      return;
    }
    const cell = order[depth];
    const touching = consOfCell[cell];

    for (let val = 0; val <= 1; val++) {
      assign[cell] = val;
      for (let t = 0; t < touching.length; t++) {
        running[touching[t]] += val;
        slotsLeft[touching[t]] -= 1;
      }

      let ok = true;
      // Prune: a constraint can never recover if it already has too many mines,
      // or if every remaining slot filled still cannot reach its target.
      for (let t = 0; t < touching.length; t++) {
        const ci = touching[t];
        if (running[ci] > cons[ci].need ||
            running[ci] + slotsLeft[ci] < cons[ci].need) { ok = false; break; }
      }
      // Constraints that close at this depth must now match exactly.
      if (ok) {
        const closing = closingAt[depth];
        for (let t = 0; t < closing.length; t++) {
          if (running[closing[t]] !== cons[closing[t]].need) { ok = false; break; }
        }
      }
      if (ok) descend(depth + 1, mines + val);

      for (let t = 0; t < touching.length; t++) {
        running[touching[t]] -= val;
        slotsLeft[touching[t]] += 1;
      }
    }
    assign[cell] = 0;
  }

  descend(0, 0);
  return { cells, total, perCell, exact: true, maxMines: n };
}

/*
 * Fallback for oversized components. Rather than enumerating, we run a local
 * iterative estimate: each cell's probability starts at the average density
 * implied by its constraints, then we relax a few rounds so that constraints
 * with strong evidence (a nearly-satisfied constraint) pull their cells toward
 * 0 or 1. This is emphatically an approximation — `exact: false` is surfaced in
 * the result so callers can tell the difference.
 *
 * Also runs exact single-constraint deduction first (a constraint with need=0
 * or need=cells.length is certain regardless of size), so trivially-decidable
 * cells inside a huge component are still reported as certain.
 */
function approximateComponent(component) {
  const cells = component.cells;
  const n = cells.length;
  const indexOf = new Map();
  for (let i = 0; i < n; i++) indexOf.set(cells[i], i);
  const cons = component.constraints.map((c) => ({
    idx: c.cells.map((cell) => indexOf.get(cell)),
    need: c.need
  }));

  const p = new Float64Array(n).fill(0.5);
  const certain = new Int8Array(n).fill(-1); // -1 unknown, 0 safe, 1 mine

  // Exact trivial deduction, iterated to a fixpoint: settling one constraint
  // can make a neighbor trivial too, so a single pass is not enough.
  let changed = true;
  let guard = 0;
  while (changed && guard++ < n + 2) {
    changed = false;
    for (const c of cons) {
      let need = c.need;
      const open = [];
      for (const i of c.idx) {
        if (certain[i] === 1) need--;
        else if (certain[i] === -1) open.push(i);
      }
      if (open.length === 0) continue;
      if (need === 0) {
        for (const i of open) if (certain[i] !== 0) { certain[i] = 0; changed = true; }
      } else if (need === open.length) {
        for (const i of open) if (certain[i] !== 1) { certain[i] = 1; changed = true; }
      }
    }
  }

  for (let i = 0; i < n; i++) if (certain[i] !== -1) p[i] = certain[i];

  // Relaxation for the rest. Each constraint redistributes its residual mine
  // budget evenly over its still-uncertain cells; we average a cell's estimate
  // across the constraints that touch it. Converges fast and stays in [0,1].
  for (let round = 0; round < 12; round++) {
    const acc = new Float64Array(n);
    const cnt = new Int32Array(n);
    for (const c of cons) {
      let residual = c.need;
      const open = [];
      for (const i of c.idx) {
        if (certain[i] !== -1) residual -= certain[i];
        else { open.push(i); }
      }
      if (open.length === 0) continue;
      // Subtract the current estimate of the other open cells to get this
      // cell's share, then clamp — this is the mean-field step.
      let sumOpen = 0;
      for (const i of open) sumOpen += p[i];
      for (const i of open) {
        const others = sumOpen - p[i];
        let est = residual - others;
        if (est < 0) est = 0;
        if (est > 1) est = 1;
        acc[i] += est;
        cnt[i] += 1;
      }
    }
    for (let i = 0; i < n; i++) {
      if (certain[i] !== -1) continue;
      if (cnt[i] > 0) p[i] = acc[i] / cnt[i];
    }
  }

  // Expected mine usage of the component — needed so the outside-cell estimate
  // stays consistent with the global budget even in approximate mode.
  let expected = 0;
  for (let i = 0; i < n; i++) expected += p[i];

  return { cells, approxProbs: p, expectedMines: expected, exact: false };
}

/* --------------------------------------------------- global-count weighting */

/*
 * THE CORE OF THIS LIBRARY.
 *
 * Each exact component i contributes a vector total_i[k] = "# of valid local
 * configurations using exactly k mines". Configurations across components are
 * independent, so the number of global frontier configurations using exactly T
 * mines is the convolution of those vectors.
 *
 * A global configuration also has to place the leftover (R - T) mines among the
 * U cells that no constraint touches. There are C(U, R-T) ways to do that, and
 * every one is a distinct, equally likely board. So the weight of a frontier
 * configuration using T mines is proportional to C(U, R-T) — NOT to 1.
 *
 * That factor is the whole difference. On a board where the frontier can use
 * either 1 or 2 mines and only 2 mines remain over 30 outside cells, the
 * 1-mine configurations get weight C(30,1)=30 and the 2-mine ones get
 * C(30,0)=1. Treating them as equally likely is off by 30x.
 */
function combineComponents(exactComponents, outsideCount, remainingMines) {
  // Convolve component mine-count vectors into a global distribution.
  let dist = new Float64Array(1);
  dist[0] = 1;
  for (const comp of exactComponents) {
    const next = new Float64Array(dist.length + comp.maxMines);
    for (let a = 0; a < dist.length; a++) {
      const da = dist[a];
      if (da === 0) continue;
      for (let b = 0; b < comp.total.length; b++) {
        if (comp.total[b] === 0) continue;
        next[a + b] += da * comp.total[b];
      }
    }
    dist = next;
  }

  // Weight each total-mine-count T by the number of ways to spread the leftover
  // mines over the untouched cells, then keep only feasible T.
  const weightOfTotal = new Float64Array(dist.length);
  let grandTotal = 0;
  for (let T = 0; T < dist.length; T++) {
    if (dist[T] === 0) continue;
    const leftover = remainingMines - T;
    if (leftover < 0 || leftover > outsideCount) continue; // infeasible
    const w = binom(outsideCount, leftover);
    weightOfTotal[T] = w;
    grandTotal += dist[T] * w;
  }

  return { dist, weightOfTotal, grandTotal };
}

/*
 * With the global distribution known, a cell's probability is
 *
 *   P(cell is mine) = Σ_T [ weight(T) · N(cell mine, total T) ] / Σ_T [ weight(T) · N(total T) ]
 *
 * N(cell mine, total T) requires knowing, for each component, how the *other*
 * components can make up the remaining mines. We get that by dividing the
 * global convolution by this component's contribution (deconvolution), which is
 * exact here because polynomial division by a vector with nonzero leading term
 * is well-defined — but deconvolution is numerically touchy, so we instead
 * recompute the convolution of all *other* components directly. Component
 * counts are small (typically < 10), so the O(C²) cost is negligible and we
 * keep full numerical stability.
 */
function convolveExcept(exactComponents, skipIndex) {
  let dist = new Float64Array(1);
  dist[0] = 1;
  for (let i = 0; i < exactComponents.length; i++) {
    if (i === skipIndex) continue;
    const comp = exactComponents[i];
    const next = new Float64Array(dist.length + comp.maxMines);
    for (let a = 0; a < dist.length; a++) {
      const da = dist[a];
      if (da === 0) continue;
      for (let b = 0; b < comp.total.length; b++) {
        if (comp.total[b] === 0) continue;
        next[a + b] += da * comp.total[b];
      }
    }
    dist = next;
  }
  return dist;
}

/* -------------------------------------------------------------- public API */

/**
 * Solve a minesweeper board for per-cell mine probabilities.
 *
 * @param {number[][]} board 2D array: -1 unknown, -2 flag, 0..8 revealed number
 * @param {object} [options]
 * @param {number} [options.totalMines] total mines on the board. Strongly
 *        recommended — without it the global mine-count constraint cannot be
 *        applied and probabilities fall back to unweighted enumeration.
 * @param {number} [options.maxComponentCells=24] enumeration cutoff per component
 * @returns {{
 *   probabilities: number[][], safe: {x,y}[], mines: {x,y}[],
 *   bestGuess: {x,y,p}|null, stats: object
 * }}
 */
export function solve(board, options = {}) {
  const { rows, cols } = normalizeBoard(board);
  const maxComponentCells = options.maxComponentCells ?? DEFAULT_MAX_COMPONENT_CELLS;
  const hasTotal = Number.isInteger(options.totalMines);

  // probabilities: null for known cells (revealed or flagged), number otherwise.
  const probabilities = Array.from({ length: rows }, () => new Array(cols).fill(null));

  const { constraints, frontierSet, contradiction } = extractConstraints(board, cols, rows);

  // Count flags and unknowns up front — needed for the global budget.
  let flagCount = 0;
  const unknownCells = [];
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const v = board[y][x];
      if (isFlag(v)) flagCount++;
      else if (isUnknown(v)) unknownCells.push(y * cols + x);
    }
  }

  const remainingMines = hasTotal ? options.totalMines - flagCount : null;

  const stats = {
    components: 0,
    approximated: 0,
    frontierCells: frontierSet.size,
    outsideCells: unknownCells.length - frontierSet.size,
    remainingMines,
    globalConstraintApplied: false,
    budgetRelaxed: false,
    contradiction
  };

  if (contradiction) {
    // An inconsistent board has no valid configurations; returning uniform
    // nulls would be a lie. We surface the contradiction and mark everything
    // unknown rather than inventing numbers.
    return { probabilities, safe: [], mines: [], bestGuess: null, stats };
  }

  if (hasTotal && (remainingMines < 0 || remainingMines > unknownCells.length)) {
    stats.contradiction =
      `remaining mines ${remainingMines} cannot fit in ${unknownCells.length} unknown cells`;
    return { probabilities, safe: [], mines: [], bestGuess: null, stats };
  }

  // No constraints at all (e.g. a fresh board): every unknown cell is uniform.
  if (constraints.length === 0) {
    const p = hasTotal && unknownCells.length > 0
      ? remainingMines / unknownCells.length
      : null;
    for (const c of unknownCells) probabilities[Math.floor(c / cols)][c % cols] = p;
    return finalize(probabilities, rows, cols, stats, board);
  }

  const components = splitComponents(constraints, frontierSet);
  stats.components = components.length;

  const exactComponents = [];
  const approxComponents = [];
  for (const comp of components) {
    if (comp.cells.length <= maxComponentCells) {
      exactComponents.push(enumerateComponent(comp, cols));
    } else {
      approxComponents.push(approximateComponent(comp));
      stats.approximated++;
    }
  }

  // Mines expected to be consumed by components we could not enumerate. We
  // subtract them from the budget so the exact components and outside cells
  // still see a sensible remaining count.
  let approxExpected = 0;
  for (const a of approxComponents) approxExpected += a.expectedMines;

  const outsideCount = stats.outsideCells;

  /*
   * Effective budget for the exact part. Rounding matters: the convolution is
   * indexed by integer mine counts, so we use the rounded value but keep the
   * fractional remainder in mind when computing outside-cell probability.
   */
  let effectiveRemaining = hasTotal
    ? Math.max(0, Math.round(remainingMines - approxExpected))
    : null;

  if (hasTotal) stats.globalConstraintApplied = true;

  let outsideProb = null;

  if (exactComponents.length > 0) {
    if (hasTotal) {
      let { grandTotal } = combineComponents(exactComponents, outsideCount, effectiveRemaining);

      /*
       * Zero total weight means no assignment hits this exact budget. There are
       * two very different reasons for that, and conflating them was a real bug:
       *
       *  a) Approximated components made the budget an ESTIMATE. Their expected
       *     mine usage is fractional and gets rounded, so the leftover handed to
       *     the exact components can easily be off by one and land on an
       *     unreachable parity/range. This is normal on expert boards and must
       *     NOT be reported as a contradiction.
       *  b) The board genuinely admits no solution.
       *
       * So when approximation is in play we relax outward to the nearest budget
       * that is actually achievable, and only declare a contradiction if nothing
       * in the whole feasible range works.
       */
      if (grandTotal === 0 && approxComponents.length > 0) {
        let maxFrontier = 0;
        for (const c of exactComponents) maxFrontier += c.maxMines;
        const limit = Math.min(maxFrontier, remainingMines);
        for (let delta = 1; delta <= limit + outsideCount && grandTotal === 0; delta++) {
          for (const cand of [effectiveRemaining - delta, effectiveRemaining + delta]) {
            if (cand < 0 || cand > remainingMines) continue;
            const t = combineComponents(exactComponents, outsideCount, cand).grandTotal;
            if (t > 0) { effectiveRemaining = cand; grandTotal = t; break; }
          }
        }
        if (grandTotal > 0) stats.budgetRelaxed = true;
      }

      if (grandTotal === 0) {
        stats.contradiction = 'no valid configuration satisfies the global mine count';
        return { probabilities, safe: [], mines: [], bestGuess: null, stats };
      }

      // Expected number of mines consumed by the exact frontier, so we can give
      // the outside cells a probability consistent with the same weighting.
      let expectedFrontierMines = 0;

      for (let ci = 0; ci < exactComponents.length; ci++) {
        const comp = exactComponents[ci];
        const others = convolveExcept(exactComponents, ci);

        /*
         * For each local mine count k of this component, the total weight of
         * global configurations in which this component uses exactly k mines:
         *   W[k] = Σ_j others[j] · C(U, R - k - j)
         * Then P(cell) = Σ_k perCell[cell][k] · W[k] / Σ_k total[k] · W[k].
         */
        const W = new Float64Array(comp.total.length);
        for (let k = 0; k < comp.total.length; k++) {
          if (comp.total[k] === 0) continue;
          let w = 0;
          for (let j = 0; j < others.length; j++) {
            if (others[j] === 0) continue;
            const leftover = effectiveRemaining - k - j;
            if (leftover < 0 || leftover > outsideCount) continue;
            w += others[j] * binom(outsideCount, leftover);
          }
          W[k] = w;
        }

        let denom = 0;
        for (let k = 0; k < comp.total.length; k++) denom += comp.total[k] * W[k];

        for (let i = 0; i < comp.cells.length; i++) {
          let num = 0;
          for (let k = 0; k < comp.total.length; k++) num += comp.perCell[i][k] * W[k];
          const p = denom > 0 ? num / denom : 0;
          const cell = comp.cells[i];
          probabilities[Math.floor(cell / cols)][cell % cols] = p;
          expectedFrontierMines += p;
        }
      }

      // Outside cells share the leftover budget uniformly. Every outside cell is
      // interchangeable (no constraint distinguishes them), so this is exact
      // given the expected leftover.
      if (outsideCount > 0) {
        const leftover = remainingMines - approxExpected - expectedFrontierMines;
        outsideProb = Math.min(1, Math.max(0, leftover / outsideCount));
      }
    } else {
      /*
       * No total mine count supplied: fall back to unweighted enumeration
       * (every configuration equally likely). Documented as less accurate —
       * this is precisely the naive behavior the library warns about, kept only
       * so the solver still works when the caller genuinely does not know the
       * mine count.
       */
      for (const comp of exactComponents) {
        let denom = 0;
        for (let k = 0; k < comp.total.length; k++) denom += comp.total[k];
        for (let i = 0; i < comp.cells.length; i++) {
          let num = 0;
          for (let k = 0; k < comp.total.length; k++) num += comp.perCell[i][k];
          const cell = comp.cells[i];
          probabilities[Math.floor(cell / cols)][cell % cols] = denom > 0 ? num / denom : 0;
        }
      }
    }
  }

  /*
   * Write approximate components' probabilities — and remember which cells
   * they cover.
   *
   * These values come from a mean-field relaxation, not from enumeration.
   * They are estimates. Without the set below, `finalize` would happily snap
   * an estimated 0.9999999999 to 1 and publish it in `mines` — i.e. present a
   * guess as a proof. Observed in practice: a 10-mine board reporting six
   * "proven mines" of which only two were real, with probabilities summing to
   * 13.96. A caller painting those red/green would be telling a player to
   * click a mine.
   *
   * Certainty must only ever come from exhaustive enumeration.
   */
  const approxCells = new Set();
  for (const comp of approxComponents) {
    for (let i = 0; i < comp.cells.length; i++) {
      const cell = comp.cells[i];
      approxCells.add(cell);
      probabilities[Math.floor(cell / cols)][cell % cols] = comp.approxProbs[i];
    }
  }

  // Outside cells.
  if (outsideCount > 0) {
    if (outsideProb === null && hasTotal) {
      let frontierExpected = approxExpected;
      for (let y = 0; y < rows; y++) {
        for (let x = 0; x < cols; x++) {
          const p = probabilities[y][x];
          if (p !== null && frontierSet.has(y * cols + x)) frontierExpected += p;
        }
      }
      outsideProb = Math.min(1, Math.max(0,
        (remainingMines - frontierExpected) / outsideCount));
    }
    for (const c of unknownCells) {
      if (frontierSet.has(c)) continue;
      probabilities[Math.floor(c / cols)][c % cols] = outsideProb;
    }
  }

  return finalize(probabilities, rows, cols, stats, board, approxCells);
}

/*
 * Collect certain cells and pick a best guess.
 *
 * EPS absorbs float noise from the weighting arithmetic: a cell that is truly
 * safe can come back as 3e-17 rather than exactly 0. Reporting it as "probably
 * safe" instead of "safe" would make the library useless for its main job, so
 * we snap near-certain values. 1e-9 is far below any genuine probability that
 * arises from realistic board sizes.
 */
const EPS = 1e-9;

function finalize(probabilities, rows, cols, stats, board, approxCells) {
  const safe = [];
  const mines = [];
  let best = null;
  const approx = approxCells || new Set();

  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const p = probabilities[y][x];
      if (p === null) continue;
      /*
       * If ANY component was approximated, no cell on the board earns a
       * certainty — not even one in a fully enumerated component.
       *
       * The first attempt at this fix only skipped cells inside approximated
       * components. Measured against known mine positions over 12 boards that
       * triggered approximation, 65 of 244 claimed certainties were still
       * wrong. The reason: an approximated component contributes only an
       * *estimated* mine count to the global budget, and every exact
       * component divides by that same budget. A wrong budget makes exact
       * enumeration produce confident, wrong numbers. Contamination is global,
       * so the guard has to be global.
       *
       * Probabilities are still reported for every cell — callers can render
       * the gradient and pick a best guess. What is withheld is the claim
       * "this is proven", which is the only part that gets someone killed.
       */
      if (approx.size > 0) continue;
      if (p <= EPS) {
        probabilities[y][x] = 0;
        safe.push({ x, y });
      } else if (p >= 1 - EPS) {
        probabilities[y][x] = 1;
        mines.push({ x, y });
      }
    }
  }

  /*
   * Best guess = lowest probability cell. Prefer a proven-safe cell when one
   * exists (p=0 wins by definition). Ties are broken toward cells with more
   * revealed neighbors, because opening next to existing information is more
   * likely to yield further deductions than opening into the void — a small but
   * real win in playing strength.
   */
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const p = probabilities[y][x];
      if (p === null) continue;
      if (best === null || p < best.p - EPS) {
        best = { x, y, p };
      } else if (Math.abs(p - best.p) <= EPS) {
        if (revealedNeighborCount(board, x, y, cols, rows) >
            revealedNeighborCount(board, best.x, best.y, cols, rows)) {
          best = { x, y, p };
        }
      }
    }
  }

  return { probabilities, safe, mines, bestGuess: best, stats };
}

function revealedNeighborCount(board, x, y, cols, rows) {
  const nb = neighborsOf(x, y, cols, rows);
  let n = 0;
  for (const c of nb) {
    if (isNumber(board[Math.floor(c / cols)][c % cols])) n++;
  }
  return n;
}

/**
 * Convenience: render a probability grid as text. Used by the demo, exported
 * because it is genuinely handy when debugging your own boards.
 */
export function formatProbabilities(board, result, { decimals = 2 } = {}) {
  const rows = board.length;
  const cols = board[0].length;
  const width = decimals + 3;
  const out = [];
  for (let y = 0; y < rows; y++) {
    const parts = [];
    for (let x = 0; x < cols; x++) {
      const v = board[y][x];
      const p = result.probabilities[y][x];
      let s;
      if (v === FLAG) s = 'F';
      else if (v >= 0) s = String(v);
      else if (p === null) s = '?';
      else if (p === 0) s = '.';
      else if (p === 1) s = '*';
      else s = p.toFixed(decimals).replace(/^0/, '');
      parts.push(s.padStart(width));
    }
    out.push(parts.join(''));
  }
  return out.join('\n');
}

export default solve;
