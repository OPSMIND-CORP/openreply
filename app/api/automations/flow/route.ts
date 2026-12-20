import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { Prisma } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/db/client";
import { parseDraftGraph, parseFlowGraph, type FlowGraph } from "@/lib/flows/graph";
import { validateForPublish } from "@/lib/flows/validate";
import { missingAudioBlocks } from "@/lib/audio/usage";
import { PublishError, publishGraph, unlockCampaign } from "@/lib/flows/publish";
import { canManageWorkspace, getCurrentWorkspaceContext } from "@/lib/workspace-access";

export const dynamic = "force-dynamic";

async function context(write: boolean) {
  const ctx = await getCurrentWorkspaceContext();
  if (!ctx) {
    return {
      error: NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 }),
    };
  }
  if (write && !canManageWorkspace(ctx.role)) {
    return {
      error: NextResponse.json(
        { success: false, error: "Only owners and admins can edit campaigns" },
        { status: 403 }
      ),
    };
  }
  return { ctx };
}

async function findAutomation(request: NextRequest, workspaceId: string) {
  const id = request.nextUrl.searchParams.get("id");
  if (!id) return null;
  // Always scoped to the caller's workspace.
  return prisma.automation.findFirst({ where: { id, workspaceId } });
}

/** Work in progress may have unconnected outputs; null if the shape is wrong. */
function tryParse(json: unknown): FlowGraph | null {
  try {
    return parseDraftGraph(json);
  } catch {
    return null;
  }
}

const notFound = () =>
  NextResponse.json({ success: false, error: "Campaign not found" }, { status: 404 });

/** The published graph and the unpublished draft of a campaign. */
export async function GET(request: NextRequest) {
  const { ctx, error } = await context(false);
  if (!ctx) return error;
  const automation = await findAutomation(request, ctx.workspaceId);
  if (!automation) return notFound();

  const version = automation.activeFlowVersionId
    ? await prisma.flowVersion.findFirst({
        where: { id: automation.activeFlowVersionId, automationId: automation.id },
        select: { version: true, graph: true },
      })
    : null;
  return NextResponse.json({
    success: true,
    data: {
      unlocked: Boolean(version),
      version: version?.version ?? null,
      published: version ? tryParse(version.graph) : null,
      draft: tryParse(automation.flowDraft),
    },
  });
}

const postSchema = z.object({
  action: z.enum(["unlock", "draft"]),
  graph: z.unknown().optional(),
});

/** `unlock` converts the campaign to a graph campaign; `draft` saves unpublished edits. */
export async function POST(request: NextRequest) {
  const { ctx, error } = await context(true);
  if (!ctx) return error;
  const automation = await findAutomation(request, ctx.workspaceId);
  if (!automation) return notFound();
  const body = postSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) {
    return NextResponse.json({ success: false, error: "Invalid input" }, { status: 400 });
  }

  if (body.data.action === "unlock") {
    if (automation.activeFlowVersionId) {
      return NextResponse.json({ success: false, error: "Already unlocked" }, { status: 409 });
    }
    const { versionId, graph } = await unlockCampaign(automation);
    return NextResponse.json({ success: true, data: { versionId, graph } });
  }

  if (!automation.activeFlowVersionId) {
    return NextResponse.json(
      { success: false, error: "Unlock the campaign before saving a draft" },
      { status: 409 }
    );
  }
  const graph = tryParse(body.data.graph);
  if (!graph) {
    return NextResponse.json({ success: false, error: "The flow is not valid" }, { status: 400 });
  }
  await prisma.automation.update({
    where: { id: automation.id },
    data: { flowDraft: graph as unknown as Prisma.InputJsonValue },
  });
  return NextResponse.json({ success: true });
}

const putSchema = z.object({
  graph: z.unknown(),
  postUrl: z.string().url().nullable().optional(),
});

/** Publishes the graph: refuses it unless it passes the same checks the editor shows. */
export async function PUT(request: NextRequest) {
  const { ctx, error } = await context(true);
  if (!ctx) return error;
  const automation = await findAutomation(request, ctx.workspaceId);
  if (!automation) return notFound();
  const body = putSchema.safeParse(await request.json().catch(() => null));
  const loose = body.success ? tryParse(body.data.graph) : null;
  if (!body.success || !loose) {
    return NextResponse.json({ success: false, error: "The flow is not valid" }, { status: 400 });
  }

  const check = validateForPublish(loose);
  if (!check.ok) {
    return NextResponse.json(
      { success: false, error: "The flow has errors", errors: check.errors },
      { status: 422 }
    );
  }

  // AI blocks sign every call with the workspace secret; without it each one would
  // take its Error exit, so ask for it now instead of failing in conversations.
  const firstAi = Object.entries(loose.nodes).find(([, n]) => n.type === "ai");
  if (firstAi) {
    const ws = await prisma.workspace.findUnique({
      where: { id: ctx.workspaceId },
      select: { aiSecret: true },
    });
    if (!ws?.aiSecret) {
      return NextResponse.json(
        {
          success: false,
          error: "Generate the AI signing secret in Settings before publishing a flow with an AI block",
          errors: [
            {
              nodeId: firstAi[0],
              message: "Generate the AI signing secret in Settings (AI blocks) and paste it in n8n before publishing",
            },
          ],
        },
        { status: 422 }
      );
    }
  }

  // An audio block must point to an audio of this workspace; otherwise every
  // conversation would skip it silently.
  const missingAudio = await missingAudioBlocks(loose, ctx.workspaceId);
  if (missingAudio.length > 0) {
    return NextResponse.json(
      { success: false, error: missingAudio[0].message, errors: missingAudio },
      { status: 422 }
    );
  }

  let graph: FlowGraph;
  try {
    graph = parseFlowGraph(loose);
  } catch {
    return NextResponse.json({ success: false, error: "The flow is not valid" }, { status: 400 });
  }

  try {
    const published = await publishGraph(automation, graph, body.data.postUrl);
    return NextResponse.json({
      success: true,
      data: { versionId: published.versionId, version: published.version, graph: published.graph },
    });
  } catch (err) {
    if (err instanceof PublishError) {
      return NextResponse.json({ success: false, error: err.message }, { status: err.status });
    }
    throw err;
  }
}
