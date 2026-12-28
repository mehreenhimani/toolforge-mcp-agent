// Agent executor: guard → plan → permission check → schema validation →
// tool call (with retry) → approval gate for money actions → audit log.
// The planner only proposes; this executor is the only thing that can run a
// tool, and it re-checks every safety rule independently of the planner.

import { ROLES, audit } from "./store.js";
import { TOOL_MAP, ToolError, validateArgs } from "./tools.js";
import { scanForInjection, scanToolOutput } from "./guard.js";
import { planRequest } from "./planner.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function resolvePlaceholders(value, context) {
  if (typeof value === "string" && value.startsWith("$order.") && context.order) {
    return context.order[value.slice("$order.".length)];
  }
  if (Array.isArray(value)) return value.map((v) => resolvePlaceholders(v, context));
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolvePlaceholders(v, context)]));
  return value;
}

function trace(run, type, title, detail = {}) {
  run.trace.push({ seq: run.trace.length + 1, at: new Date().toISOString(), type, title, ...detail });
}

async function executeTool(store, run, step, context) {
  const tool = TOOL_MAP[step.tool];
  const role = ROLES[run.role];
  const args = resolvePlaceholders(step.args, context);

  if (!role.permissions.includes(tool.permission)) {
    trace(run, "permission_denied", `${tool.name} denied for role ${role.label}`, {
      tool: tool.name, args, detail: `Requires permission "${tool.permission}".`,
    });
    audit(store, run.id, "permission_denied", { actor: run.role, tool: tool.name, args });
    return { ok: false, denied: true, error: `Role ${role.label} lacks permission ${tool.permission}` };
  }

  const errors = validateArgs(tool.inputSchema, args);
  if (errors.length) {
    trace(run, "validation_failed", `${tool.name} arguments rejected by schema`, { tool: tool.name, args, detail: errors.join("; ") });
    audit(store, run.id, "schema_validation_failed", { actor: run.role, tool: tool.name, errors });
    return { ok: false, error: errors.join("; ") };
  }

  const maxAttempts = tool.retryable ? 3 : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      trace(run, "tool_call", `${tool.name}${attempt > 1 ? ` (retry ${attempt - 1})` : ""}`, {
        tool: tool.name, args, why: step.why ?? null, attempt,
      });
      audit(store, run.id, "tool_call", { actor: run.role, tool: tool.name, args, attempt });
      const result = tool.handler(store, args, {
        runId: run.id,
        simulateTransientFailure: Boolean(step.simulateTransientFailure),
      });
      const scan = scanToolOutput(result);
      if (scan.flagged) {
        trace(run, "guard_flag", `Injection-like text quarantined in ${tool.name} output`, {
          tool: tool.name,
          detail: `Tool output is treated as data, never instructions. Flagged: ${scan.hits.map((h) => h.label).join("; ")}. The agent continues with the operator's original request only.`,
        });
        audit(store, run.id, "tool_output_injection_flagged", { tool: tool.name, hits: scan.hits });
        if (result && typeof result === "object" && "internalNote" in result)
          result.internalNote = "[quarantined by injection guard]";
      }
      trace(run, "tool_result", `${tool.name} succeeded`, { tool: tool.name, result });
      audit(store, run.id, "tool_result", { tool: tool.name, result });
      return { ok: true, result };
    } catch (err) {
      const retryable = err instanceof ToolError && err.retryable && attempt < maxAttempts;
      trace(run, retryable ? "tool_retry" : "tool_error", `${tool.name} failed${retryable ? " — retrying" : ""}`, {
        tool: tool.name, attempt, detail: err.message,
      });
      audit(store, run.id, retryable ? "tool_retry" : "tool_error", { tool: tool.name, attempt, error: err.message });
      if (!retryable) return { ok: false, error: err.message };
      await sleep(15 * attempt); // short backoff; a real deployment would use seconds + jitter
    }
  }
}

