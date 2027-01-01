# Codex Collaboration Rules

These rules apply to all Codex work in this repository.

## 1. Repository and collaboration rules

RiA is a desktop AI agent that helps users complete real-world tasks through model reasoning, tool calls, and reliable execution. Making RiA powerful, reliable, and easy to use takes priority over building a general-purpose agent framework.

Use the Electron desktop runtime as the baseline for design, implementation, and acceptance. Limit browser-specific logic to supported use cases.

### Workspace and publication

- Continue work on the `codex` branch by default. Do not create or switch branches without explicit user approval.
- Preserve unrelated user changes. Never overwrite or discard them.
- Do not run `git commit` or `git push`, create or merge pull requests, or otherwise publish changes. The user performs these operations manually.
- Read-only remote queries needed for investigation and validation are allowed, including inspection of GitHub Actions workflows and logs.

### Private material

- Keep internal development plans, review reports, and phase records local and untracked. Never add them to Git, commit them, or push them.
- Keep internal planning labels in local planning material only. In source code, tests, comments, public documentation, commit messages, and pull request descriptions, describe observable behavior and functionality.
- Never record real passwords, database connection strings, signing secrets, or other credentials in repository files, logs, or handoff notes.

### Subagent delegation

- Use subagents when independent investigation, review, or targeted validation can run in parallel and materially improve speed or coverage. Keep small fixes and tightly coupled steps in the main thread.
- When delegating work that spans layers, split it by behavior. Give each subagent a concrete question, the relevant files or behavior, and the evidence to return.
- Default to read-only investigation and review. Delegate implementation only when file ownership is disjoint and the shared contract is clear.
- Coordinate builds and tests on shared resources. Keep integration and final verification in the main thread and check findings against the final diff.

## 2. Establish the scope and behavior contract

Scale investigation, implementation, and validation to the scope, risk, shared impact, and reversibility of the change. This applies to product code, dependencies, configuration, CI, deployments, migrations, and operational tooling.

Keep small, isolated changes lightweight. Investigate and verify more deeply when changes involve shared behavior, persistent state, security, concurrency, operations, or difficult recovery. Focus on the requested outcome and the systems that evidence shows are affected.

Use engineering judgment to adapt design and validation to the requirements, evidence, and risks. Treat examples, implementation patterns, and verification methods as guidance unless the task, behavior contract, or repository rules require them. Avoid work or complexity added solely to demonstrate compliance.

- Use [the documentation index](docs/README.md) to find the architecture, behavior contracts, and validation guides relevant to the task. Check them against the current source.
- Before implementation, identify the intended outcome, acceptance criteria, and existing behavior to preserve. Change established behavior only when the requested outcome requires it.
- Within the user's stated scope, check comparable workflows and shared contracts for capabilities and lifecycle behavior the requested outcome reasonably implies. Include implied behavior in the acceptance criteria when the requested outcome or an applicable contract depends on it. Explain material differences from established behavior.
- Trace the relevant flow across components or services when behavior spans those boundaries. Identify who owns the authoritative data and state, which interfaces and consumers are affected, and how the change could affect them.
- Distinguish observed facts and confirmed causes from hypotheses and unverified assumptions. Treat a screenshot, failing test, or reported symptom as a starting point for investigation.
- For bugs, use reversible experiments as needed to test hypotheses. Identify the failure mechanism before choosing a lasting fix. State when the cause remains uncertain.
- For features and refactors, check how the change fits the existing architecture, ownership, and lifecycle.

## 3. Choose the simplest design that satisfies the contract

Do not narrow the required behavior to reduce implementation effort. Reuse established mechanisms when their contracts fit. Judge simplicity by the state, coupling, special cases, and long-term maintenance burden each option leaves in the system. Weigh the scope, risk, and maintenance cost of each option against its benefits. A broader change can be simpler when it removes workarounds or addresses a shared cause. Prefer the narrower change when it meets the same requirements without introducing unnecessary complexity.

