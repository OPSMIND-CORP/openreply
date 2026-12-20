import { randomBytes } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { encryptToken } from "@/lib/meta/oauth";
import { aiMonthKey } from "@/lib/flows/ai-usage";
import { canManageWorkspace, getCurrentWorkspaceContext } from "@/lib/workspace-access";

export const dynamic = "force-dynamic";

const MAX_CAP_USD = 10_000;
const MAX_CALLS = 1_000_000;

const bodySchema = z.object({
  capUsd: z.number().finite().min(0).max(MAX_CAP_USD).optional(),
  maxCalls: z.number().int().min(0).max(MAX_CALLS).optional(),
  rotateSecret: z.boolean().optional(),
});

/** Everything the settings page shows. The stored secret is never part of it. */
async function snapshot(workspaceId: string) {
  const ws = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    select: { aiSecret: true, aiMonthlyCapUsd: true, aiMonthlyMaxCalls: true },
  });
  const month = aiMonthKey();
  const usage = await prisma.aiUsage.findUnique({
    where: { workspaceId_month: { workspaceId, month } },
    select: { calls: true, costUsd: true },
  });
  return {
    capUsd: Number(ws?.aiMonthlyCapUsd ?? 0),
    maxCalls: ws?.aiMonthlyMaxCalls ?? 0,
    hasSecret: Boolean(ws?.aiSecret),
    month,
    spentUsd: Number(usage?.costUsd ?? 0),
    calls: usage?.calls ?? 0,
  };
}

export async function GET() {
  const context = await getCurrentWorkspaceContext();
  if (!context) {
    return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
  }
  return NextResponse.json({
    success: true,
    data: { ...(await snapshot(context.workspaceId)), canManage: canManageWorkspace(context.role) },
  });
}

export async function PUT(request: NextRequest) {
  const context = await getCurrentWorkspaceContext();
  if (!context) {
    return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
  }
  if (!canManageWorkspace(context.role)) {
    return NextResponse.json(
      { success: false, error: "Only owners and admins can change this" },
      { status: 403 }
    );
  }

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      {
        success: false,
        error: `Enter a monthly cap between 0 and ${MAX_CAP_USD} and a call limit between 0 and ${MAX_CALLS}`,
      },
      { status: 400 }
    );
  }

  // A new secret is shown once, in this response; only the encrypted copy is kept.
  const newSecret = parsed.data.rotateSecret ? randomBytes(32).toString("hex") : null;
  await prisma.workspace.update({
    where: { id: context.workspaceId },
    data: {
      ...(parsed.data.capUsd !== undefined
        ? { aiMonthlyCapUsd: Math.round(parsed.data.capUsd * 100) / 100 }
        : {}),
      ...(parsed.data.maxCalls !== undefined ? { aiMonthlyMaxCalls: parsed.data.maxCalls } : {}),
      ...(newSecret ? { aiSecret: encryptToken(newSecret) } : {}),
    },
  });

  return NextResponse.json({
    success: true,
    data: { ...(await snapshot(context.workspaceId)), canManage: true, ...(newSecret ? { newSecret } : {}) },
  });
}
