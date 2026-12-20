import { createHash, randomUUID } from "crypto";
import { prisma } from "@/lib/db/client";
import { getRedisConnection } from "@/lib/queue/client";
import type { AiDecision, AiRequest } from "./ai";
import type { AiTurnInput } from "./engine";
import type { FlowGraph } from "./graph";

/** A run whose flow has an AI block is stepped one event at a time; no other run is affected. */
export function graphHasAi(graph: FlowGraph): boolean {
  return Object.values(graph.nodes).some((n) => n.type === "ai");
}

// ─── Per-run lock ───────────────────────────────────────────────────────────────

/** Longer than the 20 s call plus the sends and the save that follow it. */
export const RUN_LOCK_TTL_MS = 120_000;
const lockKey = (runId: string) => `flowlock_${runId}`;

const RELEASE_SCRIPT =
  'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end';

/** The owner token, or null when another step of the run holds the lock. Redis errors throw (the job is retried). */
export async function acquireRunLock(runId: string): Promise<string | null> {
  const token = randomUUID();
  const ok = await getRedisConnection().set(lockKey(runId), token, "PX", RUN_LOCK_TTL_MS, "NX");
  return ok === "OK" ? token : null;
}

const RENEW_SCRIPT =
  'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("pexpire", KEYS[1], ARGV[2]) else return 0 end';

/** The step lost its lock (it expired and may be held by another step): stop without calling or sending. */
export class LockLostError extends Error {}

/** Extends the lock for another full TTL, only if this owner still holds it. */
export async function renewRunLock(runId: string, token: string): Promise<boolean> {
  const r = await getRedisConnection().eval(RENEW_SCRIPT, 1, lockKey(runId), token, String(RUN_LOCK_TTL_MS));
  return Number(r) === 1;
}

/** Releases only a lock this owner still holds (it may have expired and been taken by another step). */
export async function releaseRunLock(runId: string, token: string): Promise<void> {
  try {
    await getRedisConnection().eval(RELEASE_SCRIPT, 1, lockKey(runId), token);
  } catch (err) {
    console.error(`[Flow] Could not release the lock of run ${runId} (it expires on its own):`, err);
  }
}

// ─── Slow calls must not starve the worker ──────────────────────────────────────

/**
 * The DM worker runs 5 jobs at a time for everything (comments, replies, flow
 * steps). A step in an AI flow can hold its slot for the whole 20 s call, so at
 * most this many of them run at once in a process; the others are put back on
 * the queue with a delay instead of sitting on a slot.
 */
export const AI_MAX_CONCURRENT_STEPS = 2;
let aiSteps = 0;
export function takeAiSlot(): boolean {
  if (aiSteps >= AI_MAX_CONCURRENT_STEPS) return false;
  aiSteps++;
  return true;
}
export function releaseAiSlot(): void {
  aiSteps = Math.max(0, aiSteps - 1);
}

// ─── A retried step reuses its first answer ─────────────────────────────────────

const DECISION_TTL_S = 60 * 60;
const decisionKey = (runId: string, nodeId: string, attempt: number, turn: string) =>
  `flowai_${runId}_${Buffer.from(nodeId).toString("base64url")}_${attempt}_${turn}`;

/** Identifies what triggered a turn (the inbound message, or entering the block), so another message never reuses its answer. */
export function turnId(trigger?: { text: string; mid?: string }): string {
  if (!trigger) return "enter";
  const basis = trigger.mid ? `m:${trigger.mid}` : `t:${trigger.text}`;
  return createHash("sha256").update(basis).digest("hex").slice(0, 24);
}

const KINDS = new Set(["branch", "reply", "resourceRequest", "error"]);

/**
 * The checked answer of this turn, kept for an hour. If the step dies after the
 * message went out and BullMQ retries it, the retry uses that same answer (its
 * send is deduplicated by its claim) instead of asking n8n for a different one.
 */
export async function readAiDecision(runId: string, nodeId: string, attempt: number, turn: string): Promise<AiDecision | null> {
  try {
    const raw = await getRedisConnection().get(decisionKey(runId, nodeId, attempt, turn));
    if (!raw) return null;
    const d = JSON.parse(raw) as AiDecision;
    return d && typeof d === "object" && KINDS.has(d.kind) ? d : null;
  } catch {
    return null;
  }
}

