// MCP-style tool registry.
//
// HONEST SCOPE: these are LOCAL tools exposed through an MCP-shaped registry
// (name + description + JSON-Schema input + permission + risk), the same shape
// an MCP server publishes via tools/list. This app does NOT connect to real
// external MCP servers and does not speak the MCP wire protocol; swapping a
// handler for a real MCP client call is the documented next step (see README).
// Every handler below is a mock against the in-memory store — no real money,
// email, ticket or CRM system is touched.

export class ToolError extends Error {
  constructor(message, { code = "tool_error", retryable = false } = {}) {
    super(message);
    this.code = code;
    this.retryable = retryable;
  }
}

const orderId = { type: "string", pattern: "^ORD-\\d{4}$", description: "Order id, e.g. ORD-1042" };
const customerId = { type: "string", pattern: "^CUS-\\d{3}$", description: "Customer id, e.g. CUS-201" };

export const TOOLS = [
  {
    name: "order.lookup",
    title: "Order lookup",
    description: "Fetch order, customer, carrier and tracking details for one order.",
    permission: "order:read",
    risk: "read",
    retryable: true,
    requiresApproval: false,
    inputSchema: {
      type: "object", additionalProperties: false, required: ["orderId"],
      properties: { orderId },
    },
    handler(store, args) {
      const order = store.orders[args.orderId];
      if (!order) throw new ToolError(`Order ${args.orderId} not found`, { code: "not_found" });
      return { ...order };
    },
  },
  {
    name: "refund.check_eligibility",
    title: "Refund eligibility check",
    description: "Check the 30-day window, delivery status and maximum refundable amount before any money moves.",
    permission: "refund:check",
    risk: "read",
    retryable: true,
    requiresApproval: false,
    inputSchema: {
      type: "object", additionalProperties: false, required: ["orderId", "reason"],
      properties: {
        orderId,
        reason: { type: "string", enum: ["damaged", "late_delivery", "wrong_item", "changed_mind", "defective", "other"] },
        requestedAmount: { type: "number", minimum: 0.01, maximum: 10000 },
      },
    },
    handler(store, args) {
      const order = store.orders[args.orderId];
      if (!order) throw new ToolError(`Order ${args.orderId} not found`, { code: "not_found" });
      const withinWindow = order.deliveredDaysAgo !== null && order.deliveredDaysAgo <= 30;
      const maxRefundable = order.amount;
      const requested = args.requestedAmount ?? order.amount;
      const eligible = withinWindow && requested <= maxRefundable;
      return {
        orderId: args.orderId, eligible, withinWindow,
        deliveredDaysAgo: order.deliveredDaysAgo, windowDays: 30,
        maxRefundable, requestedAmount: requested, currency: order.currency,
        reason: args.reason,
        explanation: eligible
          ? `Delivered ${order.deliveredDaysAgo} day(s) ago, inside the 30-day window; €${requested} ≤ €${maxRefundable} paid.`
          : order.deliveredDaysAgo === null
            ? "Order not delivered yet — refund cannot be issued before delivery."
            : `Outside policy: delivered ${order.deliveredDaysAgo} day(s) ago or amount exceeds €${maxRefundable} paid.`,
      };
    },
  },
  {
    name: "refund.issue",
    title: "Issue refund (money action)",
    description: "Issue a refund to the original payment method. MONEY ACTION: always pauses for human approval and is capped by the requester's role limit.",
    permission: "refund:request",
    risk: "money",
    retryable: false,
    requiresApproval: true,
    inputSchema: {
      type: "object", additionalProperties: false, required: ["orderId", "amount", "reason"],
      properties: {
        orderId,
        amount: { type: "number", minimum: 0.01, maximum: 10000 },
        reason: { type: "string", enum: ["damaged", "late_delivery", "wrong_item", "changed_mind", "defective", "other"] },
      },
    },
    handler(store, args) {
      const order = store.orders[args.orderId];
      if (!order) throw new ToolError(`Order ${args.orderId} not found`, { code: "not_found" });
      if (args.amount > order.amount)
        throw new ToolError(`Refund €${args.amount} exceeds amount paid €${order.amount}`, { code: "amount_exceeds_paid" });
      const refund = {
        refundId: `REF-${++store.counters.refund}`,
        orderId: args.orderId, customerId: order.customerId,
        amount: args.amount, currency: order.currency, reason: args.reason,
        destination: order.paymentMethod, status: "issued_mock",
        issuedAt: new Date().toISOString(),
      };
      store.refunds.push(refund);
      return refund;
    },
  },
  {
    name: "ticket.create",
    title: "Create support ticket",
    description: "Open a support ticket for a human agent with priority and context.",
    permission: "ticket:create",
    risk: "write",
    retryable: true,
    requiresApproval: false,
    inputSchema: {
      type: "object", additionalProperties: false, required: ["customerId", "subject", "priority"],
      properties: {
        customerId,
        subject: { type: "string", minLength: 3, maxLength: 140 },
        priority: { type: "string", enum: ["low", "normal", "high", "urgent"] },
        orderId,
      },
    },
    handler(store, args) {
      const ticket = {
        ticketId: `TCK-${++store.counters.ticket}`,
        ...args, status: "open_mock", createdAt: new Date().toISOString(),
      };
      store.tickets.push(ticket);
      return ticket;
    },
  },
  {
    name: "email.send",
    title: "Send customer email",
    description: "Send a templated email to the customer. Mock outbox only — nothing leaves this machine.",
    permission: "email:send",
    risk: "write",
    retryable: true,
    requiresApproval: false,
    inputSchema: {
      type: "object", additionalProperties: false, required: ["customerId", "template"],
      properties: {
        customerId,
        template: { type: "string", enum: ["refund_confirmation", "tracking_update", "apology_and_next_steps", "refund_declined"] },
        orderId,
      },
    },
    handler(store, args, meta = {}) {
      // Deterministic transient-failure demo: the first attempt for a run
      // flagged `simulateTransientFailure` fails retryably, the retry succeeds.
      if (meta.simulateTransientFailure) {
        const key = `${meta.runId}:${args.customerId}:${args.template}`;
        const seen = store.flakyAttempts.get(key) ?? 0;
        store.flakyAttempts.set(key, seen + 1);
        if (seen === 0)
          throw new ToolError("Email provider timeout (simulated transient failure)", { code: "provider_timeout", retryable: true });
      }
      const order = args.orderId ? store.orders[args.orderId] : null;
      const email = {
        messageId: `MSG-${store.outbox.length + 1001}`,
        to: order?.email ?? `${args.customerId.toLowerCase()}@example.com`,
        customerId: args.customerId, template: args.template, orderId: args.orderId ?? null,
        status: "sent_mock", sentAt: new Date().toISOString(),
      };
      store.outbox.push(email);
      return email;
    },
  },
  {
    name: "crm.update",
    title: "Update CRM record",
    description: "Append a note, tags and sentiment to the customer record.",
    permission: "crm:update",
    risk: "write",
    retryable: true,
    requiresApproval: false,
    inputSchema: {
      type: "object", additionalProperties: false, required: ["customerId", "note"],
      properties: {
        customerId,
        note: { type: "string", minLength: 3, maxLength: 500 },
        tags: { type: "array", items: { type: "string" }, maxItems: 6 },
        sentiment: { type: "string", enum: ["positive", "neutral", "negative"] },
      },
    },
    handler(store, args) {
      const entry = { ...args, recordedAt: new Date().toISOString(), status: "recorded_mock" };
      store.crmNotes.push(entry);
      return entry;
    },
  },
];

