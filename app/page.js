"use client";

import { useEffect, useMemo, useState } from "react";
import { SCENARIOS } from "../lib/scenarios.js";

const ROLE_OPTIONS = [
  { id: "viewer", label: "Viewer — read-only, €0 refund" },
  { id: "agent_operator", label: "Agent Operator — request ≤ €50" },
  { id: "ops_manager", label: "Ops Manager — request/approve ≤ €500" },
  { id: "admin", label: "Admin — request/approve ≤ €1,000" },
];

const TRACE_ICON = {
  run_started: "▶", guard_passed: "🛡", guard_blocked: "⛔", guard_flag: "⚠",
  plan: "🧭", tool_call: "🔧", tool_result: "✓", tool_retry: "↻", tool_error: "✕",
  approval_gate: "⏸", approval_granted: "✅", approval_rejected: "✋", approval_denied: "🚫",
  permission_denied: "🔒", validation_failed: "✕", blocked: "🧱", skipped: "⤼", run_completed: "🏁",
};

function Json({ value }) {
  if (value === undefined || value === null) return null;
  return <pre className="json">{JSON.stringify(value, null, 2)}</pre>;
}

export default function Page() {
  const [prompt, setPrompt] = useState(SCENARIOS[0].prompt);
  const [role, setRole] = useState(SCENARIOS[0].role);
  const [approverRole, setApproverRole] = useState("ops_manager");
  const [activeScenario, setActiveScenario] = useState(SCENARIOS[0].id);
  const [run, setRun] = useState(null);
  const [audit, setAudit] = useState([]);
  const [registry, setRegistry] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    fetch("/api/tools").then((r) => r.json()).then(setRegistry).catch(() => setRegistry(null));
  }, []);

  const stats = useMemo(() => {
    if (!run) return null;
    return {
      tools: run.trace.filter((t) => t.type === "tool_call").length,
      retries: run.trace.filter((t) => t.type === "tool_retry").length,
      guard: run.trace.filter((t) => t.type.startsWith("guard")).length,
      audit: audit.length,
    };
  }, [run, audit]);

  function pickScenario(s) {
    setActiveScenario(s.id);
    setPrompt(s.prompt);
    setRole(s.role);
    setRun(null); setAudit([]); setError("");
  }

  async function callApi(url, body) {
    setBusy(true); setError("");
    try {
      const res = await fetch(url, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      setRun(data.run); setAudit(data.audit ?? []);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  const runAgent = () => callApi("/api/agent", { prompt, role });
  const decide = (decision) =>
    callApi("/api/agent/approve", {
      runId: run.id, approvalId: run.pendingApproval.approvalId, decision, approverRole,
    });

  function downloadAudit() {
    const blob = new Blob([JSON.stringify({ run, audit }, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = `toolforge-${run?.id ?? "run"}-audit.json`; a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <main>
      <header className="hero">
        <div className="heroInner">
          <div className="badgeRow">
            <span className="badge orange">MCP-style tool registry</span>
            <span className="badge">Human approval before money moves</span>
            <span className="badge">{registry ? `Planner: ${registry.planner}` : "Planner: checking…"}</span>
          </div>
          <h1>ToolForge <span>MCP Agent</span></h1>
          <p className="lede">
            A tool-calling agent for e-commerce operations. It plans, calls typed tools
            (order lookup, refund eligibility, refunds, tickets, email, CRM), pauses for a
            human before any refund, enforces role limits, blocks prompt injection, retries
            transient failures — and writes every step to an audit log.
          </p>
          <p className="honest">
            Honest scope: tools are <strong>local mocks</strong> behind an MCP-shaped registry
            (name + description + JSON Schema + permission + risk). No real external MCP server,
            payment, email or CRM is touched. Set <code>ANTHROPIC_API_KEY</code> on the server to
            swap the labelled mock planner for Claude planning — execution safeguards stay identical.
          </p>
          <div className="heroStats">
            <div><strong>6</strong><span>typed tools</span></div>
            <div><strong>4</strong><span>roles with limits</span></div>
            <div><strong>€0</strong><span>cost in mock mode</span></div>
            <div><strong>100%</strong><span>steps audit-logged</span></div>
          </div>
        </div>
      </header>

      <section className="wrap grid2">
        <div className="card">
          <h2>1 · Pick a scenario or write a request</h2>
          <div className="scenarios">
            {SCENARIOS.map((s) => (
              <button key={s.id} className={activeScenario === s.id ? "scenario active" : "scenario"} onClick={() => pickScenario(s)}>
                <span className="scenarioTitle">{s.icon} {s.title}</span>
                <span className="scenarioExpect">{s.expect}</span>
              </button>
            ))}
          </div>
          <label className="field">
            <span>Operator request</span>
            <textarea rows={4} value={prompt} onChange={(e) => { setPrompt(e.target.value); setActiveScenario(""); }} />
          </label>
          <div className="row">
            <label className="field grow">
              <span>Acting role (permissions + refund limit)</span>
              <select value={role} onChange={(e) => setRole(e.target.value)}>
                {ROLE_OPTIONS.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}
              </select>
            </label>
            <button className="primary" onClick={runAgent} disabled={busy || !prompt.trim()}>
              {busy ? "Running…" : "▶ Run agent"}
            </button>
          </div>
          {error && <p className="errorBox">⚠ {error}</p>}
          <p className="muted small">
            Try order ids ORD-1042 … ORD-1047. Mention “refund €…”, “ticket / escalate”, or
            “tracking email” and the planner will compose the tool chain.
          </p>
        </div>

        <div className="card">
          <h2>2 · Result</h2>
          {!run && <p className="muted">Run a scenario to see the plan, the tool-call trace, and — for refunds — the approval gate pause execution before any money moves.</p>}
          {run && (
            <>
              <div className="statusRow">
                <span className={`status status-${run.status}`}>{run.status.replaceAll("_", " ")}</span>
                <span className="muted small">{run.id} · {run.plannerLabel}</span>
              </div>
              {stats && (
                <div className="miniStats">
                  <div><strong>{stats.tools}</strong><span>tool calls</span></div>
                  <div><strong>{stats.retries}</strong><span>retries</span></div>
                  <div><strong>{stats.guard}</strong><span>guard events</span></div>
                  <div><strong>{stats.audit}</strong><span>audit entries</span></div>
                </div>
              )}
              {run.answer && <p className="answer">{run.answer}</p>}
              {run.plan?.steps?.length > 0 && (
                <>
                  <h3>Plan</h3>
                  <ol className="planList">
                    {run.plan.steps.map((s, i) => (
                      <li key={i}><code>{s.tool}</code>{s.why ? <span> — {s.why}</span> : null}</li>
                    ))}
                  </ol>
                </>
              )}
            </>
          )}

          {run?.pendingApproval && (
            <div className="approvalCard" role="alert">
              <h3>⏸ Human approval required — no money has moved</h3>
              <p>
                Refund <strong>€{run.pendingApproval.amount}</strong> for{" "}
                <strong>{run.pendingApproval.args.orderId}</strong> ({run.pendingApproval.args.reason}),
                requested by <strong>{run.pendingApproval.requestedBy}</strong> (limit €{run.pendingApproval.requesterLimit}).
              </p>
              <div className="row">
                <label className="field grow">
                  <span>Approver role</span>
                  <select value={approverRole} onChange={(e) => setApproverRole(e.target.value)}>
                    {ROLE_OPTIONS.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}
                  </select>
                </label>
                <button className="approve" onClick={() => decide("approve")} disabled={busy}>✅ Approve refund</button>
                <button className="reject" onClick={() => decide("reject")} disabled={busy}>✋ Reject</button>
              </div>
              <p className="muted small">Try approving as Viewer or Operator — the gate refuses and stays paused. Separation of duties is enforced server-side.</p>
            </div>
          )}
        </div>
      </section>

      {run && (
        <section className="wrap grid2">
          <div className="card">
            <h2>3 · Tool-call trace timeline</h2>
            <ol className="timeline">
              {run.trace.map((t) => (
                <li key={t.seq} className={`trace trace-${t.type}`}>
                  <span className="traceIcon">{TRACE_ICON[t.type] ?? "•"}</span>
                  <div>
                    <div className="traceTitle">{t.title}</div>
                    {t.why && <div className="muted small">Why: {t.why}</div>}
                    {t.detail && <div className="small">{t.detail}</div>}
                    {t.args && <details><summary>Arguments</summary><Json value={t.args} /></details>}
                    {t.result && <details><summary>Result</summary><Json value={t.result} /></details>}
                    {t.steps && <div className="muted small">{t.steps.map((s) => s.tool).join(" → ")}</div>}
                  </div>
                </li>
              ))}
            </ol>
          </div>

          <div className="card">
            <h2>4 · Audit log</h2>
            <p className="muted small">Append-only record of this run: guard checks, plan, every tool call, retries, approval decisions. In a real deployment this ships to durable storage.</p>
            <div className="auditScroll">
              <table>
                <thead><tr><th>#</th><th>Event</th><th>Actor / tool</th></tr></thead>
                <tbody>
                  {audit.map((a) => (
                    <tr key={a.seq}><td>{a.seq}</td><td><code>{a.event}</code></td><td>{a.actor ?? a.tool ?? "—"}</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
            <button className="ghost" onClick={downloadAudit}>⬇ Download run + audit JSON</button>
            {run.context && (
              <>
                <h3>Side effects (mock)</h3>
                <Json value={{
                  refund: run.context.refund, ticket: run.context.ticket,
                  emails: run.context.emails, crm: run.context.crm,
                }} />
              </>
            )}
          </div>
        </section>
      )}

      <section className="wrap">
        <div className="card">
          <h2>Architecture — planner proposes, executor disposes</h2>
          <div className="arch" aria-label="Architecture diagram">
            {[
              ["Operator request", "role + prompt"],
              ["🛡 Injection guard", "blocks override / bypass / exfiltration"],
              ["🧭 Planner", "mock rules or Claude (env key)"],
              ["Plan validation", "registry allowlist + JSON Schema"],
              ["⚙ Executor", "permissions · limits · retry"],
              ["⏸ Approval gate", "human decides before money"],
              ["🔧 Tool registry", "6 MCP-style local tools"],
              ["🧾 Audit log", "every step recorded"],
            ].map(([title, sub], i, arr) => (
              <div className="archStep" key={title}>
                <div className={title.includes("Approval") ? "archBox gate" : "archBox"}>
                  <strong>{title}</strong><span>{sub}</span>
                </div>
                {i < arr.length - 1 && <span className="archArrow">→</span>}
              </div>
            ))}
          </div>
          <p className="muted small">
            Key safety property: the planner (rule-based or LLM) can only <em>propose</em> a plan.
            The executor independently re-checks permissions, schema, refund limit and the approval
            gate before any handler runs — so a compromised or hallucinating planner still cannot
            move money on its own. Tool output is scanned too and treated as data, never instructions.
          </p>
        </div>
      </section>

      <section className="wrap grid2">
        <div className="card">
          <h2>Tool registry (MCP-style tools/list)</h2>
          {!registry && <p className="muted">Loading registry from /api/tools…</p>}
          {registry?.tools?.map((t) => (
            <details key={t.name} className="toolCard">
              <summary>
                <code>{t.name}</code>
                <span className={`risk risk-${t.risk}`}>{t.risk}</span>
                {t.requiresApproval && <span className="risk risk-gate">approval gate</span>}
                <span className="muted small">{t.permission}</span>
              </summary>
              <p className="small">{t.description}</p>
              <Json value={t.inputSchema} />
            </details>
          ))}
        </div>

        <div className="card">
          <h2>Permissions &amp; refund limits</h2>
          <table>
            <thead><tr><th>Role</th><th>Request ≤</th><th>Approve ≤</th><th>Permissions</th></tr></thead>
            <tbody>
              {registry?.roles?.map((r) => (
                <tr key={r.id}>
                  <td><strong>{r.label}</strong></td>
                  <td>€{r.refundLimit}</td>
                  <td>€{r.canApproveUpTo}</td>
                  <td className="small">{r.permissions.join(", ")}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <h3>Guardrails in this build</h3>
          <ul className="tight">
            <li>Prompt-injection guard on the request <em>and</em> on tool output (quarantine).</li>
            <li>Human approval gate before <code>refund.issue</code> — always, no exceptions.</li>
            <li>Per-role refund limit enforced before the gate; over-limit = escalation.</li>
            <li>Schema validation of every tool argument; unknown tools rejected.</li>
            <li>Retry with backoff only for retryable, idempotent-safe tools — never for refunds.</li>
            <li>Full audit log per run, downloadable as JSON.</li>
          </ul>
        </div>
      </section>

      <footer className="wrap muted small">
        ToolForge MCP Agent · local portfolio build · mock data only (ORD-1042…ORD-1047) ·
        no real payments, emails, tickets or CRM records · see README for who it is for,
        success metrics, costs and honest limits.
      </footer>
    </main>
  );
}
