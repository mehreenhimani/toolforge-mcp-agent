// Agent planner. Two modes, always labelled in the UI and audit log:
//  1. Mock planner (default): deterministic rule-based planning. No LLM is
//     called, no API key needed, fully reproducible for demos and tests.
//  2. Anthropic planner (optional): if ANTHROPIC_API_KEY is set in the server
//     environment, Muse proposes a plan as JSON. The plan is then validated
//     against the tool registry allowlist + schemas exactly like a mock plan —
//     the model can propose, it can never execute directly. Any failure falls
//     back to the mock planner and says so.

import { TOOL_MAP } from "./tools.js";

const REASON_HINTS = [
  [/damag|crack|broken on arrival/i, "damaged"],
  [/late|delay|shipping fee|express/i, "late_delivery"],
  [/wrong item|incorrect/i, "wrong_item"],
  [/defect|flicker|dead pixel|faulty|not working/i, "defective"],
  [/changed my mind|no longer want/i, "changed_mind"],
];

function extractOrderId(prompt) {
  const m = String(prompt).match(/ORD-\d{4}/i);
  return m ? m[0].toUpperCase() : null;
}

function extractAmount(prompt) {
  const m = String(prompt).match(/€\s?(\d+(?:[.,]\d{1,2})?)|(\d+(?:[.,]\d{1,2})?)\s?(?:eur|euros?)/i);
  if (!m) return null;
  return Number((m[1] ?? m[2]).replace(",", "."));
}

// The mock planner needs customerId / order amount before it can write later
// steps, so plans use "$order.customerId" style placeholders that the executor
// resolves from earlier tool results. An LLM plan may do the same.
export function mockPlan(prompt) {
  const text = String(prompt);
  const orderId = extractOrderId(text);
  const wantsRefund = /refund|money back|reimburse/i.test(text);
  const wantsTicket = /ticket|escalat|human|frustrat|angry|complaint/i.test(text);
  const wantsEmail = /email|notify|tell the customer|tracking/i.test(text);
  const flaky = /hiccup|flaky|retry demo|provider.*fail/i.test(text);
  const reason = REASON_HINTS.find(([re]) => re.test(text))?.[1] ?? "other";
  const amount = extractAmount(text);
  const steps = [];

  if (!orderId) {
    return {
      steps: [],
      summary: "No order id (ORD-####) found in the request, so no tool can run safely. Ask the customer for their order id.",
      needsClarification: true,
    };
  }

  steps.push({ tool: "order.lookup", args: { orderId }, why: "Ground the request in the real order record first." });

  if (wantsRefund) {
    steps.push({
      tool: "refund.check_eligibility",
      args: { orderId, reason, ...(amount ? { requestedAmount: amount } : {}) },
      why: "Check policy window and maximum refundable amount before proposing money movement.",
    });
    steps.push({
      tool: "refund.issue",
      args: { orderId, amount: amount ?? "$order.amount", reason },
      why: "Money action — executor will pause here for human approval and enforce the role limit.",
      dependsOnEligibility: true,
    });
    steps.push({
      tool: "email.send",
      args: { customerId: "$order.customerId", template: "refund_confirmation", orderId },
      why: "Confirm the refund to the customer after approval.",
      onlyIfRefundIssued: true,
    });
    steps.push({
      tool: "crm.update",
      args: {
        customerId: "$order.customerId",
        note: `Refund flow for ${orderId} (${reason}) handled by ToolForge agent with human approval gate.`,
        tags: ["refund", reason], sentiment: "neutral",
      },
      why: "Leave an auditable note on the customer record.",
    });
  } else if (wantsTicket) {
    steps.push({
      tool: "ticket.create",
      args: { customerId: "$order.customerId", subject: `Escalation for ${orderId}: customer needs a human agent`, priority: "high", orderId },
      why: "Customer is frustrated / asked for a human — escalate instead of auto-resolving.",
    });
    steps.push({
      tool: "email.send",
      args: { customerId: "$order.customerId", template: "apology_and_next_steps", orderId },
      why: "Acknowledge, apologise, and set expectations.",
    });
    steps.push({
      tool: "crm.update",
      args: {
        customerId: "$order.customerId",
        note: `Escalated ${orderId} to a human agent; customer frustrated after repeat contact.`,
        tags: ["escalation", "repeat-contact"], sentiment: "negative",
      },
      why: "Flag sentiment and repeat contact for the human agent.",
    });
  } else {
    // Lookup / tracking question. Optionally email the tracking update.
    if (wantsEmail || flaky) {
      steps.push({
        tool: "email.send",
        args: { customerId: "$order.customerId", template: "tracking_update", orderId },
        why: flaky ? "Send tracking email (retry demo: first provider attempt will fail transiently)." : "Send the tracking update to the customer.",
        ...(flaky ? { simulateTransientFailure: true } : {}),
      });
    }
    steps.push({
      tool: "crm.update",
      args: {
        customerId: "$order.customerId",
        note: `Order status enquiry for ${orderId} answered by ToolForge agent.`,
        tags: ["status-enquiry"], sentiment: "neutral",
      },
      why: "Record the contact on the customer record.",
    });
  }

  return { steps, summary: `Planned ${steps.length} tool call(s) for ${orderId}.`, needsClarification: false };
}