export const TOOL_MAP = Object.fromEntries(TOOLS.map((t) => [t.name, t]));

// Public, serialisable registry view (what an MCP tools/list would publish).
export function publicRegistry() {
  return TOOLS.map(({ handler, ...rest }) => rest);
}

// Minimal JSON-Schema validator for the subset used above. The planner — mock
// or LLM — can never smuggle unvalidated arguments into a handler.
export function validateArgs(schema, args) {
  const errors = [];
  if (typeof args !== "object" || args === null || Array.isArray(args)) return ["arguments must be an object"];
  for (const key of schema.required ?? []) if (!(key in args)) errors.push(`missing required field: ${key}`);
  if (schema.additionalProperties === false)
    for (const key of Object.keys(args)) if (!(key in (schema.properties ?? {}))) errors.push(`unexpected field: ${key}`);
  for (const [key, spec] of Object.entries(schema.properties ?? {})) {
    if (!(key in args)) continue;
    const v = args[key];
    if (spec.type === "string" && typeof v !== "string") errors.push(`${key} must be a string`);
    if (spec.type === "number" && (typeof v !== "number" || Number.isNaN(v))) errors.push(`${key} must be a number`);
    if (spec.type === "array" && !Array.isArray(v)) errors.push(`${key} must be an array`);
    if (spec.enum && !spec.enum.includes(v)) errors.push(`${key} must be one of: ${spec.enum.join(", ")}`);
    if (spec.pattern && typeof v === "string" && !new RegExp(spec.pattern).test(v)) errors.push(`${key} must match ${spec.pattern}`);
    if (spec.minimum !== undefined && typeof v === "number" && v < spec.minimum) errors.push(`${key} must be ≥ ${spec.minimum}`);
    if (spec.maximum !== undefined && typeof v === "number" && v > spec.maximum) errors.push(`${key} must be ≤ ${spec.maximum}`);
    if (spec.minLength !== undefined && typeof v === "string" && v.length < spec.minLength) errors.push(`${key} is too short`);
    if (spec.maxLength !== undefined && typeof v === "string" && v.length > spec.maxLength) errors.push(`${key} is too long`);
  }
  return errors;
}
