import { NextResponse } from "next/server";
import { getGlobalStore } from "../../../../lib/store.js";
import { decideApproval } from "../../../../lib/agent.js";

export const dynamic = "force-dynamic";

export async function POST(request) {
  try {
    const body = await request.json();
    const store = getGlobalStore();
    const run = await decideApproval({
      store,
      runId: body.runId,
      approvalId: body.approvalId,
      decision: body.decision,
      approverRole: body.approverRole ?? "ops_manager",
    });
    return NextResponse.json({ run, audit: store.audit.filter((a) => a.runId === run.id) });
  } catch (err) {
    return NextResponse.json({ error: err.message }, { status: 400 });
  }
}
