import { NextResponse } from "next/server";
import { publicRegistry } from "../../../lib/tools.js";
import { ROLES } from "../../../lib/store.js";

export const dynamic = "force-dynamic";

// MCP-shaped tools/list view of the local registry.
export async function GET() {
  return NextResponse.json({
    server: "toolforge-local (MCP-style registry, local mock tools — not a real external MCP server)",
    tools: publicRegistry(),
    roles: Object.values(ROLES),
    planner: process.env.ANTHROPIC_API_KEY
      ? "anthropic (key configured on server)"
      : "mock (no ANTHROPIC_API_KEY set; deterministic, no LLM called)",
  });
}
