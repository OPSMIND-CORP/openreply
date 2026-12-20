import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { Prisma } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/db/client";
import { parseDraftGraph, type FlowGraph } from "@/lib/flows/graph";
import { PublishError, publishGraph } from "@/lib/flows/publish";
import { checkGraph, editUrl, fail, guard, keywordTaken } from "@/lib/office/api";

export const dynamic = "force-dynamic";

const bodySchema = z.object({
  key: z.string().trim().min(1).max(200),
  siblings: z.array(z.string().trim().min(1).max(200)).max(10),
  postId: z.string().trim().min(1).max(100).regex(/^[0-9A-Za-z_-]+$/),
  postUrl: z.string().trim().url().max(500).startsWith("https://"),
});

const OFFICE_PREFIX = "office:";

function withPost(graph: FlowGraph, postId: string): FlowGraph {
  const trigger = graph.nodes[graph.start];
  if (trigger?.type !== "trigger" || !trigger.data.postId?.startsWith(OFFICE_PREFIX)) return graph;
  return {
    ...graph,
    nodes: { ...graph.nodes, [graph.start]: { ...trigger, data: { ...trigger.data, postId } } },
  };
}

/**
 * Points the prepared campaign at the real reel and turns it on. Safe to repeat: the version, the
 * post and the switch change in one transaction, so it is never active without targeting the post.
 */
export async function POST(request: NextRequest) {
  const g = guard(request);
  if ("error" in g) return g.error;

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return fail(422, "invalid", "Los datos de la activación no son válidos.");
  const { key, siblings, postId, postUrl } = parsed.data;

  // Only campaigns the office created: no key, no entry.
  const row = await prisma.automation.findUnique({ where: { officeKey: key } });
  if (!row) return fail(404, "not_found", "No existe esa campaña.");

  const answer = (draftPending: boolean) =>
    NextResponse.json({
      success: true,
      data: { id: row.id, url: editUrl(row.id), isActive: true, draftPending },
    });

  const draftPending = row.flowDraft !== null;
  const prepared = row.postId?.startsWith(OFFICE_PREFIX) ?? false;

  // Already done (also when Manuel chose another post himself: that is respected).
  if (row.isActive && !prepared) return answer(draftPending);

  if (!row.activeFlowVersionId) {
    return fail(422, "invalid", "La campaña no está preparada del todo. Vuelve a prepararla.");
  }
  if (await keywordTaken(row.instagramAccountId, row.keywords, [key, ...siblings])) {
    return fail(409, "keyword_taken", "Otra campaña activa de la cuenta ya usa esa palabra.");
  }

  if (!prepared) {
    // Manuel already moved it to a post: only the switch is missing, and the published graph targets it.
    await prisma.automation.update({ where: { id: row.id }, data: { isActive: true } });
    return answer(draftPending);
  }

  const version = await prisma.flowVersion.findFirst({
    where: { id: row.activeFlowVersionId, automationId: row.id },
    select: { graph: true },
  });
  if (!version) return fail(422, "invalid", "La campaña no tiene flujo publicado.");

  const checked = await checkGraph(withPost(version.graph as FlowGraph, postId), row.workspaceId);
  if ("message" in checked) return fail(422, "invalid", checked.message);

  // Manuel's unpublished edits stay, now with the real post.
  let keepDraft: Prisma.InputJsonValue | undefined;
  if (row.flowDraft !== null) {
    try {
      keepDraft = withPost(parseDraftGraph(row.flowDraft), postId) as unknown as Prisma.InputJsonValue;
    } catch {
      keepDraft = row.flowDraft as Prisma.InputJsonValue;
    }
  }

  try {
    await publishGraph(row, checked.graph, postUrl, { keepDraft, activate: true });
  } catch (err) {
    if (err instanceof PublishError) {
      return fail(err.status === 409 ? 409 : 422, err.status === 409 ? "busy" : "invalid", err.message);
    }
    throw err;
  }
  return answer(keepDraft !== undefined);
}
