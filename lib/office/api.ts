import { createHash, timingSafeEqual } from "crypto";
import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/client";
import { getBaseUrl } from "@/lib/env";
import { foldDiacritics } from "@/lib/utils/keyword-matcher";
import { parseFlowGraph, type FlowGraph } from "@/lib/flows/graph";
import { validateForPublish } from "@/lib/flows/validate";
import { missingAudioBlocks } from "@/lib/audio/usage";

export function fail(status: number, code: string, error: string) {
  return NextResponse.json({ success: false, code, error }, { status });
}

/** Secret check, constant time. Unset secret or template: the routes are closed (503), never open. */
export function guard(request: Request): { error: NextResponse } | { templateId: string } {
  const secret = process.env.OFFICE_API_SECRET;
  const templateId = process.env.OFFICE_TEMPLATE_AUTOMATION_ID;
  if (!secret || !templateId) {
    return { error: fail(503, "not_configured", "La entrada de la oficina no está configurada.") };
  }
  const header = request.headers.get("authorization") ?? "";
  const given = header.startsWith("Bearer ") ? header.slice(7) : "";
  // Hash both sides so lengths match and nothing leaks about the secret.
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(secret).digest();
  if (!timingSafeEqual(a, b)) return { error: fail(401, "unauthorized", "Clave incorrecta.") };
  return { templateId };
}

export const editUrl = (id: string) => `${getBaseUrl()}/campaigns/${id}/edit`;

/** Comparable form of a keyword, as the comment matcher sees it. */
export const foldKeyword = (k: string) => foldDiacritics(k.trim()).toLowerCase();

/**
 * Another active campaign of the account (outside this group) already uses the word.
 * `groupKeys` are the office keys of the campaign itself and its sibling versions.
 */
export async function keywordTaken(
  instagramAccountId: string,
  keywords: string[],
  groupKeys: string[]
): Promise<boolean> {
  const wanted = new Set(keywords.map(foldKeyword));
  const others = await prisma.automation.findMany({
    where: {
      instagramAccountId,
      isActive: true,
      OR: [{ officeKey: null }, { officeKey: { notIn: groupKeys } }],
    },
    select: { keywords: true },
  });
  return others.some((o) => o.keywords.some((k) => wanted.has(foldKeyword(k))));
}

/** Same checks the editor runs before publishing; returns a Spanish error message or the parsed graph. */
export async function checkGraph(
  loose: unknown,
  workspaceId: string
): Promise<{ graph: FlowGraph } | { message: string }> {
  let graph: FlowGraph;
  try {
    graph = parseFlowGraph(loose);
  } catch {
    return { message: "El flujo no es válido." };
  }
  const check = validateForPublish(graph);
  if (!check.ok) return { message: `El flujo tiene errores: ${check.errors[0].message}` };
  if (Object.values(graph.nodes).some((n) => n.type === "ai")) {
    const ws = await prisma.workspace.findUnique({ where: { id: workspaceId }, select: { aiSecret: true } });
    if (!ws?.aiSecret) return { message: "Falta la clave de firma de la IA en los ajustes del espacio." };
  }
  const missing = await missingAudioBlocks(graph, workspaceId);
  if (missing.length > 0) return { message: "Falta un audio de la biblioteca." };
  return { graph };
}
