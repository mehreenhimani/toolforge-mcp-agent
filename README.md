# ToolForge MCP Agent

An MCP-style tool-calling agent for e-commerce operations: it plans a chain of
typed tool calls, pauses for **human approval before any refund**, enforces
per-role refund limits, blocks prompt injection, retries transient failures,
and writes every step to an audit log — with a full tool-call trace timeline
in the UI.

> **Honest scope up front:** the tools are **local mocks** exposed through an
> MCP-shaped registry (name + description + JSON-Schema input + permission +
> risk level — the same shape an MCP server publishes via `tools/list`). This
> app does **not** connect to real external MCP servers, does not speak the MCP
> wire protocol, and touches no real payment, email, ticket or CRM system.
> The architecture is deliberately built so each local handler can later be
> swapped for a real MCP client call without changing the planner, executor,
> approval gate or audit log.

## Who it is for

- **E-commerce / customer-operations teams** drowning in repetitive order,
  refund, ticket and email work who want an agent that helps without ever
  moving money unsupervised.
- **AI Product Managers / builders** who need a credible, demoable reference
  for safe tool-calling: registry design, approval gates, role limits,
  injection defence and auditability — the parts that decide whether an agent
  is deployable in a regulated or money-moving workflow.
- **Interview / portfolio reviewers** who want to click real scenarios
  (including attacks) and inspect the trace, instead of reading claims.

## What it does

1. Operator picks a scenario (or writes a request) and an acting role.
2. **Injection guard** scans the request; override / bypass / exfiltration
   patterns are blocked before any planner or tool runs.
3. **Planner** proposes a tool chain — deterministic mock planner by default
   (clearly labelled, no LLM called), or Claude if `ANTHROPIC_API_KEY` is set
   on the server. The plan is validated against the registry allowlist.
4. **Executor** runs each step only after re-checking permission, JSON-Schema
   arguments and (for refunds) the role limit. Retryable tools retry with
   backoff; the money tool never auto-retries.
5. **`refund.issue` always pauses** at a human approval gate. A manager/admin
   approves or rejects (separation of duties enforced server-side). No money
   moves, and no confirmation email sends, before approval.
6. **Tool output is scanned too**: instruction-like text planted inside order
   data is quarantined and treated as data, never instructions.
7. Every event lands in an **audit log** (downloadable JSON) and a visual
   **trace timeline**.

### Tools in the registry

| Tool | Risk | Permission | Notes |
|---|---|---|---|
| `order.lookup` | read | `order:read` | Order, customer, carrier, tracking |
| `refund.check_eligibility` | read | `refund:check` | 30-day window + max refundable |
| `refund.issue` | **money** | `refund:request` | **Approval gate + role limit, never retries** |
| `ticket.create` | write | `ticket:create` | Human escalation with priority |
| `email.send` | write | `email:send` | Mock outbox, templated, retryable |
| `crm.update` | write | `crm:update` | Note + tags + sentiment |

### Roles and limits

| Role | Can request refund ≤ | Can approve ≤ |
|---|---|---|
| Viewer | €0 (read-only) | €0 |
| Agent Operator | €50 | — |
| Ops Manager | €500 | €500 |
| Admin | €1,000 | €1,000 |

### Clickable sample scenarios

Damaged-item refund (approval flow) · late-delivery partial refund ·
where-is-my-order (viewer permissions) · frustrated-customer escalation ·
**prompt-injection attack (blocked)** · over-limit refund (blocked) ·
flaky email provider (retry succeeds) · malicious note inside order data
(quarantined, no refund).

## How success is measured

For a real deployment, judge this product on:

- **Safety:** 0 refunds issued without recorded human approval; 0 over-limit
  refunds; injection attempts blocked/quarantined (target: 100% of the
  scenario suite, then red-team continuously).
- **Usefulness:** % of order/refund/ticket requests resolved end-to-end with
  one approval click; median operator time per case vs. manual handling.
- **Quality:** eligibility decisions matching policy on sampled cases;
  customer email correctness; ticket routing accuracy.
