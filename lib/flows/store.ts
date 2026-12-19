import { prisma } from "@/lib/db/client";
import { automationToGraph, type ConvertibleAutomation } from "./convert";
import { parseFlowGraph, type FlowGraph } from "./graph";

export type LoadedFlow = { versionId: string; graph: FlowGraph };

function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === "P2002"
  );
}

/**
 * Devuelve la versión del flujo que corresponde al estado actual de la campaña.
 * Las versiones se crean de forma perezosa: una por cada `updatedAt` distinto.
 */
export async function loadActiveFlow(
  a: Partial<ConvertibleAutomation> & {
    id: string;
    updatedAt?: Date;
    /** Campaigns saved from the canvas: the graph is the source of truth. */
    activeFlowVersionId?: string | null;
  },
): Promise<LoadedFlow> {
  if (a.activeFlowVersionId) {
    const own = await loadFlowVersion(a.activeFlowVersionId);
    if (own) return own;
  }
  if (!a.updatedAt) {
    return { versionId: "unsaved", graph: automationToGraph(a) };
  }
  const updatedAt = a.updatedAt;

  try {
    const key = {
      automationId_sourceUpdatedAt: {
        automationId: a.id,
        sourceUpdatedAt: updatedAt,
      },
    };

    const existing = await prisma.flowVersion.findUnique({ where: key });
    if (existing) {
      return { versionId: existing.id, graph: parseFlowGraph(existing.graph) };
    }

    const graph = automationToGraph(a);
    const MAX_ATTEMPTS = 3;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const agg = await prisma.flowVersion.aggregate({
        where: { automationId: a.id },
        _max: { version: true },
      });
      const version = (agg._max.version ?? 0) + 1;
      try {
        const created = await prisma.flowVersion.create({
          data: {
            automationId: a.id,
            version,
            graph,
            sourceUpdatedAt: updatedAt,
          },
        });
        return { versionId: created.id, graph };
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
        const winner = await prisma.flowVersion.findUnique({ where: key });
        if (winner) {
          return { versionId: winner.id, graph: parseFlowGraph(winner.graph) };
        }
        // Colisión en (automationId, version) con otro worker: reintenta.
        if (attempt === MAX_ATTEMPTS) throw err;
      }
    }
    throw new Error("no se pudo crear la versión");
  } catch (err) {
    console.error("[Flows] No se pudo cargar la versión del flujo", err);
    return { versionId: "unsaved", graph: automationToGraph(a) };
  }
}

export async function loadFlowVersion(
  versionId: string,
): Promise<LoadedFlow | null> {
  try {
    const row = await prisma.flowVersion.findUnique({ where: { id: versionId } });
    if (!row) return null;
    return { versionId: row.id, graph: parseFlowGraph(row.graph) };
  } catch (err) {
    console.error("[Flows] No se pudo leer la versión del flujo", err);
    return null;
  }
}

/** La ejecución más reciente de esa persona que sigue ACTIVE o WAITING. */
export async function findOpenRun(
  automationId: string,
  igUserId: string,
): Promise<{ id: string; flowVersionId: string } | null> {
  try {
    const run = await prisma.flowRun.findFirst({
      where: { automationId, igUserId, status: { in: ["ACTIVE", "WAITING"] } },
      orderBy: { createdAt: "desc" },
      select: { id: true, flowVersionId: true },
    });
    return run ?? null;
  } catch (err) {
    console.error("[Flows] No se pudo buscar la ejecución abierta", err);
    return null;
  }
}

/** Best effort: nunca lanza. */
export async function recordRunStep(input: {
  workspaceId: string;
  automationId: string;
  instagramAccountId: string;
  igUserId: string;
  flowVersionId: string;
  nodeId: string;
  status: "ACTIVE" | "WAITING" | "DONE";
  /** Comentario o DM nuevo: cierra lo que quedara abierto y empieza con la versión actual. */
  entry?: boolean;
}): Promise<void> {
  if (input.flowVersionId === "unsaved") return;
  try {
    if (input.entry) {
      await prisma.flowRun.updateMany({
        where: {
          automationId: input.automationId,
          igUserId: input.igUserId,
          status: { in: ["ACTIVE", "WAITING"] },
        },
        data: { status: "DONE" },
      });
    }
    const open = input.entry ? null : await prisma.flowRun.findFirst({
      where: {
        automationId: input.automationId,
        igUserId: input.igUserId,
        status: { in: ["ACTIVE", "WAITING"] },
      },
      orderBy: { createdAt: "desc" },
      select: { id: true },
    });
    if (open) {
      await prisma.flowRun.update({
        where: { id: open.id },
        data: { currentNodeId: input.nodeId, status: input.status },
      });
    } else {
      await prisma.flowRun.create({
        data: {
          workspaceId: input.workspaceId,
          automationId: input.automationId,
          flowVersionId: input.flowVersionId,
          instagramAccountId: input.instagramAccountId,
          igUserId: input.igUserId,
          currentNodeId: input.nodeId,
          status: input.status,
        },
      });
    }
  } catch (err) {
    console.error("[Flows] No se pudo registrar el paso de la ejecución", err);
  }
}
