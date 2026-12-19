import { NextRequest, NextResponse } from "next/server";
import { getCurrentWorkspaceId } from "@/lib/auth";
import { prisma } from "@/lib/db/client";
import { FLOW_STEP_JOB_NAME, flowStepJobId, getDMQueue } from "@/lib/queue/client";
import type { FlowStepJob } from "@/lib/queue/client";

/** Hands a paused conversation back to the bot. */
export async function POST(request: NextRequest) {
  const workspaceId = await getCurrentWorkspaceId();
  if (!workspaceId) {
    return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
  }

  let body: { runId?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ success: false, error: "Invalid request body" }, { status: 400 });
  }
  if (typeof body.runId !== "string" || !body.runId) {
    return NextResponse.json({ success: false, error: "runId is required" }, { status: 400 });
  }

  const run = await prisma.flowRun.findFirst({
    where: { id: body.runId, workspaceId },
    select: { id: true, status: true, stepCount: true },
  });
  if (!run) {
    return NextResponse.json({ success: false, error: "Conversation not found" }, { status: 404 });
  }
  if (run.status !== "PAUSED") {
    return NextResponse.json(
      { success: false, error: "The conversation is not paused" },
      { status: 409 }
    );
  }

  await getDMQueue().add(
    FLOW_STEP_JOB_NAME,
    { runId: run.id, event: { kind: "resume" } } satisfies FlowStepJob,
    // A run can be paused and resumed many times at the same step count.
    { jobId: flowStepJobId(run.id, run.stepCount, "resume", String(Date.now())) }
  );
  return NextResponse.json({ success: true });
}
