import { NextRequest, NextResponse } from "next/server";
import { getCurrentWorkspaceId } from "@/lib/auth";
import { prisma } from "@/lib/db/client";
import { toCsv } from "@/lib/utils/csv";

export const dynamic = "force-dynamic";

function asFields(v: unknown): Record<string, string> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, string>) : {};
}

/**
 * Leads of the current workspace only. `?id=` returns one lead with the
 * conversation of its last run; otherwise a filtered list (or CSV).
 */
export async function GET(request: NextRequest) {
  const workspaceId = await getCurrentWorkspaceId();
  if (!workspaceId) {
    return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
  }

  const params = request.nextUrl.searchParams;
  const id = params.get("id");

  if (id) {
    const lead = await prisma.lead.findFirst({ where: { id, workspaceId } });
    if (!lead) {
      return NextResponse.json({ success: false, error: "Lead not found" }, { status: 404 });
    }
    const run = lead.lastRunId
      ? await prisma.flowRun.findFirst({
          where: { id: lead.lastRunId, workspaceId },
          select: {
            id: true,
            status: true,
            pausedReason: true,
            automation: { select: { name: true } },
            messages: {
              orderBy: { createdAt: "asc" },
              take: 300,
              select: { id: true, direction: true, kind: true, text: true, createdAt: true },
            },
          },
        })
      : null;
    return NextResponse.json({ success: true, data: { lead, run } });
  }

  const campaign = params.get("campaign");
  const result = params.get("result");
  const needsManuel = params.get("needsManuel");

  let runIds: string[] | undefined;
  if (campaign) {
    const runs = await prisma.flowRun.findMany({
      where: { workspaceId, automationId: campaign },
      select: { id: true },
      take: 5000,
    });
    runIds = runs.map((r) => r.id);
  }

  const where = {
    workspaceId,
    ...(runIds ? { lastRunId: { in: runIds } } : {}),
    ...(result === "viable" || result === "no_viable" ? { lastResult: result } : {}),
    ...(result === "none" ? { lastResult: null } : {}),
    ...(needsManuel === "true" ? { needsManuel: true } : {}),
  };

  const leads = await prisma.lead.findMany({
    where,
    orderBy: { updatedAt: "desc" },
    take: 500,
  });

  const lastRunIds = leads.map((l) => l.lastRunId).filter((x): x is string => Boolean(x));
  const runs = lastRunIds.length
    ? await prisma.flowRun.findMany({
        where: { id: { in: lastRunIds }, workspaceId },
        select: { id: true, status: true, automation: { select: { id: true, name: true } } },
      })
    : [];
  const runById = new Map(runs.map((r) => [r.id, r]));

  const rows = leads.map((l) => {
    const run = l.lastRunId ? runById.get(l.lastRunId) : undefined;
    return {
      id: l.id,
      username: l.username,
      igUserId: l.igUserId,
      fields: asFields(l.fields),
      lastResult: l.lastResult,
      needsManuel: l.needsManuel,
      updatedAt: l.updatedAt.toISOString(),
      runId: run?.id ?? null,
      runStatus: run?.status ?? null,
      campaign: run?.automation.name ?? null,
      campaignId: run?.automation.id ?? null,
    };
  });

  if (params.get("format") === "csv") {
    const fieldNames = [...new Set(rows.flatMap((r) => Object.keys(r.fields)))].sort();
    const csv = toCsv(
      ["username", "campaign", "result", "needs_you", "updated_at", ...fieldNames],
      rows.map((r) => [
        r.username ?? r.igUserId,
        r.campaign ?? "",
        r.lastResult ?? "",
        r.needsManuel ? "yes" : "no",
        r.updatedAt,
        ...fieldNames.map((f) => r.fields[f] ?? ""),
      ])
    );
    return new NextResponse(csv, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": 'attachment; filename="leads.csv"',
      },
    });
  }

  return NextResponse.json({ success: true, data: rows });
}
