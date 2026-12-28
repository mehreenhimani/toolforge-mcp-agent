import { NextResponse } from "next/server";
import { getGlobalStore } from "../../../lib/store.js";
import { runAgent } from "../../../lib/agent.js";

export const dynamic = "force-dynamic";

export async function POST(request) {
  try {
    const body = await request.json();
    const prompt = String(body.prompt ?? "").slice(0, 2000);
    if (!prompt.trim()) return NextResponse.json({ error: "prompt is required" }, { status: 400 });
    const store = getGlobalStore();
    const run = await runAgent({ store, prompt, role: body.role ?? "ops_manager" });
    return NextResponse.json({ run, audit: store.audit.filter((a) => a.runId === run.id) });
  } catch (err) {
    return NextResponse.json({ error: err.message }, { status: 400 });
  }
}
