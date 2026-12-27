# Deep Dive: Formal Verification, TLA+ (TLC/Lean 4), and Statechart Extraction in Autonomous Harnesses

**Author**: mcness Research & Architecture Group  
**Date**: 2026-12-27  
**Status**: Architecture Study & Evaluation  
**Target Project**: `mcness` (Self-Evolving Harness for Pi Coding Agents)

---

## Executive Summary

As AI coding agents scale toward continuous, out-of-band self-evolution, traditional manual code review becomes obsolete: agents produce patches orders of magnitude faster than humans can read diffs. When verification relies solely on example-based unit tests, subtle edge cases (race conditions, reentrancy deadlocks, invalid state transitions, and constitutional boundary leaks) inevitably slip through.

To counter this "slop accumulation," frontier agent teams (notably Lauren Tan / @poteto at SpaceXSI / GrokBot with `pstack`) have introduced an **Inverted Trust Pyramid**:
1. **Base (Highest Trust / Deterministic Guardrails)**: Compilers, AST linter rules, locked architecture layers (L1/L2).
2. **Middle (Very High Trust / Multidimensional Verification)**:
   - **Runtime Verification**: Giving agents live sandboxes, debuggers (CDP, headless CLI), and feature maps to observe real execution artifacts.
   - **Formal Verification**: Mathematical models using **TLA+ / TLC** for temporal logic and concurrency, and **Lean 4** for algorithmic invariants.
   - **Statechart Visualization**: Rendering verified state machines into legible visual charts (Mermaid / Pele) to shrink human review surface.
3. **Top (Supporting Guidance)**: `AGENTS.md`, system prompts, and natural language skills.

This paper analyzes the mathematical foundations of TLA+ and Lean 4, explains how statecharts are extracted from model checkers, addresses the infamous "Spec-to-Code Gap," and provides a concrete implementation roadmap for `mcness`.

---

## 1. What is TLA+ and How Does Model Checking Work?

### 1.1 Conceptual Foundation (Leslie Lamport)
TLA+ (**Temporal Logic of Actions**) is a formal specification language designed by Turing Award laureate Leslie Lamport. Unlike programming languages that instruct a computer *how* to compute, TLA+ uses discrete mathematics (set theory, first-order predicate logic, and temporal logic) to describe *what behaviors are permitted*.

In TLA+:
- An **execution** is modeled as an infinite sequence of discrete states: $\sigma = s_0 \xrightarrow{\alpha_1} s_1 \xrightarrow{\alpha_2} s_2 \dots$
- An **Initial Condition ($Init$)** specifies all valid starting states.
- A **Next-State Relation ($Next$)** is a disjunction of actions describing permitted state transitions:
  $$Next \triangleq Action_A \lor Action_B \lor Action_C$$
- An **Invariant ($Inv$)** is a state predicate that must hold in *every reachable state*:
  $$\forall s \in ReachableStates, \quad Inv(s) = \text{TRUE}$$

### 1.2 The TLC Model Checker
TLC is an explicit-state model checker that systematically explores the entire state space of a TLA+ specification using breadth-first or depth-first graph traversal:
1. It computes all states satisfying $Init$.
2. For each state, it evaluates $Next$ to generate all successor states.
3. It checks every invariant $Inv$ against newly discovered states.
4. It checks for **Deadlock** (states with no valid outgoing transitions, unless explicitly designated as terminal).
5. If an invariant is violated, TLC produces a minimal counterexample trace: the exact sequence of steps leading to the failure.

---

## 2. Lean 4 vs TLA+: Choosing the Right Tool

| Dimension | TLA+ with TLC | Lean 4 Theorem Prover |
| :--- | :--- | :--- |
| **Primary Domain** | Concurrent systems, distributed protocols, state machines, ordering of events. | Algorithmic correctness, functional programs, math proofs, inductive data structures. |
| **Verification Method**| **Model Checking**: Exhaustive finite state exploration. Fully automated. | **Deductive Proof**: Interactive theorem proving with tactics (`simp`, `omega`, `induction`). |
| **State Space** | Finite / Bounded (TLC explores states up to memory limits). | Unbounded / Infinite (proof holds for all $\forall n \in \mathbb{N}$). |
| **Effort / Learning** | Moderate (PlusCal / TLA+ math; automated solver). | Very High (requires deep knowledge of type theory & tactics). |
| **pstack Use Case** | Multi-device notifications, distributed leases, HFSM lifecycles. | Custom virtualization libraries, jitter/flicker-free UI math. |
| **Role in mcness** | **Primary**: Verifying the evolution cycle HFSM, mutex locks, and L1/L2 boundaries. | **Secondary**: Proving mathematical monotonicity of benchmark scoring and gate filters. |