- **Reliability:** tool-call success rate, retry recovery rate, p95 run time.
- **Auditability:** 100% of runs reconstructable from the audit log alone.
- **Cost:** planner cost per resolved case (mock mode: €0; Claude mode:
  measure tokens per plan).

Locally, success = `npm test` green (approval flow, rejection, injection
block, over-limit block, permission denial, retry, tool-output quarantine)
and every scenario behaving as labelled in the UI.

## Steps to run locally

```bash
cd ~/workspace/mcp-agent-ai-app
npm install
npm test          # unit + smoke tests (mock planner, no key needed)
npm run build     # production build check
npm run dev       # http://localhost:3000
```

Optional Claude planning (server-side only, never commit a key):

```bash
cp .env.example .env.local   # then set ANTHROPIC_API_KEY in .env.local
npm run dev
```

Without a key the UI labels the planner as **“Mock planner — deterministic
rules, no LLM called”** and everything still works.

## Tech stack

- **Next.js 15 (App Router) + React 19**, plain JavaScript (ES modules)
- API routes: `POST /api/agent`, `POST /api/agent/approve`, `GET /api/tools`
  (MCP-shaped `tools/list` view)
- Core logic in `lib/`: `tools.js` (registry + schema validation),
  `planner.js` (mock + optional Anthropic), `agent.js` (executor, approval
  gate, retry, audit), `guard.js` (injection patterns), `store.js`
  (in-memory mock data + roles), `scenarios.js`
- Tests: Node's built-in test runner (`node --test`), no extra dependencies
- UI: custom CSS, dark slate / orange theme, responsive, no UI library

## How it works (architecture)

```
Operator request (role + prompt)
  → 🛡 Injection guard        (blocks override / bypass / exfiltration)
  → 🧭 Planner                (mock rules, or Claude with env key)
  → Plan validation           (registry allowlist + step cap)
  → ⚙ Executor                (permission → schema → limit → tool call → retry)
  → ⏸ Human approval gate     (refund.issue only; manager/admin decides)
  → 🔧 Tool registry          (6 MCP-style local tools, mock handlers)
  → 🧾 Audit log + trace      (every step, downloadable JSON)
```

The key safety property: **the planner only proposes; the executor disposes.**
Permissions, schema, refund limit and the approval gate are re-checked in the
executor independently of the planner, so a hallucinating or manipulated
planner (mock or LLM) still cannot move money on its own.

## Costs

- **Mock mode (default): €0.** No API key, no external calls, runs locally.
- **Claude planning (optional):** one Messages API call per run
  (`ANTHROPIC_MODEL`, default `claude-sonnet-5-6`); cost depends on your
  Anthropic pricing and prompt size — set a spend limit in your Anthropic
  console before enabling. Execution safeguards are identical either way.
- **Hosting:** live public beta at https://toolforge-mcp-agent.vercel.app (MCP-style local mock tools, human approval before refund). Any Node host also works;
  note the in-memory state limit below before deploying.

## Honest limits

- **MCP-style, not MCP-connected.** Local mock tools behind an MCP-shaped
  registry; no real external MCP servers and no MCP wire protocol. Claiming
  otherwise would be false. Next step: replace handlers with an MCP client
  (`tools/list` / `tools/call` over stdio or HTTP) behind the same executor.
- **Mock data and side effects.** Orders ORD-1042…ORD-1047 are invented;
  refunds, emails, tickets and CRM notes exist only in server memory.
- **In-memory state.** Runs, approvals and audit reset on server restart and
  are not shared across instances. Production needs durable storage and
  authenticated users instead of a role dropdown.
- **Guard is pattern-based.** It blocks the demonstrated attack classes and
  quarantines planted tool-output instructions, but pattern lists are not a
  complete defence; production needs layered controls (allowlists, output
  handling, human review — the gate here is the real backstop for money).
- **Mock planner is rule-based.** It understands order ids and refund /
  ticket / tracking intents, not arbitrary language. Claude mode generalises
  planning, but plans are still constrained to the same six tools.
- **No auth, rate limiting or multi-tenancy** — it is a local portfolio /
  reference build, not a production service.