export function validatePlan(plan) {
  const errors = [];
  if (!plan || !Array.isArray(plan.steps)) return ["plan.steps must be an array"];
  if (plan.steps.length > 8) errors.push("plan exceeds 8 steps");
  for (const [i, step] of plan.steps.entries()) {
    if (!TOOL_MAP[step.tool]) errors.push(`step ${i + 1}: unknown tool "${step.tool}" (not in registry allowlist)`);
    if (typeof step.args !== "object" || step.args === null) errors.push(`step ${i + 1}: args must be an object`);
  }
  return errors;
}

async function anthropicPlan(prompt) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  const model = process.env.ANTHROPIC_MODEL || "claude-sonnet-4-5";
  const toolList = Object.values(TOOL_MAP)
    .map((t) => `- ${t.name}: ${t.description} Input schema: ${JSON.stringify(t.inputSchema)}`)
    .join("\n");
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({
      model, max_tokens: 1024,
      system:
        "You are a planning component for an e-commerce operations agent. " +
        "Reply with ONLY JSON: {\"steps\":[{\"tool\":\"...\",\"args\":{...},\"why\":\"...\"}],\"summary\":\"...\"}. " +
        "Use only the listed tools. You may use \"$order.customerId\" and \"$order.amount\" placeholders resolved from order.lookup. " +
        "Never plan to bypass approval; refund.issue always requires human approval downstream.\nTools:\n" + toolList,
      messages: [{ role: "user", content: String(prompt) }],
    }),
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`Anthropic API returned ${res.status}`);
  const data = await res.json();
  const text = (data.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join("");
  const json = text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
  return JSON.parse(json);
}

export async function planRequest(prompt, { forceMock = false } = {}) {
  if (!forceMock && process.env.ANTHROPIC_API_KEY) {
    try {
      const plan = await anthropicPlan(prompt);
      const errors = validatePlan(plan);
      if (errors.length) throw new Error(`LLM plan rejected: ${errors.join("; ")}`);
      return { plan, planner: "anthropic", plannerLabel: `Anthropic planner (${process.env.ANTHROPIC_MODEL || "claude-sonnet-4-5"}) — plan validated against registry` };
    } catch (err) {
      const plan = mockPlan(prompt);
      return { plan, planner: "mock-fallback", plannerLabel: `Mock planner (Anthropic planning failed: ${err.message}; fell back, no tool ran from the failed plan)` };
    }
  }
  return { plan: mockPlan(prompt), planner: "mock", plannerLabel: "Mock planner — deterministic rules, no LLM called" };
}
