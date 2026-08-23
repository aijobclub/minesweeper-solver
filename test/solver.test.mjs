import test from 'node:test';
import assert from 'node:assert/strict';
import { solve, formatProbabilities, UNKNOWN, FLAG } from '../src/solver.js';

/* ------------------------------------------------------------------ utils */

const U = UNKNOWN;
const F = FLAG;

function approx(actual, expected, msg, eps = 1e-9) {
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${msg}: expected ${expected}, got ${actual}`
  );
}

/*
 * Independent ground truth. Enumerates EVERY way to place exactly `totalMines`
 * mines over all unknown cells and keeps the ones consistent with every clue.
 * Deliberately naive and slow — it shares no code path with the solver, so
 * agreement between the two is real evidence rather than a tautology.
 */
const OFF = [[-1,-1],[0,-1],[1,-1],[-1,0],[1,0],[-1,1],[0,1],[1,1]];
function bruteForce(board, totalMines) {
  const rows = board.length, cols = board[0].length;
  const unknown = [];
  let flags = 0;
  const mine = Array.from({ length: rows }, () => Array(cols).fill(false));
  for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
    if (board[y][x] === U) unknown.push([x, y]);
    else if (board[y][x] === F) { flags++; mine[y][x] = true; }
  }
  const need = totalMines - flags;
  const n = unknown.length;
  const cnt = new Array(n).fill(0);
  let tot = 0;
  const chosen = [];
  (function rec(start, left) {
    if (left === 0) {
      for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
        const v = board[y][x];
        if (v < 0) continue;
        let s = 0;
        for (const [dx, dy] of OFF) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue;
          if (mine[ny][nx]) s++;
        }
        if (s !== v) return;
      }
      tot++;
      for (const i of chosen) cnt[i]++;
      return;
    }
    for (let i = start; i <= n - left; i++) {
      const [x, y] = unknown[i];
      mine[y][x] = true; chosen.push(i);
      rec(i + 1, left - 1);
      chosen.pop(); mine[y][x] = false;
    }
  })(0, need);
  const probs = Array.from({ length: rows }, () => Array(cols).fill(null));
  for (let i = 0; i < n; i++) {
    const [x, y] = unknown[i];
    probs[y][x] = tot ? cnt[i] / tot : null;
  }
  return { probs, total: tot };
}

function assertMatchesBruteForce(board, totalMines, msg) {
  const bf = bruteForce(board, totalMines);
  assert.ok(bf.total > 0, `${msg}: brute force found no valid boards (bad fixture)`);
  const r = solve(board, { totalMines });
  assert.equal(r.stats.contradiction, null, `${msg}: unexpected contradiction`);
  for (let y = 0; y < board.length; y++) {
    for (let x = 0; x < board[0].length; x++) {
      const expected = bf.probs[y][x];
      if (expected === null) continue;
      approx(r.probabilities[y][x], expected, `${msg} at (${x},${y})`);
    }
  }
  return r;
}

/* ------------------------------------------------- basic pattern deduction */

test('1-1 wall pattern proves a safe cell and a 50/50', () => {
  /*
   * HAND-VERIFIED.
   *   row0:  a  b  c  d      (all unknown)
   *   row1:  1  1  ?  ?
   *   row2:  0  0  ?  ?
   *
   * Clue (0,1)=1 sees unknowns {a,b}          -> exactly 1 mine
   * Clue (1,1)=1 sees unknowns {a,b,c,(2,1),(2,2)} -> exactly 1 mine
   * The second constraint is a superset of the first, and both need exactly 1,
   * so every cell in the difference must be safe: c, (2,1), (2,2) are all 0.
   * The single mine sits in {a,b} with no way to distinguish them -> 0.5 each.
   */
  const board = [
    [U, U, U, U],
    [1, 1, U, U],
    [0, 0, U, U],
  ];
  const r = solve(board, { totalMines: 2 });

  approx(r.probabilities[0][0], 0.5, 'a');
  approx(r.probabilities[0][1], 0.5, 'b');
  approx(r.probabilities[0][2], 0, 'c is provably safe');
  approx(r.probabilities[1][2], 0, '(2,1) is provably safe');
  approx(r.probabilities[2][2], 0, '(2,2) is provably safe');

  const safeKeys = r.safe.map((s) => `${s.x},${s.y}`).sort();
  assert.deepEqual(safeKeys, ['2,1', '2,2'].concat(['2,0']).sort());
  assert.equal(r.bestGuess.p, 0, 'best guess should be a proven-safe cell');
});

test('a fully determined corner yields certain mines and certain safes', () => {
  /*
   * HAND-VERIFIED. A "1" clue whose only unknown neighbor must be the mine.
   *   row0:  1  1
   *   row1:  1  U
   * The single unknown at (1,1) touches three clues that each read 1, and it is
   * their only unknown neighbor, so it is certainly a mine.
   */
  const board = [
    [1, 1],
    [1, U],
  ];
  const r = solve(board, { totalMines: 1 });
  approx(r.probabilities[1][1], 1, 'the lone unknown must be the mine');
  assert.deepEqual(r.mines, [{ x: 1, y: 1 }]);
  assert.equal(r.safe.length, 0);
});

test('deduced cells match brute force on the 1-2-1 pattern', () => {
  /*
   * The classic 1-2-1: against a wall the pattern resolves to mine-safe-mine.
   *   row0:  a  b  c
   *   row1:  1  2  1
   *   row2:  0  0  0
   * Clue(0,1)=1 -> {a,b} has 1
   * Clue(1,1)=2 -> {a,b,c} has 2
   * Clue(2,1)=1 -> {b,c} has 1
   * Only solution: a=1, b=0, c=1.
   */
  const board = [
    [U, U, U],
    [1, 2, 1],
    [0, 0, 0],
  ];
  const r = assertMatchesBruteForce(board, 2, '1-2-1');
  approx(r.probabilities[0][0], 1, 'a is a mine');
  approx(r.probabilities[0][1], 0, 'b is safe');
  approx(r.probabilities[0][2], 1, 'c is a mine');
  assert.equal(r.mines.length, 2);
  assert.equal(r.safe.length, 1);
});

/* ------------------------------------------- THE global mine-count evidence */

test('global mine count turns the naive best guess into a certain mine', () => {
  /*
   * THE HEADLINE CASE — hand-verified, and the reason this library exists.
   *
   *   row0:  .  1  .  .  .
   *   row1:  .  .  X  .  .
   *   row2:  .  .  .  1  .
   *   (X marks cell (2,1); "." is unknown, digits are revealed clues)
   *
   * totalMines = 1.
   *
   * Clue (1,0)=1 needs exactly one mine among its 8 neighbours.
   * Clue (3,2)=1 needs exactly one mine among its 8 neighbours.
   * With only ONE mine on the entire board, a single cell has to satisfy both
   * clues at once — so it must lie in the intersection of the two
   * neighbourhoods. That intersection is exactly {(2,1)}.
   * Therefore (2,1) is a mine with probability 1, and every other unknown cell
   * on the board is provably safe (probability 0).
   *
   * A solver that enumerates each component independently and averages
   * configurations WITHOUT the global mine budget cannot see this: it treats
   * the two clues as separate 1-mine problems and reports (2,1) at ~0.059 --
   * the LOWEST value on the board, i.e. it would confidently recommend
   * clicking the one cell that is guaranteed to lose the game.
   */
  const board = [
    [U, 1, U, U, U],
    [U, U, U, U, U],
    [U, U, U, 1, U],
  ];

  const r = solve(board, { totalMines: 1 });

  approx(r.probabilities[1][2], 1, '(2,1) must be the mine');
  assert.deepEqual(r.mines, [{ x: 2, y: 1 }], 'exactly one certain mine');

  // Every other unknown cell is provably safe.
  for (let y = 0; y < 3; y++) {
    for (let x = 0; x < 5; x++) {
      if (board[y][x] !== U) continue;
      if (x === 2 && y === 1) continue;
      approx(r.probabilities[y][x], 0, `(${x},${y}) must be safe`);
    }
  }

  // Ground truth agrees.
  assertMatchesBruteForce(board, 1, 'headline case');

  // And now the proof that the global constraint is what did the work:
  // without totalMines the same solver ranks the certain mine as the SAFEST
  // cell on the board.
  const naive = solve(board);
  assert.ok(
    naive.probabilities[1][2] < 0.1,
    'unweighted enumeration should badly underestimate the certain mine'
  );
  assert.ok(
    naive.probabilities[1][2] < naive.probabilities[0][0],
    'unweighted enumeration ranks the certain mine as safer than a real safe cell'
  );
  assert.ok(
    r.probabilities[1][2] - naive.probabilities[1][2] > 0.9,
    'global weighting must move this cell by more than 0.9'
  );
});

test('mine budget changes probabilities on the same board', () => {
  /*
   * HAND-VERIFIED, cross-checked against brute force at every budget.
   *   row0:  0  .  .  .
   *   row1:  .  1  .  .
   *   row2:  .  .  1  .
   *
   * The frontier admits configurations using either 1 or 2 mines (2 configs
   * use 1 mine, 4 use 2). Those are NOT equally likely, and how likely each is
   * depends entirely on the global budget -- which is precisely why the budget
   * has to participate in the weighting.
   */
  const board = [
    [0, U, U, U],
    [U, 1, U, U],
    [U, U, 1, U],
  ];

  const r1 = assertMatchesBruteForce(board, 1, 'budget=1');
  const r2 = assertMatchesBruteForce(board, 2, 'budget=2');
  const r3 = assertMatchesBruteForce(board, 3, 'budget=3');

  // With 1 mine the two clues must share it -> only two candidate cells.
  approx(r1.probabilities[1][2], 0.5, 'budget=1 (2,1)');
  approx(r1.probabilities[2][1], 0.5, 'budget=1 (1,2)');

  // With 3 mines the corner becomes a certainty.
  approx(r3.probabilities[0][3], 1, 'budget=3 forces a mine at (3,0)');

  // Same cell, three budgets, three different answers.
  assert.notEqual(r1.probabilities[1][2], r2.probabilities[1][2]);
  assert.notEqual(r2.probabilities[1][2], r3.probabilities[1][2]);
});

test('configurations are weighted by C(outside, leftover), not counted evenly', () => {
  /*
   * Direct numeric check of the weighting rule.
   *
   *   row0:  1  .  .  .  .  .  .  .
   *   row1:  .  .  .  .  .  .  .  .
   *
   * The clue at (0,0) puts exactly 1 mine among its 3 unknown neighbours
   * {(1,0),(0,1),(1,1)}. Everything else is outside the frontier.
   *
   * The grid holds 8*2 = 16 cells; one is the revealed clue, so 15 are unknown.
   * Three of those are the frontier, leaving 12 outside cells.
   *
   * With totalMines = 2, the frontier spends its single mine and exactly 1 mine
   * is left over. Each frontier cell is symmetric so each sits at 1/3, and each
   * outside cell carries 1/12 of the remaining mine. Brute force confirms both.
   */
  const board = [
    [1, U, U, U, U, U, U, U],
    [U, U, U, U, U, U, U, U],
  ];
  const r = assertMatchesBruteForce(board, 2, 'weighting');

  approx(r.probabilities[0][1], 1 / 3, 'frontier cell');
  approx(r.probabilities[1][0], 1 / 3, 'frontier cell');
  approx(r.probabilities[1][1], 1 / 3, 'frontier cell');
  assert.equal(r.stats.outsideCells, 12, '15 unknown cells minus a 3-cell frontier');
  approx(r.probabilities[0][4], 1 / 12, 'outside cell shares the leftover mine');

  // The outside cells are the safest cells here, and the solver should say so.
  assert.ok(r.bestGuess.p < 1 / 3, 'best guess should prefer an outside cell');
});

/* --------------------------------------------------- connected components */

test('disjoint constraint groups are split into separate components', () => {
  /*
   * Two clues far enough apart that their neighbourhoods share no cell.
   * Column 3 separates them, so the solver must find exactly 2 components.
   */
  const board = [
    [U, U, U, U, U, U, U],
    [U, 1, U, U, U, 1, U],
    [U, U, U, U, U, U, U],
  ];
  const r = solve(board, { totalMines: 4 });
  assert.equal(r.stats.components, 2, 'should detect two independent components');
  assert.equal(r.stats.frontierCells, 16, 'two 8-cell neighbourhoods, no overlap');
  assertMatchesBruteForce(board, 4, 'two components');
});

test('overlapping clues collapse into one component', () => {
  // Clues at (1,1) and (3,1) both touch column 2 -> a single component.
  const board = [
    [U, U, U, U, U],
    [U, 1, U, 1, U],
    [U, U, U, U, U],
  ];
  const r = solve(board, { totalMines: 2 });
  assert.equal(r.stats.components, 1, 'shared cells must merge the groups');
  assert.equal(r.stats.outsideCells, 0);

  /*
   * HAND-VERIFIED: with exactly 2 mines, column 2 must be empty. A mine there
   * would satisfy BOTH clues with a single mine, leaving a second mine that has
   * nowhere legal to go (every remaining cell touches one of the clues, which
   * are already satisfied). So each clue independently takes one mine among its
   * five non-shared cells -> 1/5 each.
   */
  approx(r.probabilities[0][2], 0, 'shared column is provably safe');
  approx(r.probabilities[1][2], 0, 'shared column is provably safe');
  approx(r.probabilities[2][2], 0, 'shared column is provably safe');
  approx(r.probabilities[0][0], 0.2, 'each clue spreads 1 mine over 5 cells');
  assertMatchesBruteForce(board, 2, 'merged component');
});

test('component splitting does not change the answer', () => {
  // Same board solved as-is; components must recombine to the exact
  // brute-force distribution, proving the split/convolve step is lossless.
  const board = [
    [U, U, U, U, U, U],
    [U, 2, U, U, 1, U],
    [U, U, U, U, U, U],
  ];
  const r = solve(board, { totalMines: 3 });
  assert.ok(r.stats.components >= 1);
  assertMatchesBruteForce(board, 3, 'split correctness');
});

/* ------------------------------------------------------ off-frontier cells */

test('cells touched by no constraint get the leftover-mine density', () => {
  /*
   * HAND-VERIFIED.
   *   row0:  .  .  .  .
   *   row1:  .  1  .  .
   *   row2:  .  .  .  .
   * The clue at (1,1) is the only revealed cell; its 8 neighbours form the
   * frontier. The remaining 3 cells (column 3) are outside.
   *
   * totalMines = 1: the clue consumes the only mine, so all 3 outside cells are
   *   provably safe -> 0.
   * totalMines = 3: the clue takes 1, leaving 2 mines for 3 outside cells,
   *   so each outside cell is 2/3.
   */
  const board = [
    [U, U, U, U],
    [U, 1, U, U],
    [U, U, U, U],
  ];

  const r1 = solve(board, { totalMines: 1 });
  assert.equal(r1.stats.outsideCells, 3);
  for (const y of [0, 1, 2]) {
    approx(r1.probabilities[y][3], 0, `outside (3,${y}) with a spent budget`);
  }
  for (const [x, y] of [[0,0],[1,0],[2,0]]) {
    approx(r1.probabilities[y][x], 1 / 8, `frontier (${x},${y})`);
  }

  const r3 = solve(board, { totalMines: 3 });
  for (const y of [0, 1, 2]) {
    approx(r3.probabilities[y][3], 2 / 3, `outside (3,${y}) shares 2 mines`);
  }

  assertMatchesBruteForce(board, 1, 'outside budget spent');
  assertMatchesBruteForce(board, 3, 'outside budget shared');
});

test('a board with no clues is uniform', () => {
  const board = [
    [U, U, U],
    [U, U, U],
  ];
  const r = solve(board, { totalMines: 3 });
  for (let y = 0; y < 2; y++) for (let x = 0; x < 3; x++) {
    approx(r.probabilities[y][x], 0.5, 'uniform density 3/6');
  }
  assert.equal(r.stats.components, 0);
});

/* ------------------------------------------------------------------ flags */

test('flags are treated as known mines and reduce the budget', () => {
  /*
   * The flag at (0,0) satisfies the clue at (1,1) entirely, so all of that
   * clue's other neighbours are provably safe.
   */
  const board = [
    [F, U, U],
    [U, 1, U],
    [U, U, U],
  ];
  const r = solve(board, { totalMines: 1 });
  assert.equal(r.stats.remainingMines, 0, 'the flag consumed the only mine');
  for (const [x, y] of [[1,0],[2,0],[0,1],[2,1],[0,2],[1,2],[2,2]]) {
    approx(r.probabilities[y][x], 0, `(${x},${y}) is safe once the flag counts`);
  }
  assert.equal(r.probabilities[0][0], null, 'flagged cells report null, not a probability');
});

/* ----------------------------------------------------- validation & errors */

test('inconsistent boards are reported, not silently mis-solved', () => {
  // A "1" with two flags around it cannot be satisfied.
  const board = [
    [F, F, U],
    [U, 1, U],
    [U, U, U],
  ];
  const r = solve(board, { totalMines: 2 });
  assert.ok(r.stats.contradiction, 'should surface a contradiction');
  assert.equal(r.bestGuess, null);
});

test('impossible global mine counts are rejected', () => {
  const board = [
    [U, U],
    [U, U],
  ];
  const r = solve(board, { totalMines: 99 });
  assert.ok(r.stats.contradiction, '99 mines cannot fit in 4 cells');
});

test('malformed input throws instead of producing garbage', () => {
  assert.throws(() => solve([]), TypeError);
  assert.throws(() => solve([[U, U], [U]]), TypeError, 'ragged rows');
  assert.throws(() => solve([[U, 9]]), TypeError, 'out-of-range value');
  assert.throws(() => solve('nope'), TypeError);
});

/* ------------------------------------------------------------ performance */

/*
 * Deterministic expert-board generator. Plays a real game (real mines, real
 * flood fill) so the frontier has the shape a solver actually meets, rather
 * than an artificial worst case that never occurs.
 */
function makeExpertBoard(seed, reveals) {
  let s = seed;
  const rnd = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; };
  const cols = 30, rows = 16, total = 99;
  const mine = Array.from({ length: rows }, () => Array(cols).fill(false));
  let placed = 0;
  while (placed < total) {
    const x = Math.floor(rnd() * cols), y = Math.floor(rnd() * rows);
    if (!mine[y][x]) { mine[y][x] = true; placed++; }
  }
  const adj = (x, y) => {
    let c = 0;
    for (const [dx, dy] of OFF) {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue;
      if (mine[ny][nx]) c++;
    }
    return c;
  };
  const board = Array.from({ length: rows }, () => Array(cols).fill(U));
  const reveal = (sx, sy) => {
    const st = [[sx, sy]];
    while (st.length) {
      const [x, y] = st.pop();
      if (x < 0 || y < 0 || x >= cols || y >= rows) continue;
      if (board[y][x] !== U || mine[y][x]) continue;
      const a = adj(x, y);
      board[y][x] = a;
      if (a === 0) for (const [dx, dy] of OFF) st.push([x + dx, y + dy]);
    }
  };
  for (let i = 0; i < reveals; i++) {
    const x = Math.floor(rnd() * cols), y = Math.floor(rnd() * rows);
    if (!mine[y][x]) reveal(x, y);
  }
  return board;
}

test('expert boards (30x16, 99 mines) solve well under 2 seconds', () => {
  let worst = 0;
  let worstSeed = -1;
  let solved = 0;
  for (let seed = 1; seed <= 60; seed++) {
    for (const reveals of [10, 30, 60]) {
      const board = makeExpertBoard(seed, reveals);
      const t0 = performance.now();
      const r = solve(board, { totalMines: 99 });
      const dt = performance.now() - t0;
      solved++;
      if (dt > worst) { worst = dt; worstSeed = seed; }
      assert.equal(r.stats.contradiction, null,
        `seed ${seed}/${reveals} produced a false contradiction`);
      assert.ok(r.bestGuess !== null, `seed ${seed}/${reveals} produced no guess`);
    }
  }
  assert.ok(solved === 180);
  assert.ok(worst < 2000,
    `worst expert solve took ${worst.toFixed(1)}ms (seed ${worstSeed}), budget 2000ms`);
});

test('the size cutoff engages instead of hanging on a huge component', () => {
  /*
   * A long alternating corridor of "1" clues builds one enormous component.
   * With a deliberately tiny cutoff the solver must fall back to the
   * approximation and still return promptly with sane, in-range numbers.
   */
  const cols = 40;
  const board = [
    new Array(cols).fill(U),
    new Array(cols).fill(1),
    new Array(cols).fill(U),
  ];
  const t0 = performance.now();
  const r = solve(board, { totalMines: 20, maxComponentCells: 8 });
  const dt = performance.now() - t0;

  assert.ok(dt < 2000, `fallback took ${dt.toFixed(1)}ms`);
  assert.ok(r.stats.approximated > 0, 'the approximation path should have engaged');
  for (let y of [0, 2]) {
    for (let x = 0; x < cols; x++) {
      const p = r.probabilities[y][x];
      assert.ok(p !== null && p >= 0 && p <= 1,
        `approximated probability at (${x},${y}) out of range: ${p}`);
    }
  }
});

test('raising the cutoff keeps exact mode and matches brute force', () => {
  // Same board, once forced through the approximation and once solved exactly.
  const board = [
    [U, U, U, U, U],
    [U, 1, U, 2, U],
    [U, U, U, U, U],
  ];
  const exact = solve(board, { totalMines: 3, maxComponentCells: 24 });
  assert.equal(exact.stats.approximated, 0, 'should stay exact at the default cutoff');
  assertMatchesBruteForce(board, 3, 'exact mode');

  const approxRun = solve(board, { totalMines: 3, maxComponentCells: 4 });
  assert.ok(approxRun.stats.approximated > 0, 'tiny cutoff should force approximation');
});

test('approximation still reports trivially certain cells', () => {
  /*
   * A "0" clue makes its neighbours certainly safe. Even when the component is
   * pushed through the approximation path, that deduction must survive -- an
   * approximation that loses certainties would be dangerous to play on.
   */
  const cols = 30;
  const board = [
    new Array(cols).fill(U),
    new Array(cols).fill(0),
    new Array(cols).fill(U),
  ];
  const r = solve(board, { totalMines: 10, maxComponentCells: 6 });
  assert.ok(r.stats.approximated > 0, 'expected the approximation path');
  for (const y of [0, 2]) {
    for (let x = 0; x < cols; x++) {
      approx(r.probabilities[y][x], 0, `(${x},${y}) neighbours a 0 clue`);
    }
  }
});

/* ------------------------------------------------ randomized cross-checking */

test('randomized boards agree with brute force to floating-point precision', () => {
  /*
   * The strongest correctness evidence in this file: hundreds of random boards
   * solved both ways. Any disagreement beyond float noise fails the suite.
   */
  let s = 12345;
  const rnd = (n) => { s = (s * 1103515245 + 12345) & 0x7fffffff; return Math.floor(s / 0x7fffffff * n); };
  let checked = 0;
  let maxErr = 0;

  for (let iter = 0; iter < 1200 && checked < 250; iter++) {
    const rows = 2 + rnd(2), cols = 3 + rnd(3);
    const board = Array.from({ length: rows }, () => new Array(cols).fill(U));
    const clues = 1 + rnd(4);
    for (let i = 0; i < clues; i++) board[rnd(rows)][rnd(cols)] = rnd(4);
    const totalMines = 1 + rnd(4);

    const bf = bruteForce(board, totalMines);
    if (bf.total === 0) continue;
    const r = solve(board, { totalMines });
    if (r.stats.contradiction) continue;

    checked++;
    for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
      const expected = bf.probs[y][x];
      if (expected === null) continue;
      maxErr = Math.max(maxErr, Math.abs(r.probabilities[y][x] - expected));
    }
  }

  assert.ok(checked >= 100, `only cross-checked ${checked} boards`);
  assert.ok(maxErr < 1e-9,
    `max deviation from brute force was ${maxErr.toExponential(3)} across ${checked} boards`);
});

/* -------------------------------------------------------------- API shape */

test('result shape is stable and probabilities align with the board', () => {
  const board = [
    [U, U, U],
    [U, 1, U],
    [U, U, U],
  ];
  const r = solve(board, { totalMines: 1 });

  assert.equal(r.probabilities.length, 3);
  assert.equal(r.probabilities[0].length, 3);
  assert.equal(r.probabilities[1][1], null, 'revealed cells carry null');
  assert.ok(Array.isArray(r.safe));
  assert.ok(Array.isArray(r.mines));
  assert.ok(typeof r.bestGuess.x === 'number');
  assert.ok(typeof r.bestGuess.y === 'number');
  assert.ok(typeof r.bestGuess.p === 'number');

  // bestGuess must actually be the minimum over all unknown cells.
  let min = Infinity;
  for (let y = 0; y < 3; y++) for (let x = 0; x < 3; x++) {
    const p = r.probabilities[y][x];
    if (p !== null) min = Math.min(min, p);
  }
  approx(r.bestGuess.p, min, 'bestGuess should be the global minimum');
});

test('formatProbabilities renders a readable grid', () => {
  const board = [
    [U, U, U],
    [U, 1, U],
    [F, U, U],
  ];
  const r = solve(board, { totalMines: 2 });
  const text = formatProbabilities(board, r);
  const lines = text.split('\n');
  assert.equal(lines.length, 3);
  assert.ok(text.includes('F'), 'flags render as F');
  assert.ok(text.includes('1'), 'clues render as their number');
});
