# Minesweeper Probability Solver

Exact per-cell mine probabilities for any minesweeper position. Zero dependencies, pure ES module, single file.

Answers the question every minesweeper player eventually hits: **the logic has run out, nothing is provably safe — so which square do I click?**

```
position (5×3, 1 mine left):        mine probability per cell:

  ·  1  ·  ·  ·                        ·   1   ·   ·   ·
  ·  ·  ·  ·  ·                        ·   ·   ✱   ·   ·
  ·  ·  ·  1  ·                        ·   ·   ·   1   ·

                                     ✱ = certain mine   · = certain safe
```

## The problem

Most of minesweeper is pattern recognition. Sometimes you're stuck: no cell is *provably* safe, and you have to guess.

But "guess" doesn't mean "coin flip". Every covered square has an exact, computable probability of hiding a mine, given everything currently visible. Some squares are 5%, some are 60%. Choosing the 5% square instead of the 60% one, consistently, is a large chunk of the gap between a good player and a great one.

This library computes those probabilities exactly, and tells you which square to click.

It is also useful for:

- **Building a bot** — `bestGuess` is a complete move policy.
- **Adding a hint button** — `safe` gives cells you can reveal at zero risk.
- **Analysing whether a board was fair** — if the losing move was at 5%, that was bad luck; at 50%, that was a genuine coin flip the board forced on you.
- **Studying the game** — see exactly how much information a clue actually carries.

## Install

No dependencies. Node 18+ (developed and tested on Node 22).

```bash
npm install minesweeper-probability-solver
```

Or just copy `src/solver.js` into your project — it's a single self-contained file with no imports.

```js
import { solve } from 'minesweeper-probability-solver';
```

## Board format

A plain 2D array of integers, `board[y][x]`:

| Value  | Meaning |
| ------ | ------- |
| `-1`   | unknown / covered cell |
| `-2`   | flagged (treated as a **known mine**) |
| `0`–`8`| revealed cell showing that adjacent-mine count |

`UNKNOWN` (`-1`) and `FLAG` (`-2`) are exported as named constants if you prefer them to magic numbers.

```js
import { solve, UNKNOWN as U, FLAG as F } from 'minesweeper-probability-solver';

const board = [
  [U, U, U, U],
  [1, 1, U, U],
  [0, 0, U, U],
];

const result = solve(board, { totalMines: 2 });
```

## API

### `solve(board, options?)`

```js
const {
  probabilities,  // 2D array, same shape as board
  safe,           // [{x, y}, ...]  cells with probability exactly 0
  mines,          // [{x, y}, ...]  cells with probability exactly 1
  bestGuess,      // {x, y, p}      lowest-probability cell, or null
  stats           // diagnostics, see below
} = solve(board, { totalMines: 99 });
```

**Options**

| Option | Default | Meaning |
| ------ | ------- | ------- |
| `totalMines` | *(none)* | Total mines on the board. **Strongly recommended** — see below. |
| `maxComponentCells` | `24` | Enumeration cutoff per component. Larger = more exact, slower. |

**Returns**

- `probabilities[y][x]` — mine probability in `[0, 1]`, or `null` for cells that are already revealed or flagged.
- `safe` — cells proven safe. Reveal these with no risk at all.
- `mines` — cells proven to be mines. Flag these.
- `bestGuess` — the lowest-probability cell. If `safe` is non-empty this will be one of them (`p === 0`). Ties break toward cells with more revealed neighbours, since opening next to existing information is more likely to cascade into further deductions.
- `stats` — `{ components, approximated, frontierCells, outsideCells, remainingMines, globalConstraintApplied, budgetRelaxed, contradiction }`.

**Always pass `totalMines`.** Without it the solver cannot apply the global mine constraint and falls back to unweighted enumeration, which is measurably wrong — that's the whole subject of the next section.

### Handling contradictions

If the position is impossible (a `3` with four flags around it, more mines than covered cells, etc.) the solver does not invent numbers. It returns empty `safe`/`mines`, a `null` `bestGuess`, and a human-readable `stats.contradiction`:

```js
const r = solve(board, { totalMines: 10 });
if (r.stats.contradiction) {
  console.error('inconsistent board:', r.stats.contradiction);
}
```

Malformed input (ragged rows, out-of-range values, non-arrays) throws a `TypeError` rather than silently producing garbage.

## How it works

### 1. Extract constraints

Every revealed number becomes one linear constraint: *"exactly K mines among these N covered cells"*, where `K = number − adjacent flags`. Flags are subtracted out and removed from the variable set, so partially flagged boards solve correctly.

### 2. Split into connected components

Two constraints belong to the same component if they share a covered cell. Components are solved independently, which is the single most important performance decision in the whole library.

An expert board typically has a frontier of 150+ covered cells. Enumerating that globally means 2^150 configurations — impossible. But the frontier almost always decomposes into 10–20 components of 5–15 cells each, and those enumerate instantly. Same exact answer, astronomically less work.

### 3. Enumerate each component

Depth-first search over mine/no-mine assignments, with two prunes: a constraint that already has too many mines is dead, and so is one that can't reach its target even if every remaining slot is a mine. Constraints are checked for exact satisfaction the moment their last cell is assigned, so contradictions surface near the top of the tree rather than at depth *n*.

Crucially, results are tallied **indexed by mine count** — not collapsed into a single total:

```
total[k]      = number of valid configurations using exactly k mines
perCell[i][k] = how many of those have a mine at local cell i
```

Keeping `k` around is what makes the next step possible. Collapsing here is precisely the bug this library exists to avoid.

### 4. Weight by the global mine count ← the important part

**This is where most simple solvers go wrong.**

The naive approach enumerates a component's valid configurations and averages them with equal weight. That is wrong, because **configurations using different numbers of mines are not equally likely.**

Here's why. Suppose a component has valid configurations using either 1 or 2 mines, there are 30 covered cells elsewhere on the board, and 2 mines remain in total.

- A 1-mine configuration leaves 1 mine to distribute among the 30 outside cells: **C(30, 1) = 30** distinct boards.
- A 2-mine configuration leaves 0 mines for outside: **C(30, 0) = 1** board.

So 1-mine configurations are **30× more likely** than 2-mine ones. Counting them equally is off by a factor of 30.

The correct weight for a frontier configuration consuming `T` mines is proportional to the number of ways the leftover mines fit in the untouched cells:

```
weight(T) ∝ C(outsideCells, remainingMines − T)
```

Combining across components, since components are independent, the number of global configurations using exactly `T` mines is the **convolution** of the per-component `total[k]` vectors. A cell's probability then becomes:

```
                Σ_T  weight(T) · N(cell is a mine, total = T)
P(cell mine) = ───────────────────────────────────────────────
                Σ_T  weight(T) · N(total = T)
```

**How much does this matter?** The example at the top of this README is a 5×3 board with one mine left. Cell (2,1) is the only cell adjacent to both clues, so with a single mine remaining it is a **guaranteed mine** — probability 1.0.

Unweighted enumeration rates that same cell at **0.059**, the *lowest* value on the board. It would confidently recommend clicking the one square that is certain to end the game. Run `node demo.mjs headline` to watch it happen.

That's a 0.94 swing on a five-by-three board, and it inverts the decision. On real boards the effect is smaller but constant, and it's most pronounced exactly when it matters most: in the endgame, when few mines remain and every guess is expensive.

### 5. Off-frontier cells

Covered cells that no clue touches still get a real probability: the expected leftover mines divided by the number of such cells. Every off-frontier cell is interchangeable — no constraint distinguishes them — so this is exact.

These cells are frequently the best move on the board, and any solver that only scores cells adjacent to clues will miss that. Sometimes they're the *worst* move: `node demo.mjs offFrontier` shows a position where the frontier sits at exactly 1/8 = 0.1250 and the off-frontier cells at 2/15 = 0.1333, so clicking "somewhere far away" is the losing choice.