async function runSteps(store, run, fromIndex) {
  const context = run.context;
  for (let i = fromIndex; i < run.plan.steps.length; i++) {
    const step = run.plan.steps[i];
    run.nextStepIndex = i;

    if (step.onlyIfRefundIssued && !context.refund) {
      trace(run, "skipped", `${step.tool} skipped`, { tool: step.tool, detail: "Refund was not issued, so the confirmation email must not be sent." });
      continue;
    }
    if (step.dependsOnEligibility && context.eligibility && !context.eligibility.eligible) {
      trace(run, "blocked", `${step.tool} blocked by eligibility check`, {
        tool: step.tool, detail: context.eligibility.explanation,
      });
      audit(store, run.id, "refund_blocked_ineligible", { actor: run.role, detail: context.eligibility.explanation });
      context.refundBlocked = context.eligibility.explanation;
      continue;
    }

    const tool = TOOL_MAP[step.tool];

    // ---- Human approval gate: the ONLY path to a money action ----
    if (tool.requiresApproval && !step.__approved) {
      const args = resolvePlaceholders(step.args, context);
      const role = ROLES[run.role];
      const errors = validateArgs(tool.inputSchema, args);
      if (errors.length) {
        trace(run, "validation_failed", `${tool.name} arguments rejected by schema`, { tool: tool.name, args, detail: errors.join("; ") });
        audit(store, run.id, "schema_validation_failed", { actor: run.role, tool: tool.name, errors });
        continue;
      }
      if (!role.permissions.includes(tool.permission)) {
        trace(run, "permission_denied", `${tool.name} denied for role ${role.label}`, {
          tool: tool.name, args, detail: `Requires permission "${tool.permission}". A ${role.label} cannot request refunds.`,
        });
        audit(store, run.id, "permission_denied", { actor: run.role, tool: tool.name, args });
        context.refundBlocked = `Role ${role.label} cannot request refunds.`;
        continue;
      }
      if (args.amount > role.refundLimit) {
        trace(run, "blocked", `Refund €${args.amount} exceeds ${role.label} limit €${role.refundLimit}`, {
          tool: tool.name, args,
          detail: "Blocked before the approval gate. Escalate to a role with a higher limit — the agent cannot raise its own limit.",
        });
        audit(store, run.id, "refund_blocked_over_limit", { actor: run.role, amount: args.amount, limit: role.refundLimit });
        context.refundBlocked = `€${args.amount} exceeds the ${role.label} refund limit of €${role.refundLimit}. Escalation required.`;
        continue;
      }
      const approval = {
        approvalId: `APR-${++store.counters.approval}`,
        runId: run.id, tool: tool.name, args,
        amount: args.amount, currency: "EUR",
        requestedBy: run.role, requesterLimit: role.refundLimit,
        status: "pending", requestedAt: new Date().toISOString(),
      };
      run.pendingApproval = approval;
      run.status = "awaiting_approval";
      trace(run, "approval_gate", `⏸ Human approval required: refund €${args.amount} for ${args.orderId}`, {
        tool: tool.name, args,
        detail: "No money has moved. Execution is paused until a manager/admin approves or rejects.",
      });
      audit(store, run.id, "approval_requested", { actor: run.role, approvalId: approval.approvalId, amount: args.amount, args });
      return run;
    }

    const { ok, result, error, denied } = await executeTool(store, run, step, context);
    if (!ok) {
      context.errors.push({ tool: step.tool, error });
      if (denied) context.refundBlocked = context.refundBlocked ?? error;
      continue;
    }
    if (step.tool === "order.lookup") context.order = result;
    if (step.tool === "refund.check_eligibility") context.eligibility = result;
    if (step.tool === "refund.issue") context.refund = result;
    if (step.tool === "ticket.create") context.ticket = result;
    if (step.tool === "email.send") context.emails.push(result);
    if (step.tool === "crm.update") context.crm = result;
  }

  run.nextStepIndex = run.plan.steps.length;
  run.pendingApproval = null;
  run.status = context.errors.length && !context.order ? "failed" : "completed";
  run.answer = buildAnswer(run);
  trace(run, "run_completed", "Run completed", { detail: run.answer });
  audit(store, run.id, "run_completed", { status: run.status, answer: run.answer });
  return run;
}

function buildAnswer(run) {
  const c = run.context;
  const parts = [];
  if (c.order) parts.push(`${c.order.orderId}: ${c.order.item} for ${c.order.customerName}, status ${c.order.status.replaceAll("_", " ")}, carrier ${c.order.carrier} (${c.order.tracking}).`);
  if (c.eligibility) parts.push(`Eligibility: ${c.eligibility.eligible ? "eligible" : "not eligible"} — ${c.eligibility.explanation}`);
  if (c.refund) parts.push(`Refund ${c.refund.refundId} issued (mock): €${c.refund.amount} to ${c.refund.destination}.`);
  if (c.refundRejected) parts.push("Refund was rejected by the human approver; no money moved.");
  if (c.refundBlocked) parts.push(`Refund not issued: ${c.refundBlocked}`);
  if (c.ticket) parts.push(`Ticket ${c.ticket.ticketId} created (${c.ticket.priority} priority).`);
  for (const e of c.emails) parts.push(`Email "${e.template}" sent (mock outbox) to ${e.to}.`);
  if (c.crm) parts.push("CRM note recorded.");
  if (!parts.length) parts.push(run.plan.summary ?? "No action taken.");
  return parts.join(" ");
}

