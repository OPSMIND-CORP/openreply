import { prisma } from "@/lib/db/client";
import { AI_MAX_CALL_COST_USD } from "./ai";
import { sendSpendNotice } from "./notify";

const WARN_AT = 0.8;

/** "2026-12": the calendar month in Madrid, where the owner's invoices are counted. */
export function aiMonthKey(at: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Madrid",
    year: "numeric",
    month: "2-digit",
  }).formatToParts(at);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}`;
}

type Limits = { capUsd: number; maxCalls: number };

async function loadLimits(workspaceId: string): Promise<Limits | null> {
  const ws = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    select: { aiMonthlyCapUsd: true, aiMonthlyMaxCalls: true },
  });
  if (!ws) return null;
  return { capUsd: Number(ws.aiMonthlyCapUsd), maxCalls: ws.aiMonthlyMaxCalls };
}

const rowKey = (workspaceId: string, month: string) => ({ workspaceId_month: { workspaceId, month } });

/**
 * Looks at the month's totals and sends each notice at most once: the flag is
 * flipped with a conditional update and only the worker that flipped it sends.
 */
async function warnIfNeeded(workspaceId: string, month: string, limits: Limits): Promise<void> {
  const row = await prisma.aiUsage.findUnique({ where: rowKey(workspaceId, month) });
  if (!row) return;
  const cost = Number(row.costUsd);
  const used = Math.max(limits.capUsd > 0 ? cost / limits.capUsd : 1, limits.maxCalls > 0 ? row.calls / limits.maxCalls : 1);
  const kind = used >= 1 ? "cap" : used >= WARN_AT ? "warn80" : null;
  if (!kind) return;
  const flag = kind === "cap" ? "warnedCap" : "warned80";
  if (row[flag]) return;
  const claimed = await prisma.aiUsage.updateMany({
    where: { workspaceId, month, [flag]: false },
    data: { [flag]: true },
  });
  // Past the cap the 80 % notice is moot: mark it so it never follows the cap one.
  if (kind === "cap") {
    await prisma.aiUsage.updateMany({ where: { workspaceId, month, warned80: false }, data: { warned80: true } });
  }
  if (claimed.count !== 1) return;
  const notice = {
    kind,
    month,
    costUsd: cost,
    capUsd: limits.capUsd,
    calls: row.calls,
    maxCalls: limits.maxCalls,
  } as const;
  try {
    await prisma.operationalEvent.create({
      data: {
        workspaceId,
        source: "SYSTEM",
        level: "WARNING",
        message:
          kind === "cap"
            ? `AI spending limit reached for ${month}: AI blocks take their error exit`
            : `AI spending is at 80 % of the limit for ${month}`,
        payload: notice,
      },
    });
  } catch (e) {
    console.error("[Flow] Could not log the AI spend notice", e);
  }
  // Not awaited: a slow webhook must not hold up the AI turn. If delivery fails the
  // flag is cleared so a later call tries again; a delivered notice never repeats.
  const release = () =>
    prisma.aiUsage
      .updateMany({ where: { workspaceId, month, [flag]: true }, data: { [flag]: false } })
      .catch((e) => console.error("[Flow] Could not re-arm the AI spend notice", e));
  void Promise.resolve(sendSpendNotice(workspaceId, notice)).then(
    (ok) => (ok === false ? release() : undefined),
    () => release()
  );
}

/**
 * Called right before every call to n8n. Counts the call and lets it through, or
 * refuses it when the month's dollar cap or call limit is already used up. The
 * increment is conditional in one statement, so concurrent workers cannot pass
 * the call limit. The call counts whatever happens next (timeout, bad answer).
 */
export async function reserveAiCall(
  workspaceId: string,
  at: Date = new Date()
): Promise<{ allowed: true } | { allowed: false; reason: "cap" | "calls" }> {
  const limits = await loadLimits(workspaceId);
  if (!limits) return { allowed: false, reason: "cap" };
  const month = aiMonthKey(at);
  await prisma.aiUsage.createMany({ data: [{ workspaceId, month }], skipDuplicates: true });
  const res = await prisma.aiUsage.updateMany({
    where: {
      workspaceId,
      month,
      calls: { lt: limits.maxCalls },
      costUsd: { lt: limits.capUsd },
    },
    data: { calls: { increment: 1 } },
  });
  if (res.count === 1) return { allowed: true };
  const row = await prisma.aiUsage.findUnique({ where: rowKey(workspaceId, month) });
  await warnIfNeeded(workspaceId, month, limits).catch((e) => console.error("[Flow] AI spend notice failed", e));
  return { allowed: false, reason: row && row.calls >= limits.maxCalls ? "calls" : "cap" };
}

/** Adds the call's cost (an invalid or missing figure counts as 0) and sends any notice now due. */
export async function recordAiCost(workspaceId: string, costUsd: number, at: Date = new Date()): Promise<void> {
  const limits = await loadLimits(workspaceId);
  if (!limits) return;
  const month = aiMonthKey(at);
  const cost = Number.isFinite(costUsd) && costUsd > 0 && costUsd <= AI_MAX_CALL_COST_USD ? costUsd : 0;
  if (cost > 0) {
    await prisma.aiUsage.createMany({ data: [{ workspaceId, month }], skipDuplicates: true });
    await prisma.aiUsage.updateMany({ where: { workspaceId, month }, data: { costUsd: { increment: cost } } });
  }
  await warnIfNeeded(workspaceId, month, limits).catch((e) => console.error("[Flow] AI spend notice failed", e));
}