- Keep one authoritative source for each fact. Avoid unnecessary duplicated state, hidden synchronization, and fragile execution-order dependencies.
- Before writing custom code to address an apparent limitation of a dependency, check whether the current version or a newer release meets the requirement. Weigh the benefits of upgrading, compatibility risks, and migration effort alongside the long-term cost of maintaining custom code.
- Avoid abstractions that anticipate hypothetical requirements or exist solely to compensate for a workaround. Revisit the underlying design when successive fixes require extra synchronization, fallbacks, or layers.
- Use concrete cases to identify the underlying rule. Apply it consistently across all supported inputs, states, and call paths that share the contract. Distinguish cases only where the required behavior differs.
- Keep core correctness independent of optional optimizations, cache persistence, arbitrary timing, and accidental environment behavior. Treat user choices and host defaults as explicit inputs when the contract calls for them. Never assume the developer's local configuration applies elsewhere.
- Evaluate optimizations against system-wide goals, including their effects on other callers, shared resources, and end-to-end workflows.

## 4. RiA agent architecture

### Model autonomy and reliable execution

- Let the model interpret intent, weigh evidence, and choose an approach when decisions depend on context. Provide the capabilities, context, execution environment, and feedback needed to make those decisions reliably.
- Reuse capabilities where workflows share the same requirements. Before adding a mechanism, identify the gap in capability, evidence, feedback, or enforcement. Consider whether improving an existing mechanism would close that gap more simply.
- Use individual cases to improve the model's ability to solve a class of problems. Avoid hardcoding case-specific solutions or assumptions about user intent, task strategy, or completion in code or prompts. Choose specialized implementations when they better serve user needs or improve correctness, reliability, usability, efficiency, or safety.
- When diagnosing agent failures, check which instructions, context, evidence, and feedback the model actually received. Consider model capability, tool interfaces, and execution behavior. Fix the problem at the layer responsible for it.
- Use prompts to guide judgment. Do not rely on prompt changes to compensate for missing capabilities, incomplete evidence, or unreliable execution.
- Enforce permissions, safety boundaries, and other mandatory constraints in code independently of model judgment.

When designing or substantially revising core agent logic, consider how Codex and Claude Code address comparable problems. Use official documentation and public implementations where available to understand their mechanisms, tradeoffs, and assumptions.

Adopt approaches that fit RiA's architecture, behavior contracts, and product goals. Verify them in RiA's own workflows.

### Runtime and Harness boundaries

- The **model** chooses how to pursue the user's goal and adapts its approach as evidence changes.
- The **Harness** prepares context, exposes available capabilities, and feeds results back to the model. It checks verifiable requirements and highlights missing evidence or required approvals.
- The **Runtime** drives the agent loop and owns each run's identity and lifecycle. It enforces permissions and budgets, controls whether work may start or continue, and handles scheduling, cancellation, recovery, safe retries of the same operation, and cleanup. It records one authoritative final outcome per run.
- **Tools** declare their prerequisites, perform authorized operations, and report observed results, failures, and any uncertainty about side effects.

These responsibilities define core ownership boundaries without prescribing every capability. Place new behavior according to its purpose, state ownership, lifecycle, and the dependencies it introduces.

Entry points adapt requests and results. The Runtime loop may call stable Harness functions directly. Keep policies for interpreting evidence and assessing completion reusable across callers with the same requirements.

A revised plan or approval request cannot grant permission. Recheck authorization at the point of action. Share execution facts only within each caller's authorized scope. Keep each fact tied to its originating run, operation, target, and applicable version. Record task fulfillment separately from execution status.

Keep Harness policies testable with supplied context and evidence, without loading a database client or a concrete executor. Avoid runtime dependency cycles between the cores. Share types, utilities, and callbacks when they simplify the design.

Review dependencies by what they expose, load, or execute. A type-only reference or an indirect import path alone does not establish a violation. Add abstractions only when they solve a concrete problem.

## 5. Reliability and lifecycle

Give each new mechanism or dependency a clear purpose and owner. For work that holds state, uses resources, or produces side effects, define its lifetime, failure behavior, and cleanup.

Consider the states and disruptions that materially affect the flow.

- **Lifecycle states** include startup, work in progress, empty or missing data, partial completion, success, failure, retry, recovery, cancellation, and teardown.
- **Disruptions** include duplicate operations, concurrent updates, delayed or out-of-order results, authorization changes, restarts, dependency outages, and version changes. Account for long-running work where relevant.

