import { Prisma } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/db/client";
import { generateTrackedLinkSlug } from "@/lib/tracking/server";
import { automationToGraph, type ConvertibleAutomation } from "./convert";
import { withPositions } from "./canvas";
import type { FlowGraph, FlowNode } from "./graph";

export class PublishError extends Error {
  constructor(
    message: string,
    public status = 400
  ) {
    super(message);
  }
}

type Link = { label: string; url: string; trackedLinkId?: string };

function linksOf(node: FlowNode): Link[] {
  if (node.type === "message") return node.data.links;
  if (node.type === "resource" || node.type === "booking") return [node.data];
  return [];
}

/** The text the campaign's `dmMessage` column mirrors: the first block after the trigger. */
function firstText(g: FlowGraph): string | null {
  const trigger = g.nodes[g.start];
  if (trigger?.type !== "trigger") return null;
  const first = g.nodes[trigger.out.next];
  if (!first) return null;
  switch (first.type) {
    case "message":
    case "opening":
    case "links":
    case "text":
      return first.data.text.trim() || null;
    case "followGate":
      return first.data.prompt?.trim() || null;
    default:
      return null;
  }
}

function nextVersion(tx: Prisma.TransactionClient, automationId: string) {
  return tx.flowVersion
    .aggregate({ where: { automationId }, _max: { version: true } })
    .then((a) => (a._max.version ?? 0) + 1);
}

/**
 * Publishes a graph that already passed validation: tracks its links, saves a
 * new FlowVersion, makes it the campaign's active one and mirrors the trigger
 * into the campaign columns (the office and the reports read those).
 */
export async function publishGraph(
  automation: { id: string; workspaceId: string; postId: string | null; postUrl: string | null },
  input: FlowGraph,
  postUrl?: string | null,
  // keepDraft: leave this draft in place instead of clearing it; activate: turn the
  // campaign on in the same transaction (the office needs both to be atomic).
  options: { keepDraft?: Prisma.InputJsonValue; activate?: boolean } = {}
): Promise<{ versionId: string; version: number; graph: FlowGraph }> {
  const trigger = input.nodes[input.start];
  if (trigger?.type !== "trigger") throw new PublishError("The flow must start with the trigger");
  const t = trigger.data;
  if (!t.matchAnyPost && !t.pendingNextReel && !t.postId) {
    throw new PublishError("Choose which post(s) trigger the campaign");
  }
  if (!t.matchAnyWord && t.keywords.length === 0) {
    throw new PublishError("Add at least one keyword, or match any word");
  }

  try {
    return await prisma.$transaction(async (tx) => {
      const graph: FlowGraph = { ...input, nodes: { ...input.nodes } };

      // One TrackedLink per link button, so clicks are counted.
      for (const [id, node] of Object.entries(graph.nodes)) {
        const links = linksOf(node);
        if (links.length === 0) continue;
        const resolved: Link[] = [];
        for (const link of links) {
          let existing = link.trackedLinkId
            ? await tx.trackedLink.findFirst({
                where: { id: link.trackedLinkId, automationId: automation.id },
                select: { id: true, destinationUrl: true, label: true },
              })
            : null;
          // A link that already has clicks keeps its URL: changing it would
          // rewrite history. A new URL gets a new tracked link instead.
          if (existing && existing.destinationUrl !== link.url) {
            const clicks = await tx.linkClick.count({ where: { trackedLinkId: existing.id } });
            if (clicks > 0) existing = null;
          }
          if (existing) {
            if (existing.destinationUrl !== link.url || existing.label !== link.label) {
              await tx.trackedLink.update({
                where: { id: existing.id },
                data: { destinationUrl: link.url, label: link.label },
              });
            }
            resolved.push({ ...link, trackedLinkId: existing.id });
          } else {
            const created = await tx.trackedLink.create({
              data: {
                workspaceId: automation.workspaceId,
                automationId: automation.id,
                slug: generateTrackedLinkSlug(),
                label: link.label,
                destinationUrl: link.url,
              },
              select: { id: true },
            });
            resolved.push({ ...link, trackedLinkId: created.id });
          }
        }
        if (node.type === "message") {
          graph.nodes[id] = { ...node, data: { ...node.data, links: resolved } };
        } else if (node.type === "resource" || node.type === "booking") {
          graph.nodes[id] = { ...node, data: { ...node.data, trackedLinkId: resolved[0].trackedLinkId } } as FlowNode;
        }
      }

      const version = await nextVersion(tx, automation.id);
      const created = await tx.flowVersion.create({
        data: {
          automationId: automation.id,
          version,
          graph: graph as unknown as Prisma.InputJsonValue,
          sourceUpdatedAt: null,
        },
        select: { id: true },
      });

      const specificPost = !t.matchAnyPost && !t.pendingNextReel;
      const replies = t.publicReply.enabled
        ? t.publicReply.messages.map((m) => m.trim()).filter(Boolean)
        : [];
      const samePost = specificPost && t.postId === automation.postId;
      await tx.automation.update({
        where: { id: automation.id },
        data: {
          activeFlowVersionId: created.id,
          // Published: the draft is no longer needed.
          flowDraft: options.keepDraft ?? Prisma.DbNull,
          ...(options.activate ? { isActive: true } : {}),
          keywords: t.matchAnyWord ? [] : t.keywords,
          matchAnyWord: t.matchAnyWord,
          wholeWordMatch: t.wholeWordMatch,
          matchAnyPost: t.matchAnyPost,
          pendingNextReel: t.pendingNextReel,
          postId: specificPost ? t.postId : null,
          postUrl: specificPost ? (postUrl ?? (samePost ? automation.postUrl : null)) : null,
          dmTriggerEnabled: t.dmTriggerEnabled,
          publicReplyEnabled: t.publicReply.enabled,
          publicReplyMessages: replies,
          publicReplyMessage: replies[0] ?? null,
          ...(firstText(graph) ? { dmMessage: firstText(graph)! } : {}),
        },
      });
      return { versionId: created.id, version, graph };
    });
  } catch (err) {
    if ((err as { code?: string }).code === "P2002") {
      throw new PublishError("Someone else published at the same time. Try again.", 409);
    }
    throw err;
  }
}

/**
 * Turns a form-built campaign into a graph campaign: its current columns become
 * the first own version, laid out on the canvas. Behavior is the same as before.
 */
export async function unlockCampaign(
  automation: Partial<ConvertibleAutomation> & { id: string }
): Promise<{ versionId: string; graph: FlowGraph }> {
  const base = automationToGraph(automation);
  return prisma.$transaction(async (tx) => {
    // The "links" block keeps sending exactly the campaign's original links.
    const original = await tx.trackedLink.findMany({
      where: { automationId: automation.id },
      orderBy: { createdAt: "asc" },
      select: { id: true },
    });
    const graph = withPositions({
      ...base,
      nodes: Object.fromEntries(
        Object.entries(base.nodes).map(([id, n]) => [
          id,
          n.type === "links"
            ? { ...n, data: { ...n.data, trackedLinkIds: original.map((l) => l.id) } }
            : n,
        ])
      ),
    });
    const version = await nextVersion(tx, automation.id);
    const created = await tx.flowVersion.create({
      data: {
        automationId: automation.id,
        version,
        graph: graph as unknown as Prisma.InputJsonValue,
        sourceUpdatedAt: null,
      },
      select: { id: true },
    });
    await tx.automation.update({
      where: { id: automation.id },
      data: { activeFlowVersionId: created.id },
    });
    return { versionId: created.id, graph };
  });
}