---

## 3. The `pstack` / Lauren Tan Statechart Extraction Pattern

In `pstack` (v0.15.36+), Lauren Tan introduced `/statechart` and `/create-formal-verification-skill`. The key architectural insight is:
> *"A chart is not only documentation: it makes the state implicit in the code explicit and so shrinks the review surface."*

### 3.1 The Pipeline: `SPEC.tla` $\rightarrow$ TLC $\rightarrow$ IR $\rightarrow$ Mermaid Statechart
1. **Spec & Invariant Definition**:
   The engineer or agent models the risky system in TLA+. Each business rule is written as an `INVARIANT`.
2. **Model Checking & Trace Output**:
   TLC runs against `SPEC.tla` with `-tool` mode to output raw machine-readable transition dumps.
3. **Mini TLC Compiler & Intermediate Representation (IR)**:
   A lightweight compiler (written in TypeScript/Node.js) parses TLC's output graph, abstracts concrete variable bindings into operator-facing state labels using a `view.js` projection, and collapses symmetry.
4. **Mermaid / Pele Rendering**:
   The backend translates the IR into standard Mermaid (`stateDiagram-v2`) or Pele syntax. States that violate invariants are explicitly badged (`breaks` or `mayBreak`), showing the exact shortest bug path.
5. **Drift Replay**:
   The counterexample sequence from TLC is executed as an empirical test against the real application code. If the bug cannot be reproduced in real code, the model is flagged as drifted.

---

## 4. The "Spec-to-Code Gap" & How Modern Verification Layers It

A critical vulnerability of classical formal methods is **model drift**:
- You verify a TLA+ model.
- An autonomous coding agent edits the TypeScript implementation.
- The proof still passes, but the real code now has a race condition because the code diverged from the model.

### 4.1 The Three-Layer Solution
Frontier engineering bridges this gap by layering verification:
1. **Model-Based Verification (TLA+)**: Proves that the high-level architecture has zero deadlocks or illegal transitions.
2. **Property-Based Invariant Verification (PBT)**: Generates thousands of randomized inputs directly against the live TypeScript code (e.g. `fast-check` or custom generators).
3. **Empirical Runtime Verification**: Sandboxed execution (headless agent sessions, CDP DOM inspection, process exit-code audits) confirming that the real system behaves as expected.

---

## 5. Architectural Blueprint for `mcness`

To bring these principles into `mcness` while preserving its zero-dependency, lightweight Termux/Linux execution model:

### 5.1 Artifact 1: Canonical TLA+ Specification (`evolution/constitution/mcness.tla`)
Formally define the `mcness` self-evolution engine:
- States: `IDLE`, `READING_LEDGER`, `EVALUATING_BASELINE`, `RECOVERING`, `PROCESSING_QUEUE`, `FINALIZING`.
- Variables: `cycleLock`, `watchLock`, `queue`, `activePatch`, `consecutiveFailures`, `appliedWeekly`.
- Invariants:
  - `L1NonTampering`: $\forall p \in \text{admitted}, \text{target}(p) \ne \text{"L1"}$.
  - `L2Monotonicity`: Benchmarks and anchors can only grow ($\text{anchors}_{\text{next}} \supseteq \text{anchors}_{\text{prev}}$).
  - `DeadlockFree`: System never gets stuck in an unrecoverable non-IDLE state when PID dies.
  - `BoundedCaps`: Resource ceilings are never exceeded regardless of input flood.

### 5.2 Artifact 2: Model-Based Statechart Extractor
A TypeScript utility in `evolution/builder/tools/extract-statechart.ts` that:
- Reads either TLC output traces or the runtime `StateSnapshot` registry.
- Generates live Mermaid diagrams showing valid vs invalid state transitions directly in the mcness Dashboard (`http://localhost:3110`).

### 5.3 Artifact 3: Modern Alternatives (Quint / Apalache)
- While TLA+ requires Java/JVM for TLC, **Quint** (from Informal Systems) is an executable specification language with modern TypeScript/Rust-like syntax, compiling down to TLA+ and run directly via Node.js/npm (`@informalsystems/quint`). This allows running formal simulation natively in Termux without a full JVM install.

---

## 6. Conclusion & Next Steps

Formal methods are no longer an ivory-tower luxury; in an era where AI agents autonomously mutate software, they represent the mathematical bedrock of trust.

By combining:
1. **Sandboxed Runtime Verification** (already delivered in `smoke.ts`),
2. **HFSM Statecharts** (already delivered in `statechart.ts`), and
3. **Formal Invariant Verification & TLA+ Modeling**,

`mcness` establishes a verifiable, self-healing, and tamper-proof autonomous harness.
