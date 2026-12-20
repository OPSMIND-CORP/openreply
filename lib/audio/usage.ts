import { Prisma } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/db/client";

const OPEN_RUN_STATUSES = ["ACTIVE", "WAITING", "PAUSED"] as const;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The audio ids a stored graph (any shape, JSON from the database) sends. */
export function audioIdsInGraph(graph: unknown): string[] {
  const nodes = (graph as { nodes?: Record<string, { type?: unknown; data?: { audioId?: unknown } }> } | null)?.nodes;
  if (!nodes || typeof nodes !== "object") return [];
  const ids: string[] = [];
  for (const node of Object.values(nodes)) {
    if (node?.type === "audio" && typeof node.data?.audioId === "string") ids.push(node.data.audioId);
  }
  return ids;
}

/**
 * For each audio of the workspace, the names of the campaigns that still send it:
 * their active version, their unpublished draft, or the version of a run that is
 * still open (a conversation can reach the audio even after a newer publish).
 */
export async function campaignsUsingAudios(workspaceId: string): Promise<Map<string, string[]>> {
  const used = new Map<string, Set<string>>();
  const mark = (graph: unknown, name: string) => {
    for (const id of audioIdsInGraph(graph)) {
      if (!used.has(id)) used.set(id, new Set());
      used.get(id)!.add(name);
    }
  };

  const automations = await prisma.automation.findMany({
    where: { workspaceId, OR: [{ activeFlowVersionId: { not: null } }, { flowDraft: { not: Prisma.DbNull } }] },
    select: { id: true, name: true, flowDraft: true, activeFlowVersion: { select: { graph: true } } },
  });
  for (const a of automations) {
    mark(a.flowDraft, a.name);
    mark(a.activeFlowVersion?.graph, a.name);
  }

  // Only runs that can still send: open and inside the 24 h window.
  const cutoff = new Date(Date.now() - DAY_MS);
  const runs = await prisma.flowRun.findMany({
    where: {
      workspaceId,
      status: { in: [...OPEN_RUN_STATUSES] },
      OR: [{ lastInboundAt: { gte: cutoff } }, { lastInboundAt: null, createdAt: { gte: cutoff } }],
    },
    distinct: ["flowVersionId"],
    select: { automation: { select: { id: true, name: true } }, flowVersion: { select: { graph: true } } },
  });
  for (const r of runs) mark(r.flowVersion.graph, r.automation.name);

  return new Map([...used].map(([id, names]) => [id, [...names].sort()]));
}

/** Audio blocks that point to an audio this workspace does not have (deleted, or from another workspace). */
export async function missingAudioBlocks(
  graph: { nodes: Record<string, { type: string; data?: unknown }> },
  workspaceId: string
): Promise<{ nodeId: string; message: string }[]> {
  const wanted = Object.entries(graph.nodes).flatMap(([nodeId, node]) =>
    node.type === "audio" ? [{ nodeId, audioId: (node.data as { audioId: string }).audioId }] : []
  );
  if (wanted.length === 0) return [];
  const found = await prisma.audioAsset.findMany({
    where: { workspaceId, id: { in: wanted.map((w) => w.audioId) } },
    select: { id: true },
  });
  const have = new Set(found.map((a) => a.id));
  return wanted
    .filter((w) => !have.has(w.audioId))
    .map((w) => ({
      nodeId: w.nodeId,
      message: "This audio is no longer in your library. Choose another one before publishing",
    }));
}