export async function writeAiDecision(runId: string, nodeId: string, attempt: number, turn: string, d: AiDecision): Promise<void> {
  try {
    await getRedisConnection().set(decisionKey(runId, nodeId, attempt, turn), JSON.stringify(d), "EX", DECISION_TTL_S);
  } catch (err) {
    console.error(`[Flow] Could not keep the AI answer of run ${runId}:`, err);
  }
}

// ─── The request ────────────────────────────────────────────────────────────────

const MAX_CONVERSATION = 40;
const MAX_TEXT = 1000;
const MAX_REQUEST_FIELDS = 40;

function stringFields(...sources: unknown[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const src of sources) {
    if (!src || typeof src !== "object" || Array.isArray(src)) continue;
    for (const [k, v] of Object.entries(src as Record<string, unknown>)) {
      if (typeof v === "string" && k !== "__proto__" && (k in out || Object.keys(out).length < MAX_REQUEST_FIELDS)) {
        out[k] = v.slice(0, MAX_TEXT);
      }
    }
  }
  return out;
}

type RunForRequest = {
  id: string;
  instagramAccountId: string;
  igUserId: string;
  automation: { name: string; goal: string | null; postUrl: string | null; keywords: string[] };
};

/**
 * The request n8n receives. The conversation is this run's messages, oldest first,
 * the last 40, from the lead or the bot, with the message that triggered this turn
 * exactly once and as the latest one. Messages that arrived after the trigger while
 * an earlier turn was still running are left for their own turn.
 */
export async function buildAiRequest(
  row: RunForRequest,
  nodeId: string,
  input: AiTurnInput,
  at: Date = new Date()
): Promise<AiRequest> {
  const lead = await prisma.lead.findUnique({
    where: {
      instagramAccountId_igUserId: { instagramAccountId: row.instagramAccountId, igUserId: row.igUserId },
    },
    select: { username: true, fields: true },
  });

  const triggerNodeId = input.trigger?.mid ? `in:${input.trigger.mid}` : null;
  const triggerRow = triggerNodeId
    ? await prisma.flowMessage.findFirst({
        where: { runId: row.id, nodeId: triggerNodeId, direction: "IN" },
        select: { createdAt: true },
      })
    : null;

  const rows = await prisma.flowMessage.findMany({
    where: {
      runId: row.id,
      kind: { not: "tap" },
      ...(triggerRow ? { OR: [{ direction: "OUT" as const }, { createdAt: { lte: triggerRow.createdAt } }] } : {}),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: MAX_CONVERSATION,
    select: { direction: true, nodeId: true, text: true, createdAt: true },
  });
  rows.reverse();

  const conversation = rows.map((m) => ({
    from: (m.direction === "IN" ? "lead" : "bot") as "lead" | "bot",
    text: m.text.slice(0, MAX_TEXT),
    at: m.createdAt.toISOString(),
    trigger: triggerNodeId !== null && m.nodeId === triggerNodeId,
  }));

  const triggerAt = conversation.findIndex((m) => m.trigger);
  if (triggerAt >= 0) {
    // The trigger answers the bot's latest message, whatever order the rows were stored in.
    conversation.push(...conversation.splice(triggerAt, 1));
  } else if (input.trigger) {
    const lastLead = [...conversation].reverse().find((m) => m.from === "lead");
    if (!lastLead || lastLead.text !== input.trigger.text.slice(0, MAX_TEXT)) {
      conversation.push({ from: "lead", text: input.trigger.text.slice(0, MAX_TEXT), at: at.toISOString(), trigger: true });
    }
  }

  return {
    runId: row.id,
    blockId: nodeId,
    mode: input.mode,
    instructions: input.instructions,
    branches: input.branches,
    campaign: {
      name: row.automation.name,
      goal: row.automation.goal ?? null,
      postUrl: row.automation.postUrl ?? null,
      keyword: row.automation.keywords[0] ?? null,
    },
    lead: { username: lead?.username ?? null, fields: stringFields(lead?.fields, input.vars) },
    conversation: conversation.map((m) => ({ from: m.from, text: m.text, at: m.at })),
  };
}
