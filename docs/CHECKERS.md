# Checkers: built in, or a pack

A checker is the only judge of a problem. A wrong or lenient one turns into false results that are signed and
kept for good. So checkers are added slowly, and only two kinds exist.

## Built in

Inside the app, pinned by version (`src/work/checker-pins.json`). A checker is built in only if it is all of:

- **Pure**: arithmetic on the answer and the step's check, nothing else. No network, no files, no outside
  programs, no model.
- **Deterministic**: the same answer always gets the same verdict, on every computer.
- **Exact**: integers or exact fractions. No floating point in a verdict.
- **Small and bounded**: a few hundred lines, with a stated cap on the work it will do (it refuses larger
  answers instead of running for hours).
- **Controlled**: control answers that must pass, and planted errors that must fail
  (`src/work/checker-controls.ts`), run in the gate test.
- **Checked twice where it can be**: a second checker written separately, by a different method
  (`src/work/second-checkers.ts`). Without one, its results are labelled "One engine".
- **Honest about limits**: what a pass does not establish (`NOT_ESTABLISHED` in `src/work/results.ts`).

All the built-in checkers together are tens of kilobytes; they don't weigh on the app.

## Packs

Anything heavier: a proof assistant with its libraries, a machine-learning rerun, a large solver, gigabytes of
data. The app holds only a thin adapter; the tool lives outside it, the way Lean does today
(`src/work/lean-project.ts`):

- The adapter says whether this computer has the pack (`available()`). Computers without it skip those steps
  and leave them for computers that have it.
- A pack is pinned: a reviewed repository at a commit, or a container image by its hash, recorded with the
  checker's version.
- It runs sandboxed, with no network during the check.
- **The judge is separate from the work.** The answer is copied into a fresh container that holds the hidden
  tests; nothing the judge writes flows back to where the work was done, and the worker never sees the tests.
- **It fails closed.** Tampering with the scoring path, reading the held-out data, or running over the stated budget
  scores zero, not "partly passed".
- Only people who opt in to that kind of problem download it.

A problem whose checker is a pack waits, shown as "waiting for a checker", until the pack exists and has been
reviewed.

## The Lean pack (before the Lean problems open)

A proof only counts for the statement it was posted for:

- **The statement is pinned**: the step names the upstream declaration at a pinned commit (formal-conjectures,
  or the project's own file), and the checker confirms the submitted theorem's type is exactly that
  declaration's, after elaboration. A weaker or reworded statement fails, however correct its proof.
- **Standard axioms only**: `propext`, `Classical.choice`, `Quot.sound`; no `sorry`, no added axiom (as
  `lean_project` already checks).
- **"The statement was wrong" is its own outcome**: a proof that the formal statement doesn't say what the
  problem means (a counterexample to the statement as written, or a trivial proof) is recorded as a
  misformalisation, credited, and shown on the problem. It never counts as solving the problem.
- **People review statements**: a new formal statement is reviewed by a person before steps open on it.
- **Known results are labelled known**: formalising a published theorem is credited and labelled "known result,
  formalised", never "solved".

## What we learned building the art checkers

- **Nets** (`polyhedron_net`): unfolding needs square roots, so the overlap test uses 192-bit interval arithmetic,
  rounded outward, and accepts only what the ranges prove. Faces meeting at a point of the net are apart exactly,
  by the angle sum at that vertex, so cube-like nets with edges in line pass. Every one of the cube's 384 cut
  trees is accepted by both checkers.
- **Heesch numbers**: the ring patch is easy to check exactly. The other half, proof that the tile can't tile the
  plane, is the heavy part: even for a 7-cell tile the proof that it can't cover a 7×7 square is about 6 MB as a
  DRAT proof, and an exhaustive search runs past 50 million steps. So it needs a pack: large certificates stored
  by reference (on Autonomi, by hash) and a fast, verified DRAT checker. Answers sent as a step are capped at
  20,000 characters; longer ones are refused with that reason, never cut short.

### The libraries it needs

- **Mathlib** (leanprover-community/mathlib4, Apache-2.0): almost every Lean statement of real mathematics is
  written against it, including formal-conjectures' open problems. The pack pins one Mathlib tag (they follow
  Lean's releases, about monthly) and the matching Lean toolchain, and fetches the prebuilt cache once
  (`lake exe cache get`, roughly 4–5 GB) instead of building it.
- **Physlib** (leanprover-community/physlib, Apache-2.0; formerly PhysLean and HepLean, merged with
  Lean-QuantumInfo in February 2026), on top of Mathlib: quantum mechanics, classical mechanics, relativity,
  cosmology, field theory, quantum information. Its TODO list (physlib.io/todo, about 210 items) is formalisation
  of known physics, which suits steps "within reach" for the physics side of the maths and physics realm.
- **formal-conjectures** (google-deepmind, Apache-2.0 code, CC BY 4.0 statements): open problems already stated in
  Lean, each tagged open or solved. Its own rule is that long proofs live elsewhere and are linked, which matches
  storing certificates by reference.

## Adding one

1. Write it to the rule above, with its controls, and a second checker where one is possible.
2. Add it to `CHECKER_VERSIONS` and pin it: `UPDATE_CHECKER_PINS=1 npx vitest run test/gates/checkers.test.ts`.
3. Changing a checker's verdict-affecting code later means raising its version; every control must still give
   the same verdict.

## Status

| Checker | Kind | For |
|---|---|---|
| `matmul_scheme` | built in | fewer multiplications for matrix products |
| `linear_code` | built in | best-known error-correcting codes |
| `sorting_network` | built in | fewest comparators that sort n inputs (n ≤ 22) |
| `argmap` | built in (structure only; merit is judged by people) | argument maps for open questions |
| `polyhedron_net` | built in | unfolding convex polyhedra into nets |
| Heesch numbers (a ring patch, plus proof the tile can't tile the plane) | pack | Heesch records; the 20-omino enumeration |
| Lean proof against a pinned library (Mathlib, formal-conjectures) | pack | Erdős problems; prime number theorem steps |
| ML reruns (ligand poses, cell response, ADMET, force fields) | pack | life sciences; materials |
| Power-grid optimality bounds | pack | grid dispatch certificates |
