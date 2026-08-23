#!/usr/bin/env node
/*
 * Command-line demo for the minesweeper probability solver.
 *
 *   node demo.mjs            run every built-in example
 *   node demo.mjs headline   run one example by name
 *
 * Each example prints the position, the probability map, and what the solver
 * concluded. The point is to make the global mine-count effect visible: the
 * "headline" example shows the same board solved with and without the mine
 * budget, and the answers disagree completely.
 */

import { solve, formatProbabilities, UNKNOWN as U, FLAG as F } from './src/solver.js';

/* ------------------------------------------------------------- rendering */

const C = process.stdout.isTTY
  ? { dim: '\x1b[2m', red: '\x1b[31m', green: '\x1b[32m', yellow: '\x1b[33m',
      cyan: '\x1b[36m', bold: '\x1b[1m', off: '\x1b[0m' }
  : { dim: '', red: '', green: '', yellow: '', cyan: '', bold: '', off: '' };

function renderBoard(board) {
  return board.map((row) => row.map((v) => {
    if (v === U) return `${C.dim}  ·${C.off}`;
    if (v === F) return `${C.yellow}  ⚑${C.off}`;
    if (v === 0) return `${C.dim}  0${C.off}`;
    return `${C.cyan}  ${v}${C.off}`;
  }).join('')).join('\n');
}

/*
 * Probability map. Certainties get their own glyphs because they are the whole
 * reason to run a solver -- a wall of "0.00"/"1.00" buries the actionable part.
 */
function renderProbabilities(board, result) {
  const out = [];
  for (let y = 0; y < board.length; y++) {
    const parts = [];
    for (let x = 0; x < board[0].length; x++) {
      const v = board[y][x];
      const p = result.probabilities[y][x];
      if (v === F) { parts.push(`${C.yellow}   ⚑${C.off}`); continue; }
      if (v >= 0) { parts.push(`${C.dim}   ${v}${C.off}`); continue; }
      if (p === null) { parts.push(`${C.dim}   ?${C.off}`); continue; }
      if (p === 0) { parts.push(`${C.green}   ·${C.off}`); continue; }
      if (p === 1) { parts.push(`${C.red}   ✱${C.off}`); continue; }
      // Clamp the display to .01-.99 so a rounded "1.00"/"0.00" can never be
      // confused with the ✱/· glyphs that mean PROVEN mine/safe. A cell at
      // 0.997 is not the same as a certainty and must not look like one.
      const shown = Math.min(0.99, Math.max(0.01, p));
      const s = shown.toFixed(2).replace(/^0/, '');
      const color = p < 0.15 ? C.green : p > 0.5 ? C.red : '';
      parts.push(`${color}${s.padStart(4)}${C.off}`);
    }
    out.push(parts.join(''));
  }
  return out.join('\n');
}

function summarize(result) {
  const lines = [];
  const fmt = (list) => list.map(({ x, y }) => `(${x},${y})`).join(' ');
  lines.push(`${C.green}proven safe${C.off}  ${result.safe.length}` +
    (result.safe.length ? `  ${C.dim}${fmt(result.safe.slice(0, 12))}` +
      (result.safe.length > 12 ? ` …+${result.safe.length - 12}` : '') + C.off : ''));
  lines.push(`${C.red}proven mines${C.off} ${result.mines.length}` +
    (result.mines.length ? `  ${C.dim}${fmt(result.mines.slice(0, 12))}` +
      (result.mines.length > 12 ? ` …+${result.mines.length - 12}` : '') + C.off : ''));
  if (result.bestGuess) {
    const { x, y, p } = result.bestGuess;
    const verdict = p === 0
      ? `${C.green}safe — no guessing needed${C.off}`
      : `${C.yellow}${(p * 100).toFixed(1)}% chance of a mine${C.off}`;
    lines.push(`${C.bold}play (${x},${y})${C.off} → ${verdict}`);
  } else {
    lines.push('no move available');
  }
  return lines.join('\n');
}

function heading(title) {
  return `\n${C.bold}${'─'.repeat(64)}\n${title}\n${'─'.repeat(64)}${C.off}`;
}

/* -------------------------------------------------------------- examples */