### 6. Performance guard

Rarely, a single component exceeds `maxComponentCells` (default 24) and exhaustive enumeration would be too slow. Rather than freezing, the solver falls back to an approximation for that component:

1. **Exact trivial deduction, iterated to a fixpoint.** A constraint needing 0 mines makes all its cells certainly safe; one needing as many mines as it has cells makes them all certainly mines. Settling one constraint can make a neighbour trivial, so this repeats until nothing changes. **Certainties are never lost to the approximation** — this is tested.
2. **Mean-field relaxation** for whatever remains: each constraint spreads its residual mine budget over its still-undecided cells, and estimates are averaged across the constraints touching each cell, for 12 rounds.

When this path is taken, `stats.approximated` is greater than zero. Everything else on the board is still solved exactly.

On 750 randomly generated expert positions (30×16, 99 mines), the default settings solved every one in **under 20 ms** — two orders of magnitude inside the 2-second budget the test suite enforces.

### Numerical notes

Binomial coefficients reach values like C(480, 99) ≈ 10^100. That overflows integers but sits comfortably inside a double's exponent range, and since the weights are normalised away immediately, rounding at the 15th significant digit is irrelevant. BigInt would be exact, ~100× slower, and would still need a float division at the end.

Probabilities within `1e-9` of 0 or 1 are snapped, so a genuinely safe cell reported as `3e-17` is still classified as `safe` rather than "probably safe".

## Correctness

The test suite cross-checks the solver against an **independent brute-force reference** that shares no code with it: enumerate every placement of exactly *N* mines over all covered cells, discard the ones inconsistent with any clue, and count how often each cell holds a mine. Slow and obviously correct.

Across **8,000+ randomly generated boards**, maximum deviation stayed below **10⁻¹⁴** — pure floating-point noise, around ten orders of magnitude tighter than anything that could change a decision.

```bash
node --test test/*.test.mjs
```

22 tests covering: 1-1, 1-2-1 and forced-corner patterns; the global mine-count case (including the 0.94-swing board above); component splitting and merging; off-frontier probabilities; flag handling; contradiction detection; input validation; the approximation fallback preserving certainties; and expert-scale timing.

## Demo

```bash
node demo.mjs              # all examples plus an expert benchmark
node demo.mjs headline     # why the global mine count matters
node demo.mjs expert       # 30×16, 99 mines
```

## Worked example

```js
import { solve, UNKNOWN as U } from 'minesweeper-probability-solver';

// The classic 1-2-1 pattern against a wall.
const board = [
  [U, U, U],
  [1, 2, 1],
  [0, 0, 0],
];

const { probabilities, safe, mines, bestGuess } = solve(board, { totalMines: 2 });

console.log(probabilities[0]);  // [1, 0, 1]  — mine, safe, mine
console.log(safe);              // [{ x: 1, y: 0 }]
console.log(mines);             // [{ x: 0, y: 0 }, { x: 2, y: 0 }]
console.log(bestGuess);         // { x: 1, y: 0, p: 0 }  — provably safe
```

No guessing required: the pattern resolves completely.

### Driving a game loop

```js
let result = solve(board, { totalMines });

if (result.safe.length > 0) {
  for (const { x, y } of result.safe) reveal(x, y);      // zero risk
} else if (result.bestGuess) {
  const { x, y, p } = result.bestGuess;
  console.log(`no safe move; taking a ${(p * 100).toFixed(1)}% risk`);
  reveal(x, y);
}

for (const { x, y } of result.mines) flag(x, y);         // proven mines
```

## Background reading

- **[How a minesweeper engine works](https://minesweeperguide.com/how-it-works/)** — the internals of the game itself: first-click protection, flood fill, chording, and how board state is represented. Useful context for the constraint model this solver builds on top of.
- **[Play minesweeper online](https://minesweeperguide.com/)** — a free browser version to try these positions in.

## License

MIT — see [LICENSE](LICENSE).