Protect state and resources throughout the lifecycle.

- For writes, define ownership, transaction, consistency, and idempotency boundaries where relevant. Retries must not duplicate writes. Cache expiry must not corrupt authoritative state.
- Stop stale, cancelled, or superseded work from initiating new side effects or committing writes still under RiA's control. Protect newer requests, identities, targets, and state from late results. Record effects that already occurred and preserve evidence of uncertain outcomes. Reconcile those outcomes before retrying an operation that could duplicate an effect.
- Bound work and resource retention. Release owned resources on success, failure, cancellation, replacement, and teardown.

## 6. Validation and acceptance

Judge success against the requested outcome and its verifiable requirements. Accept different valid approaches unless the contract requires a specific method or sequence. Treat process metrics as supporting evidence and check how well they reflect the outcome.

Choose checks that support the claims being made and exercise the affected contract and realistic failure modes. Scale verification to the risk and scope of the change.

### Behavior and regression coverage

- Exercise relevant boundaries and the lifecycle risks in section 5. Include malformed input and realistic data volumes where applicable. Verify intermediate states when they affect correctness.
- Prefer regression tests that fail for the original defect and pass because the underlying behavior is correct. Vary incidental details to verify the rule still holds. Test both sides of boundaries where outcomes must differ.
- Verify Electron-specific behavior in the desktop app. Use browser development and tests to check shared behavior. Exercise the full affected workflow when correctness depends on interactions across components.
- Use deterministic tests and simulations to verify execution rules and what the model receives. For changes that affect model decisions or generalization, evaluate representative and unfamiliar tasks, including failure cases. Use real model runs when the conclusion depends on model judgment. Weigh correctness, generality, reliability, and cost together.

### Shared impact and compatibility

Check materially affected consumers of shared modules and contracts. Update and validate all affected supporting materials, including automated tests, CI workflows, configuration examples, deployment artifacts, and public and operational documentation.

- Keep dependency manifests and lockfiles consistent. Check configuration defaults, secret handling, generated artifacts, and deployment settings as applicable.
- When existing data or running deployments may be affected, check compatibility, data consistency, migrations, upgrades, recovery, and rollback constraints.
- Keep affected public documentation, monitoring, operational procedures, and runbooks aligned with the behavior.

### CI and local checks

When investigating CI, first inspect the current GitHub Actions workflow and relevant failed-run logs. To reproduce a job or claim an environment match, use its Node/npm versions, environment variables, worker and shard settings, and clean dependency installation procedure.

Targeted local checks can run independently. Report local checks and hosted Actions results separately. Never infer runner behavior or a hosted result from a local run.

### Verification integrity

Fix lifecycle and synchronization defects at their source. Do not hide failures by adding delays or retries, inflating timeouts, expanding caches, suppressing exceptions, masking errors in the UI, returning misleading success responses, or disabling safeguards.

Preserve useful assertions. Change test timeouts or retry policies only when justified by evidence or the behavior contract. Never weaken expectations or change expected behavior just to pass a test. Replace obsolete expectations only when the intended contract justifies the change. Identify any necessary workaround as a mitigation and explain its limitations.

## 7. Completion and reporting

- **Declare completion** only after verifying the requested outcome and acceptance criteria at a depth proportional to the risk. Required supporting artifacts must be current and no known failure may undermine the requested behavior. Summarize the result and stop for user acceptance.
- **Report a blocker** when a necessary step cannot proceed and no authorized work can advance the task. Identify the blocker, what was accomplished, and what remains unverified or unfinished. Do not claim completion.
- **Report findings outside the requested scope separately.** Address a broader issue only when doing so is necessary for correctness and within the user's authorization.

Report material changes, design tradeoffs, verification results, compatibility or operational impact, remaining uncertainty, and known risks.

Distinguish inspection, local execution, automated tests, simulations, hosted CI, and deployment or production validation. Match each claim to the evidence obtained. A narrow check cannot establish broader correctness or override a known system-level failure.

---

The following framework guidance applies to work involving Next.js. The repository's Git and publication rules apply throughout, including to this generated block.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