const examples = {
  headline: {
    title: 'Why the global mine count matters',
    totalMines: 1,
    board: [
      [U, 1, U, U, U],
      [U, U, U, U, U],
      [U, U, U, 1, U],
    ],
    note:
      'Only ONE mine is left on this board. Each clue needs a mine among its\n' +
      'neighbours, so a single cell has to satisfy both — and only (2,1) is\n' +
      'adjacent to both clues. It is therefore a guaranteed mine, and every\n' +
      'other cell is guaranteed safe.\n\n' +
      'Solvers that enumerate the frontier without the mine budget rate (2,1)\n' +
      'at about 0.06 — the LOWEST value on the board — and would recommend\n' +
      'clicking the one cell that is certain to lose. Comparison below.',
    compareNaive: true,
  },

  pattern121: {
    title: 'The 1-2-1 pattern resolves with no guessing',
    totalMines: 2,
    board: [
      [U, U, U],
      [1, 2, 1],
      [0, 0, 0],
    ],
    note:
      'A textbook 1-2-1 against a wall. The solver proves mine-safe-mine\n' +
      'outright: two certain mines and one certain safe cell, zero risk.',
  },

  fiftyFifty: {
    title: 'A genuine 50/50 — the solver says so instead of pretending',
    totalMines: 2,
    board: [
      [U, U, U, U],
      [1, 1, U, U],
      [0, 0, U, U],
    ],
    note:
      'The 1-1 pattern proves column 2 is safe, but the remaining mine sits in\n' +
      'a true coin-flip between (0,0) and (1,0). The right move is to take the\n' +
      'free safe cell first and leave the coin flip for later.',
  },

  offFrontier: {
    title: 'Cells far from every clue still get a real probability',
    totalMines: 3,
    board: [
      [U, U, U, U, U, U],
      [U, 1, U, U, U, U],
      [U, U, U, U, U, U],
      [U, U, U, U, U, U],
    ],
    note:
      'The clue pins its 8 neighbours at exactly 1/8 = 0.1250. The 15 cells no\n' +
      'clue touches split the 2 leftover mines: 2/15 = 0.1333.\n\n' +
      'So the off-frontier cells are genuinely the WORSE bet here, even though\n' +
      'two decimal places round both to .13. A solver that only scores cells\n' +
      'next to clues would never surface that comparison at all.',
  },

  withFlags: {
    title: 'Flags count as known mines',
    totalMines: 4,
    board: [
      [F, U, U, U, U],
      [U, 2, 1, U, U],
      [U, U, U, U, U],
      [U, U, 1, U, U],
    ],
    note:
      'The flag is treated as a placed mine: it satisfies part of the "2" and\n' +
      'is subtracted from the remaining budget before anything else is solved.',
  },
};

/* ------------------------------------------------------------------ main */

function runExample(key, ex) {
  console.log(heading(`${key} — ${ex.title}`));
  console.log(`\n${C.dim}position (${ex.board[0].length}×${ex.board.length}, ` +
    `${ex.totalMines} mine${ex.totalMines === 1 ? '' : 's'}):${C.off}`);
  console.log(renderBoard(ex.board));

  const t0 = performance.now();
  const result = solve(ex.board, { totalMines: ex.totalMines });
  const dt = performance.now() - t0;

  console.log(`\n${C.dim}mine probability per cell:${C.off}`);
  console.log(renderProbabilities(ex.board, result));
  console.log();
  console.log(summarize(result));

  if (ex.compareNaive) {
    const naive = solve(ex.board); // no totalMines -> unweighted enumeration
    const { x, y } = result.bestGuess ?? { x: 0, y: 0 };
    console.log(`\n${C.dim}the same board WITHOUT the global mine count:${C.off}`);
    console.log(renderProbabilities(ex.board, naive));
    const cell = { x: 2, y: 1 };
    console.log(
      `\n  cell (2,1): ` +
      `${C.red}naive ${naive.probabilities[cell.y][cell.x].toFixed(4)}${C.off}` +
      `  vs  ` +
      `${C.green}correct ${result.probabilities[cell.y][cell.x].toFixed(4)}${C.off}`
    );
    if (naive.bestGuess) {
      console.log(`  naive would play (${naive.bestGuess.x},${naive.bestGuess.y}) — ` +
        `${C.red}a guaranteed mine${C.off}`);
      console.log(`  correct plays  (${x},${y}) — ${C.green}guaranteed safe${C.off}`);
    }
  }

  console.log(`\n${C.dim}${result.stats.components} component(s), ` +
    `${result.stats.frontierCells} frontier cells, ` +
    `${result.stats.outsideCells} off-frontier, ` +
    `solved in ${dt.toFixed(2)}ms${C.off}`);

  if (ex.note) {
    console.log();
    console.log(ex.note.split('\n').map((l) => `${C.dim}│${C.off} ${l}`).join('\n'));
  }
}

/*
 * A realistic expert position, generated by actually playing a game, to show
 * the solver working at the scale where naive enumeration would be hopeless.
 */
function runExpertBenchmark() {
  console.log(heading('expert benchmark — 30×16, 99 mines'));

  const OFF = [[-1,-1],[0,-1],[1,-1],[-1,0],[1,0],[-1,1],[0,1],[1,1]];
  let s = 20260823;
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
  for (let i = 0; i < 30; i++) {
    const x = Math.floor(rnd() * cols), y = Math.floor(rnd() * rows);
    if (!mine[y][x]) reveal(x, y);
  }

  const t0 = performance.now();
  const result = solve(board, { totalMines: 99 });
  const dt = performance.now() - t0;

  console.log(`\n${C.dim}mine probability per cell:${C.off}`);
  console.log(renderProbabilities(board, result));
  console.log();
  console.log(summarize(result));
  console.log(`\n${C.dim}${result.stats.components} components, ` +
    `${result.stats.frontierCells} frontier cells, ` +
    `${result.stats.outsideCells} off-frontier, ` +
    `${result.stats.approximated} approximated${C.off}`);
  console.log(`${C.bold}solved in ${dt.toFixed(1)}ms${C.off} ` +
    `${C.dim}(budget 2000ms)${C.off}`);
}

const arg = process.argv[2];
if (arg === 'expert') {
  runExpertBenchmark();
} else if (arg) {
  const ex = examples[arg];
  if (!ex) {
    console.error(`unknown example "${arg}"`);
    console.error(`available: ${Object.keys(examples).join(', ')}, expert`);
    process.exit(1);
  }
  runExample(arg, ex);
} else {
  for (const [key, ex] of Object.entries(examples)) runExample(key, ex);
  runExpertBenchmark();
  console.log(`\n${C.dim}run a single example: node demo.mjs ` +
    `<${Object.keys(examples).join('|')}|expert>${C.off}\n`);
}