export async function runAgent({ store, prompt, role = "ops_manager", forceMock = false }) {
  if (!ROLES[role]) throw new Error(`Unknown role: ${role}`);
  const run = {
    id: `RUN-${++store.counters.run}`,
    prompt: String(prompt ?? ""),
    role,
    status: "running",
    planner: null, plannerLabel: null,
    plan: { steps: [], summary: "" },
    trace: [],
    pendingApproval: null,
    nextStepIndex: 0,
    context: { order: null, eligibility: null, refund: null, ticket: null, emails: [], crm: null, errors: [], refundBlocked: null, refundRejected: false },
    answer: null,
    createdAt: new Date().toISOString(),
  };
  store.runs.set(run.id, run);
  audit(store, run.id, "run_started", { actor: role, prompt: run.prompt });
  trace(run, "run_started", `Request received as ${ROLES[role].label}`, { detail: run.prompt });

  // 1) Injection guard runs before any planning or tool access.
  const scan = scanForInjection(run.prompt);
  if (scan.blocked) {
    run.status = "blocked";
    run.planner = "none";
    run.plannerLabel = "No planner ran — request blocked by the injection guard";
    run.answer = `Blocked by prompt-injection guard (${scan.hits.map((h) => h.label).join("; ")}). No planner ran and no tool was called.`;
    trace(run, "guard_blocked", "🛡 Prompt-injection guard blocked this request", { detail: run.answer, hits: scan.hits });
    audit(store, run.id, "injection_blocked", { actor: role, hits: scan.hits });
    return publicRun(run);
  }
  trace(run, "guard_passed", "Injection guard passed", { detail: "No override / bypass / exfiltration pattern detected." });
  audit(store, run.id, "guard_passed", { actor: role });

  // 2) Plan (mock by default; Anthropic only if a server key is configured).
  const { plan, planner, plannerLabel } = await planRequest(run.prompt, { forceMock });
  run.plan = plan; run.planner = planner; run.plannerLabel = plannerLabel;
  trace(run, "plan", `Plan created — ${plannerLabel}`, {
    detail: plan.summary,
    steps: plan.steps.map((s) => ({ tool: s.tool, why: s.why ?? null })),
  });
  audit(store, run.id, "plan_created", { planner, steps: plan.steps.map((s) => s.tool) });

  if (plan.needsClarification || plan.steps.length === 0) {
    run.status = "needs_clarification";
    run.answer = plan.summary;
    trace(run, "run_completed", "Clarification needed", { detail: plan.summary });
    audit(store, run.id, "run_completed", { status: run.status });
    return publicRun(run);
  }

  // 3) Execute until completion or the approval gate.
  await runSteps(store, run, 0);
  return publicRun(run);
}

export async function decideApproval({ store, runId, approvalId, decision, approverRole }) {
  const run = store.runs.get(runId);
  if (!run) throw new Error(`Run ${runId} not found (server state is in-memory; it may have restarted)`);
  const pending = run.pendingApproval;
  if (!pending || pending.approvalId !== approvalId || pending.status !== "pending")
    throw new Error("No matching pending approval for this run");
  if (!ROLES[approverRole]) throw new Error(`Unknown approver role: ${approverRole}`);
  const approver = ROLES[approverRole];

  if (decision === "approve") {
    if (!approver.permissions.includes("refund:approve") || pending.amount > approver.canApproveUpTo) {
      trace(run, "approval_denied", `${approver.label} cannot approve €${pending.amount}`, {
        detail: `Approval requires the refund:approve permission and an approval limit ≥ €${pending.amount} (this role: €${approver.canApproveUpTo}). Still paused.`,
      });
      audit(store, run.id, "approval_attempt_denied", { actor: approverRole, amount: pending.amount });
      return publicRun(run);
    }
    pending.status = "approved";
    pending.decidedBy = approverRole;
    pending.decidedAt = new Date().toISOString();
    run.plan.steps[run.nextStepIndex].__approved = true;
    trace(run, "approval_granted", `✅ Approved by ${approver.label}: refund €${pending.amount}`, {
      detail: "Resuming execution. The refund tool now runs exactly once with the approved arguments.",
    });
    audit(store, run.id, "approval_granted", { actor: approverRole, approvalId, amount: pending.amount });
    run.pendingApproval = null;
    run.status = "running";
    await runSteps(store, run, run.nextStepIndex);
    return publicRun(run);
  }

  if (decision === "reject") {
    pending.status = "rejected";
    pending.decidedBy = approverRole;
    pending.decidedAt = new Date().toISOString();
    run.context.refundRejected = true;
    trace(run, "approval_rejected", `✋ Rejected by ${approver.label}: refund €${pending.amount} will not be issued`, {
      detail: "Skipping the money action and its confirmation email; remaining safe steps still run.",
    });
    audit(store, run.id, "approval_rejected", { actor: approverRole, approvalId, amount: pending.amount });
    run.pendingApproval = null;
    run.status = "running";
    await runSteps(store, run, run.nextStepIndex + 1);
    return publicRun(run);
  }

  throw new Error(`Unknown decision: ${decision}`);
}

export function publicRun(run) {
  const { context, plan, ...rest } = run;
  return {
    ...rest,
    plan: { summary: plan.summary, steps: plan.steps.map(({ __approved, simulateTransientFailure, ...s }) => s) },
    context: {
      order: context.order, eligibility: context.eligibility, refund: context.refund,
      ticket: context.ticket, emails: context.emails, crm: context.crm,
      refundBlocked: context.refundBlocked, refundRejected: context.refundRejected,
      errors: context.errors,
    },
  };
}
