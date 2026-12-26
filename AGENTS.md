# Codex Collaboration Rules

These rules apply to all Codex work in this repository.

- RiA ships as an Electron desktop application. Use the desktop runtime as the baseline for design, implementation, and acceptance. Verify Electron-specific behavior in the desktop app and use browser development and tests to check shared behavior. Scope browser-specific logic to supported use cases.
- Continue work on the `codex` branch by default. Do not create or switch to another branch unless the user explicitly approves it.
- Do not run `git commit`, `git push`, create or merge a pull request, or otherwise publish changes. The user performs all of these operations manually.
- After completing the requested changes, run the relevant validation, summarize the changes and results, and stop for user acceptance.
- Read-only remote queries needed for the task, such as inspecting GitHub Actions workflows or logs, are allowed during investigation and validation.
- Internal development plans, review reports, and phase records must remain local and must never be tracked, committed, or pushed with Git. Keep internal planning labels private to local planning material. Do not include them in source code, test names, code comments, public documentation, commit messages, or pull request descriptions. Describe observable behavior and actual functionality instead.
- Preserve unrelated user changes and never overwrite or discard them.
- Do not record real passwords, database connection strings, signing secrets, or other credentials in repository files, logs, or handoff notes.
- For CI-related validation, first inspect the current GitHub Actions workflow and any relevant failed-run logs. Match its Node/npm versions, environment variables, worker/shard settings and clean dependency installation; do not infer runner behavior from the local machine.
- Report local checks and hosted Actions results separately. A local environment match does not establish that the hosted workflow passed. Fix lifecycle or synchronization defects instead of increasing timeouts or adding retries.

## Subagent delegation

- Use subagents when independent investigation, review, or targeted validation can run alongside the main task and materially improve speed or coverage. Keep small fixes and tightly coupled steps in the main thread.
- For RiA changes spanning layers, split by behavior. Useful assignments include workspace authorization and approval recovery, model input and context compaction, or UI behavior and targeted regression coverage.
- Give each subagent a concrete question, the relevant files or behavior, and the evidence to return. Default to read-only investigation and review. Delegate implementation only when file ownership is disjoint and the shared contract is clear.
- Keep integration and final verification in the main thread. Verify findings against the final diff and coordinate builds and test runs on shared resources.


<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Project-wide Engineering and Acceptance Principles

These principles apply to features, bug fixes, refactoring, performance work, dependencies, configuration, CI, deployment, migrations, and operational tooling.

Apply them **in proportion to the scope, risk, blast radius, reversibility, and shared impact of the change**. Small, isolated changes should remain lightweight. Shared, persistent, security-sensitive, concurrent, operational, or difficult-to-reverse changes require deeper investigation and validation.

Keep investigation and implementation focused on the requested outcome and the systems that evidence shows are affected.

### 1. Understand the contract before changing the system

Before implementation, establish enough of the following to make the change safely:

- the intended outcome and acceptance criteria;
- the current behavior that must remain valid;
- the authoritative sources of data, state, and ownership;
- the relevant interfaces, callers, consumers, and lifecycle;
- the likely blast radius of the change.

Trace the relevant flow across components or services when the behavior crosses those boundaries. Do not reason only from the file, symptom, screenshot, failing test, or endpoint presented.

Distinguish clearly between:

- observed facts;
- confirmed causes;
- hypotheses;
- unverified assumptions.

For a bug, identify the mechanism producing the failure before selecting the remedy.

For a feature or refactor, understand how the change fits the existing architecture, ownership model, and lifecycle before introducing a new mechanism.

Do not optimize for making a screenshot, endpoint, demo, test, or immediate task appear successful while leaving the underlying contract unresolved.

Preserve established behavior unless changing it is part of the requested outcome. Make material behavior changes and important design tradeoffs explicit.

### 2. Prefer one coherent source of truth and the simplest design that satisfies the contract

Reuse established mechanisms when their contracts fit the requirement.

Avoid introducing:

- competing sources of truth;
- unnecessary duplicated state;
- hidden synchronization;
- fragile execution-order dependencies;
- abstractions that exist only to compensate for another workaround.

Every new abstraction, dependency, state store, cache, background task, timer, retry, flag, fallback, listener, or queue should have a clear purpose, owner, lifetime, and failure behavior.

If successive patches require additional synchronization, fallback logic, or compensating layers to remain correct, reconsider the underlying design rather than adding another patch.

Core correctness must not depend on:

- an optional optimization;
- cache persistence;
- arbitrary timing assumptions;
- local-machine defaults;
- accidental environment behavior.

Prefer the smallest coherent change that resolves the underlying requirement without creating unnecessary architecture.

