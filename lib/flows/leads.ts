import { prisma } from "@/lib/db/client";

export type UpsertLeadInput = {
  workspaceId: string;
  /** InstagramAccount row id (not the Instagram id). */
  instagramAccountId: string;
  igUserId: string;
  username?: string | null;
  /** Merged into the stored fields; the new values win. */
  fields?: Record<string, string>;
  result?: "viable" | "no_viable" | null;
  needsManuel?: boolean;
  runId?: string;
};

function asFields(v: unknown): Record<string, string> {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, string>)
    : {};
}

/** One lead per person per account; answers accumulate across runs. */
export async function upsertLead(input: UpsertLeadInput): Promise<void> {
  const where = {
    instagramAccountId_igUserId: {
      instagramAccountId: input.instagramAccountId,
      igUserId: input.igUserId,
    },
  };
  const existing = await prisma.lead.findUnique({ where });
  const fields = input.fields
    ? { ...asFields(existing?.fields), ...input.fields }
    : undefined;
  const common = {
    ...(input.username ? { username: input.username } : {}),
    ...(fields ? { fields } : {}),
    ...(input.result !== undefined ? { lastResult: input.result } : {}),
    ...(input.needsManuel !== undefined ? { needsManuel: input.needsManuel } : {}),
    ...(input.runId ? { lastRunId: input.runId } : {}),
  };
  if (existing) {
    await prisma.lead.update({ where, data: common });
    return;
  }
  try {
    await prisma.lead.create({
      data: {
        workspaceId: input.workspaceId,
        instagramAccountId: input.instagramAccountId,
        igUserId: input.igUserId,
        ...common,
      },
    });
  } catch (err) {
    // Lost a race with another run creating the same lead: merge into it.
    if ((err as { code?: string }).code !== "P2002") throw err;
    await prisma.lead.update({ where, data: common });
  }
}
