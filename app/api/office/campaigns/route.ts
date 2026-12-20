import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { parseFlowGraph } from "@/lib/flows/graph";
import { buildOfficeGraph, keywordVariants, officePostId, OfficeTemplateError } from "@/lib/flows/office";
import { PublishError, publishGraph } from "@/lib/flows/publish";
import { checkGraph, editUrl, fail, guard, keywordTaken } from "@/lib/office/api";

export const dynamic = "force-dynamic";

const text = (max: number) => z.string().trim().min(1).max(max);

const bodySchema = z.object({
  key: text(200),
  siblings: z.array(text(200)).max(10),
  name: text(100),
  account: text(100),
  keyword: text(50),
  publicReply: text(640),
  hello: text(640),
  utmContent: z.string().trim().min(1).max(60).regex(/^[A-Za-z0-9_-]+$/),
  resource: z
    .object({
      text: text(640),
      label: text(20),
      url: z.string().trim().url().max(500).startsWith("https://"),
    })
    .nullable(),
});

const summary = (a: { id: string; isActive: boolean }, created: boolean) =>
  NextResponse.json({
    success: true,
    data: { id: a.id, url: editUrl(a.id), created, isActive: a.isActive },
  });

/** Prepares (inactive) the campaign of one video: a copy of the OFICINA flow. Repeating it never duplicates. */
export async function POST(request: NextRequest) {
  const g = guard(request);
  if ("error" in g) return g.error;

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return fail(422, "invalid", "Los datos de la campaña no son válidos.");
  const input = parsed.data;

  const template = await prisma.automation.findUnique({
    where: { id: g.templateId },
    include: { instagramAccount: { select: { id: true, username: true } } },
  });
  if (!template) return fail(503, "not_configured", "No existe la campaña plantilla.");

  const account = input.account.replace(/^@/, "").toLowerCase();
  if (template.instagramAccount.username.toLowerCase() !== account) {
    return fail(409, "other_account", "La cuenta no es la de la plantilla.");
  }

  const existing = await prisma.automation.findUnique({ where: { officeKey: input.key } });
  // Already prepared and complete: nothing changes.
  if (existing?.activeFlowVersionId) return summary(existing, false);

  const templateVersion = template.activeFlowVersionId
    ? await prisma.flowVersion.findFirst({
        where: { id: template.activeFlowVersionId, automationId: template.id },
        select: { graph: true },
      })
    : null;
  if (!templateVersion) return fail(422, "invalid", "La plantilla no tiene un flujo publicado.");

  let graph;
  try {
    graph = buildOfficeGraph(parseFlowGraph(templateVersion.graph), {
      key: input.key,
      keyword: input.keyword,
      publicReply: input.publicReply,
      hello: input.hello,
      utmContent: input.utmContent,
      resource: input.resource,
    });
  } catch (err) {
    if (err instanceof OfficeTemplateError) return fail(422, "invalid", `Plantilla no válida: ${err.message}`);
    return fail(422, "invalid", "La plantilla no es válida.");
  }

  const checked = await checkGraph(graph, template.workspaceId);
  if ("message" in checked) return fail(422, "invalid", checked.message);

  if (await keywordTaken(template.instagramAccountId, keywordVariants(input.keyword), [input.key, ...input.siblings])) {
    return fail(409, "keyword_taken", "Otra campaña activa de la cuenta ya usa esa palabra.");
  }

  // Row first (inactive), then the flow. If the flow fails, a retry finds the row and repairs it.
  let row = existing;
  let created = false;
  if (!row) {
    try {
      row = await prisma.automation.create({
        data: {
          workspaceId: template.workspaceId,
          instagramAccountId: template.instagramAccountId,
          officeKey: input.key,
          name: input.name,
          isActive: false,
          postId: officePostId(input.key),
          keywords: keywordVariants(input.keyword),
          dmMessage: input.hello,
          wholeWordMatch: template.wholeWordMatch,
        },
      });
      created = true;
    } catch (err) {
      if ((err as { code?: string }).code !== "P2002") throw err;
      // Someone created it at the same time: use that one.
      row = await prisma.automation.findUnique({ where: { officeKey: input.key } });
      if (!row) throw err;
      if (row.activeFlowVersionId) return summary(row, false);
    }
  }

  try {
    await publishGraph(row, checked.graph);
  } catch (err) {
    if (err instanceof PublishError) {
      // A parallel request is publishing the same campaign: if it already finished, that is the answer.
      const now = await prisma.automation.findUnique({ where: { officeKey: input.key } });
      if (now?.activeFlowVersionId) return summary(now, false);
      return fail(409, "busy", "La campaña se está preparando. Inténtalo de nuevo.");
    }
    throw err;
  }
  const done = await prisma.automation.findUniqueOrThrow({ where: { id: row.id } });
  return summary(done, created);
}