Use concrete cases to identify the underlying problem and guide the design. Apply the same rules across all supported inputs, states, and call paths governed by the same behavior contract. Define distinct behavior when the contract calls for it. Keep the scope of the solution proportional to actual requirements. Evaluate optimizations against system-wide goals, accounting for their effects on other callers, shared resources, and end-to-end workflows.

When designing or substantially revising core agent logic, consider how Codex and Claude Code address comparable problems. Use official documentation and public implementations where available to understand the mechanisms, tradeoffs, and assumptions behind their choices. Adopt approaches that fit RiA's architecture, behavior contracts, and product goals, and verify them in RiA's own workflows.

### 3. Design the relevant lifecycle, not only the happy path

For the affected flow, consider the states that materially apply:

- initial;
- loading or in progress;
- normal success;
- empty or absent data;
- partial completion;
- failure;
- retry or recovery;
- cancellation;
- cleanup.

Where relevant, also account for:

- duplicate operations;
- concurrent updates;
- delayed or out-of-order work;
- stale requests or obsolete jobs;
- process restarts;
- dependency outages;
- version changes;
- long-lived execution.

For writes, define transaction, consistency, ownership, and idempotency boundaries where they matter.

Prevent stale or obsolete work from modifying newer state, identities, requests, or targets.

Retries must not duplicate writes. Cache expiry must not corrupt authoritative state. Cancellation and replacement must not leave obsolete work able to commit later.

Keep resource use bounded where materially relevant. Avoid unbounded work or retention, and ensure owned resources are cleaned up across success, failure, cancellation, replacement, and teardown.

Do not hide unresolved failures with:

- arbitrary delays;
- suppressed exceptions;
- misleading success responses;
- visual masking;
- unnecessarily expanded caches;
- disabled safeguards;
- weakened tests;
- excessive retries.

A mitigation is not a resolution. If a workaround is necessary, identify it as such and make its limitations clear.

### 4. Validate contracts and failure modes, not merely implementation details

Choose verification from the requirements, affected contracts, and realistic failure modes rather than from the implementation alone.

Test the boundaries that materially apply, such as:

- empty or malformed input;
- authorization or permission changes;
- repeated execution;
- realistic data sizes;
- dependency failure;
- expiry;
- retries;
- interruption;
- concurrency;
- stale or out-of-order work.

Use representative failure cases to verify the underlying behavior and its relevant boundaries. Prefer regression tests that would fail for the original defect and pass because the underlying behavior is now correct.

Do not:

- remove useful assertions;
- weaken expectations;
- inflate timeouts;
- add arbitrary retries;
- alter expected behavior solely to obtain a passing result.

When an existing expectation is genuinely obsolete, replace it only when the intended contract justifies the change.

Verify the affected workflow at the level appropriate to the change. Depending on the system, this may include:

- unit or integration behavior;
- API contracts;
- browser transitions and intermediate UI states;
- database consistency;
- restart or migration behavior;
- deployment or configuration checks.

Verify meaningful intermediate states when they affect correctness, not only the final result.

A correct screenshot, successful HTTP response, passing unit test, successful build, or successful local run alone does not establish end-to-end correctness when broader behavior is affected.

### 5. Check shared impact conditionally

Update and validate any automated tests, deployment artifacts, CI workflows, configuration examples, or operational documentation affected by the change.

Examples:

- dependency changes → manifests and lockfiles;
- configuration changes → defaults, examples, secrets handling, deployment configuration;
- persistent-data changes → schemas, migrations, upgrades, recovery, rollback constraints;
- CI or build changes → workflows and generated artifacts;
- public behavior changes → compatibility and documentation;
- operational changes → deployment, monitoring, recovery procedures, or runbooks.

When shared modules or contracts change, check materially affected consumers.

For changes that can affect existing data or running deployments, consider compatibility, upgrade behavior, recovery, and rollback before declaring readiness.

### 6. Stop when the evidence is sufficient

Stop when:

- the requested behavior and acceptance criteria are satisfied;
- affected contracts have been verified at a depth proportional to the change;
- no known failure remains within the authorized scope;
- required supporting artifacts are synchronized;
- remaining uncertainty is either immaterial or clearly reported.

If a broader issue is discovered outside the requested scope, report it separately unless it must be addressed for the requested change to be correct.

### 7. Report completion according to evidence

Completion claims must match the evidence actually obtained.

Report the materially relevant parts of:

- what changed;
- what was verified;
- compatibility or operational impact;
- remaining uncertainty;
- known risks;
- external blockers.

Distinguish clearly between:

- code inspection;
- local execution;
- automated tests;
- simulated conditions;
- real CI results;
- deployment or production validation.

Never present one form of evidence as another.

Do not declare the work complete while a known failure of the requested behavior remains.

If an external constraint prevents full completion, identify the constraint and the remaining work rather than presenting a partial result as a full fix.

Passing a narrow test suite does not override a known system-level problem.
