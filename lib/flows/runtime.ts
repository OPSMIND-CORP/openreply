import { randomUUID } from "crypto";
import { prisma } from "@/lib/db/client";
import {
  MetaApiError,
  PermissionError,
  RateLimitError,
  TokenExpiredError,
  getUserFollowStatus,
  sendDirectAudio,
  sendDirectMessage,
  sendDirectMessageWithButtons,
  sendDirectMessageWithQuickReplies,
  type TemplateButton,
} from "@/lib/meta/client";
import { decryptToken } from "@/lib/meta/oauth";
import {
  FLOW_RESCUE_JOB_NAME,
  FLOW_STEP_JOB_NAME,
  flowRescueJobId,
  flowStepJobId,
  getDMQueue,
  getRedisConnection,
  type FlowEchoJob,
  type FlowRescueJob,
  type FlowStepEventJob,
  type FlowStepJob,
} from "@/lib/queue/client";
import { matchKeywords } from "@/lib/utils/keyword-matcher";
import { buildTrackedUrl, renderMessageWithoutLink } from "@/lib/tracking/message";
import { sendRevealDirectMessage } from "./reveal";
import {
  advance,
  type EngineEffects,
  type EngineEvent,
  type OutboundMessage,
  type RunState,
} from "./engine";
import { loadFlowVersion, type LoadedFlow } from "./store";
import type { FlowGraph, FlowNode } from "./graph";
import { upsertLead } from "./leads";
import { sendNotification } from "./notify";
import { callN8n, type AiDecision } from "./ai";
import { recordAiCost, reserveAiCall } from "./ai-usage";
import {
  acquireRunLock,
  buildAiRequest,
  graphHasAi,
  readAiDecision,
  releaseAiSlot,
  LockLostError,
  releaseRunLock,
  renewRunLock,
  takeAiSlot,
  turnId,
  writeAiDecision,
} from "./ai-run";
import { AudioUrlError, scrubSignedUrls, signedAudioUrl } from "@/lib/audio/sign";
import { legacyTrackedLinks } from "./links";
import { DEFAULT_FOLLOW_PROMPT } from "./walk";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Longest transcript kept in the conversation text of an audio. */
const AUDIO_TEXT_MAX = 950;
/** Pause after a sent audio before the next message, so the audio reaches the chat first. */
const AUDIO_SETTLE_MS = 3_000;
const OPEN_STATUSES = ["ACTIVE", "WAITING", "PAUSED"] as const;
/** The rescue fires an hour before Meta closes the 24 h window. */
const RESCUE_AFTER_MS = 23 * 60 * 60 * 1000;

/** A run only counts as open while its last sign of life is within the 24 h window. */
function freshWhere() {
  const cutoff = new Date(Date.now() - DAY_MS);
  return {
    OR: [
      { lastInboundAt: { gte: cutoff } },
      { lastInboundAt: null, createdAt: { gte: cutoff } },
    ],
  };
}

/** The run was paused by Manuel after the step read it: the step ends quietly. */
class PausedError extends Error {}

function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === "P2002";
}

function errText(err: unknown): string {
  // Audio URLs carry a signature: it never goes into a log or an event.
  return scrubSignedUrls(err instanceof Error ? err.message : String(err));
}

/**
 * Tells the owner an audio could not be sent (it shows in the logs page), at most
 * once per audio per hour. If Redis fails the event is still recorded.
 */
async function reportAudioFailure(
  row: { id: string; workspaceId: string },
  nodeId: string,
  audioId: string,
  reason: string
): Promise<void> {
  try {
    const first = await getRedisConnection().set(`audiofail:${audioId}`, "1", "EX", 3600, "NX");
    if (first === null) return;
  } catch (err) {
    console.error("[Flow] Could not rate-limit the audio failure event:", errText(err));
  }
  try {
    await prisma.operationalEvent.create({
      data: {
        workspaceId: row.workspaceId,
        source: "SYSTEM",
        level: "WARNING",
        message: scrubSignedUrls(`Audio could not be sent: ${reason}`).slice(0, 500),
        payload: { runId: row.id, nodeId, audioId },
      },
    });
  } catch (err) {
    console.error("[Flow] Could not record the audio failure:", errText(err));
  }
}

// ─── Events across the queue ────────────────────────────────────────────────────

function serializeEvent(ev: EngineEvent): FlowStepEventJob {
  switch (ev.kind) {
    case "reply":
      return { ...ev, at: ev.at.toISOString() };
    case "tap":
      return { ...ev, at: ev.at.toISOString() };
    case "resourceRequest":
      return { ...ev, at: ev.at.toISOString() };
    default:
      return ev;
  }
}

function reviveEvent(ev: FlowStepEventJob): EngineEvent {
  switch (ev.kind) {
    case "reply":
      return { ...ev, at: new Date(ev.at) };
    case "tap":
      return { ...ev, at: new Date(ev.at) };
    case "resourceRequest":
      return { ...ev, at: new Date(ev.at) };
    default:
      return ev;
  }
}

// ─── Run state <-> row ──────────────────────────────────────────────────────────

type RunRow = NonNullable<Awaited<ReturnType<typeof loadRunRow>>>;

async function loadRunRow(runId: string) {
  return prisma.flowRun.findUnique({
    where: { id: runId },
    include: {
      automation: {
        include: {
          instagramAccount: true,
          trackedLinks: {
            select: { id: true, slug: true, label: true, destinationUrl: true },
            orderBy: { createdAt: "asc" },
          },
        },
      },
    },
  });
}

function rowToState(row: RunRow): RunState {
  const vars =
    row.vars && typeof row.vars === "object" && !Array.isArray(row.vars)
      ? (row.vars as Record<string, string>)
      : {};
  return {
    id: row.id,
    nodeId: row.currentNodeId,
    status: row.status,
    waitingFor: (row.waitingFor as RunState["waitingFor"]) ?? null,
    waitUntil: row.waitUntil,
    lastInboundAt: row.lastInboundAt,
    resourceSentAt: row.resourceSentAt,
    vars,
    stepCount: row.stepCount,
    aiTurns: row.aiTurns ?? 0,
    aiLastReplyMid: row.aiLastReplyMid ?? null,
    result: (row.result as RunState["result"]) ?? null,
  };
}

/** Only the columns that changed, so concurrent non-advancing events don't clobber each other. */
function stateDiff(row: RunRow, s: RunState, graph: FlowGraph) {
  const data: Record<string, unknown> = {};
  if (s.nodeId !== row.currentNodeId) data.currentNodeId = s.nodeId;
  if (s.status !== row.status) data.status = s.status;
  if (s.waitingFor !== (row.waitingFor ?? null)) data.waitingFor = s.waitingFor;
  // A run paused by Manuel keeps the wait it was in.
  const waitingNodeId =
    s.status === "WAITING" || (s.status === "PAUSED" && s.waitingFor) ? s.nodeId : null;
  if (waitingNodeId !== (row.waitingNodeId ?? null)) data.waitingNodeId = waitingNodeId;
  if ((s.waitUntil?.getTime() ?? null) !== (row.waitUntil?.getTime() ?? null))
    data.waitUntil = s.waitUntil;
  if ((s.lastInboundAt?.getTime() ?? null) !== (row.lastInboundAt?.getTime() ?? null))
    data.lastInboundAt = s.lastInboundAt;
  if ((s.resourceSentAt?.getTime() ?? null) !== (row.resourceSentAt?.getTime() ?? null))
    data.resourceSentAt = s.resourceSentAt;
  if (JSON.stringify(s.vars) !== JSON.stringify(rowToState(row).vars)) data.vars = s.vars;
  if (s.stepCount !== row.stepCount) data.stepCount = s.stepCount;
  if (s.aiTurns !== (row.aiTurns ?? 0)) data.aiTurns = s.aiTurns;
  if (s.aiLastReplyMid !== (row.aiLastReplyMid ?? null)) data.aiLastReplyMid = s.aiLastReplyMid;
  if (s.result !== (row.result ?? null)) data.result = s.result;
  if (s.status === "PAUSED" && row.status !== "PAUSED") {
    data.pausedReason = graph.nodes[s.nodeId]?.type === "notify" ? "notify" : "paused";
  } else if (s.status !== "PAUSED" && row.status === "PAUSED") {
    data.pausedReason = null;
  }
  return data;
}

// ─── Meta errors ────────────────────────────────────────────────────────────────

/** Transient errors throw so BullMQ retries; the rest are permanent ("failed"). */
function isTransientMetaError(err: unknown): boolean {
  if (err instanceof RateLimitError) return true;
  if (err instanceof TokenExpiredError || err instanceof PermissionError) return false;
  if (err instanceof MetaApiError) return err.code === 1 || err.code === 2 || err.code >= 500;
  return true; // network and anything unknown: retry
}

// ─── Links ──────────────────────────────────────────────────────────────────────

async function trackedUrlMap(node: FlowNode | undefined): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!node) return out;
  const pairs: { url: string; id?: string }[] = [];
  if (node.type === "message") pairs.push(...node.data.links.map((l) => ({ url: l.url, id: l.trackedLinkId })));
  if (node.type === "resource" || node.type === "booking")
    pairs.push({ url: node.data.url, id: node.data.trackedLinkId });
  const ids = pairs.map((p) => p.id).filter((x): x is string => Boolean(x));
  if (!ids.length) return out;
  const rows = await prisma.trackedLink.findMany({
    where: { id: { in: ids } },
    select: { id: true, slug: true },
  });
  const slugById = new Map(rows.map((r) => [r.id, r.slug]));
  for (const p of pairs) {
    const slug = p.id ? slugById.get(p.id) : undefined;
    if (slug) out.set(p.url, buildTrackedUrl(slug));
  }
  return out;
}

// ─── The engine's real effects ──────────────────────────────────────────────────

function buildEffects(
  row: RunRow,
  graph: FlowGraph,
  lastInboundAt: Date | null,
  /** The run lock this step holds (flows with AI blocks only). */
  lockToken?: string,
  /** The queue will not retry this job again: a transient audio failure becomes permanent. */
  lastAttempt = false
): EngineEffects {
  const { automation } = row;
  const igId = automation.instagramAccount.instagramId;
  const token = (): string | null => {
    if (!automation.instagramAccount.accessToken) return null;
    try {
      return decryptToken(automation.instagramAccount.accessToken);
    } catch {
      return null;
    }
  };
  const leadBase = {
    workspaceId: row.workspaceId,
    instagramAccountId: row.instagramAccountId,
    igUserId: row.igUserId,
    runId: row.id,
  };
  let username: string | null | undefined;
  const leadName = async () => {
    if (username === undefined) {
      const lead = await prisma.lead.findUnique({
        where: {
          instagramAccountId_igUserId: {
            instagramAccountId: row.instagramAccountId,
            igUserId: row.igUserId,
          },
        },
        select: { username: true },
      });
      username = lead?.username ?? null;
    }
    return username;
  };

  const hasAi = graphHasAi(graph);
  /**
   * In a flow with AI blocks a step can outlive a 20 s call. Before anything is
   * written, sent or scheduled, check Manuel (or a new campaign) did not take the
   * run meanwhile: his takeover changes the status and bumps stepCount.
   */
  const stillMine = async () => {
    if (!hasAi) return;
    const live = await prisma.flowRun.findUnique({
      where: { id: row.id },
      select: { status: true, stepCount: true },
    });
    if (!live || live.status !== row.status || live.stepCount !== row.stepCount) {
      throw new PausedError(`Run ${row.id} changed during the step`);
    }
  };

  return {
    now: () => new Date(),

    async callAi(nodeId, attempt, input): Promise<AiDecision> {
      const fail = async (reason: string, log: boolean): Promise<AiDecision> => {
        if (log) {
          try {
            await prisma.operationalEvent.create({
              data: {
                workspaceId: row.workspaceId,
                source: "SYSTEM",
                level: "WARNING",
                message: `AI block could not answer: ${reason}`.slice(0, 500),
                payload: { runId: row.id, nodeId },
              },
            });
          } catch {
            // the log is a courtesy
          }
        }
        return { kind: "error", reason, costUsd: 0 };
      };
      const node = graph.nodes[nodeId];
      if (!node || node.type !== "ai") return fail("not_an_ai_block", false);

      // A retry of this very turn: same answer, no second call, no second charge.
      const turn = turnId(input.trigger);
      const kept = await readAiDecision(row.id, nodeId, attempt, turn);
      if (kept) {
        await stillMine();
        return kept;
      }

      const ws = await prisma.workspace.findUnique({
        where: { id: row.workspaceId },
        select: { aiSecret: true },
      });
      let secret: string | null = null;
      try {
        secret = ws?.aiSecret ? decryptToken(ws.aiSecret) : null;
      } catch {
        secret = null;
      }
      if (!secret) return fail("no_signing_secret", true);

      const request = await buildAiRequest(row, nodeId, input);
      await stillMine();
      // One step can chain several AI calls: keep the lock alive, and stop if it was lost.
      if (lockToken && !(await renewRunLock(row.id, lockToken))) {
        throw new LockLostError(`Run ${row.id} lost its lock`);
      }
      // Cap check, just before the call; it also counts the call.
      const slot = await reserveAiCall(row.workspaceId);
      if (!slot.allowed) return fail(`limit_${slot.reason}`, false);

      const decision = await callN8n(node.data.webhookUrl, secret, request, { maxChars: input.maxChars });
      await writeAiDecision(row.id, nodeId, attempt, turn, decision);
      try {
        await recordAiCost(row.workspaceId, decision.costUsd);
      } catch (err) {
        console.error(`[Flow] Could not record the AI cost of run ${row.id}:`, errText(err));
      }
      if (decision.kind === "error") await fail(decision.reason, true);
      await stillMine();
      return decision;
    },

    async afterAudioPause() {
      // Meta fetches the audio asynchronously: a text sent right after could arrive before it.
      await new Promise((r) => setTimeout(r, AUDIO_SETTLE_MS));
    },

    async typingPause(text) {
      await new Promise((r) => setTimeout(r, Math.min(1_000 + text.length * 25, 3_500)));
    },

    async send(msg: OutboundMessage, nodeId: string, attempt: number) {
      // 24 h window: never DM outside it.
      if (!lastInboundAt || Date.now() - lastInboundAt.getTime() > DAY_MS) return "windowClosed";

      // Manuel may have taken over after this step was read: re-check right
      // before anything leaves. PausedError ends the step without saving or retrying.
      const live = await prisma.flowRun.findUnique({
        where: { id: row.id },
        select: { status: true },
      });
      if (live?.status === "PAUSED") throw new PausedError(`Run ${row.id} is paused`);

      // The promised resource goes out at most once per run, whatever the step count.
      if (graph.promisedResourceNodeId === nodeId) {
        const done = await prisma.flowMessage.findFirst({
          where: { runId: row.id, nodeId, direction: "OUT", mid: { not: null } },
          select: { id: true },
        });
        if (done) return "sent";
      }

      // What the conversation will show for this message. An audio is stored as
      // [audio: …] so the AI block, which reads the conversation, knows what was said.
      let claimText: string;
      let audioUrl = "";
      if (msg.kind === "audio") {
        const audio = await prisma.audioAsset.findFirst({
          where: { id: msg.audioId, workspaceId: row.workspaceId },
          select: { name: true, transcript: true },
        });
        if (!audio) {
          // Deleted or never uploaded: permanent, the flow takes its error exit and goes on.
          console.error(`[Flow] Audio ${msg.audioId} not found for run ${row.id}`);
          await reportAudioFailure(row, nodeId, msg.audioId, "the audio is no longer in the library");
          return "failed";
        }
        try {
          audioUrl = signedAudioUrl(msg.audioId);
        } catch (err) {
          if (!(err instanceof AudioUrlError)) throw err;
          console.error(`[Flow] ${err.message}`);
          await reportAudioFailure(row, nodeId, msg.audioId, err.message);
          return "failed";
        }
        claimText = `[audio: ${(audio.transcript?.trim() || audio.name).slice(0, AUDIO_TEXT_MAX)}]`;
      } else {
        claimText = msg.text;
      }

      // Claim (runId, nodeId, attempt) BEFORE calling Meta; a retry that finds
      // it with a mid does not resend.
      const kind = msg.kind === "legacyLinks" ? "link" : msg.kind;
      let claimed: { id: string; mid: string | null };
      try {
        claimed = await prisma.flowMessage.create({
          data: { runId: row.id, direction: "OUT", nodeId, attempt, kind, text: claimText },
          select: { id: true, mid: true },
        });
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
        const prev = await prisma.flowMessage.findFirst({
          where: { runId: row.id, nodeId, attempt, direction: "OUT" },
          select: { id: true, mid: true },
        });
        if (!prev) throw err;
        if (prev.mid) return "sent";
        claimed = prev;
      }

      const accessToken = token();
      if (!accessToken) return "failed";
      const name = await leadName();
      try {
        const mid = await dispatch(accessToken, graph, igId, row, msg, graph.nodes[nodeId], name, audioUrl);
        if (mid) await prisma.flowMessage.update({ where: { id: claimed.id }, data: { mid } });
        return "sent";
      } catch (err) {
        const transient = isTransientMetaError(err);
        // Meta answers a transient code for an audio it can't download, so the retries
        // would run out with the run stuck on this block: on the last attempt the audio
        // gives up (the flow continues; the claim stays, so nothing is ever sent twice).
        if (transient && !(msg.kind === "audio" && lastAttempt)) throw err;
        console.error(`[Flow] ${transient ? "Giving up" : "Permanent send failure"} for run ${row.id}:`, errText(err));
        if (msg.kind === "audio") {
          await reportAudioFailure(row, nodeId, msg.audioId, `Meta did not accept it (${errText(err)})`);
        }
        return "failed";
      }
    },

    async schedule(ev, delayMs) {
      await stillMine();
      const token = ev.kind === "timer" ? ev.token : 0;
      await getDMQueue().add(
        FLOW_STEP_JOB_NAME,
        { runId: row.id, event: serializeEvent(ev) } satisfies FlowStepJob,
        {
          delay: Math.max(0, delayMs),
          jobId: flowStepJobId(row.id, token, ev.kind, ev.kind === "timer" ? ev.nodeId : undefined),
        }
      );
    },

    async setLeadFields(fields) {
      await stillMine();
      await upsertLead({ ...leadBase, fields });
    },

    async notifyManuel(note) {
      await stillMine();
      await upsertLead({ ...leadBase, needsManuel: true });
      await prisma.operationalEvent.create({
        data: {
          workspaceId: row.workspaceId,
          source: "SYSTEM",
          level: "INFO",
          message: `Flow run needs you: ${note}`.slice(0, 500),
          payload: { runId: row.id, automationId: row.automationId, igUserId: row.igUserId, note },
        },
      });
      // Tell Manuel's webhook (never throws; failures are logged as events).
      try {
        const [lead, messages] = await Promise.all([
          prisma.lead.findUnique({
            where: {
              instagramAccountId_igUserId: {
                instagramAccountId: row.instagramAccountId,
                igUserId: row.igUserId,
              },
            },
            select: { igUserId: true, username: true, fields: true, lastResult: true },
          }),
          prisma.flowMessage.findMany({
            where: { runId: row.id },
            orderBy: { createdAt: "asc" },
            take: 200,
            select: { direction: true, kind: true, text: true, createdAt: true },
          }),
        ]);
        await sendNotification(row.workspaceId, {
          lead,
          run: {
            id: row.id,
            campaign: automation.name,
            result: row.result,
            nodeId: row.currentNodeId,
          },
          note,
          conversation: messages.map((m) => ({
            direction: m.direction,
            kind: m.kind,
            text: m.text,
            at: m.createdAt.toISOString(),
          })),
        });
      } catch (err) {
        console.error(`[Flow] Notify failed for run ${row.id}:`, errText(err));
      }
    },

    async markNeedsManuel(reason) {
      await stillMine();
      await upsertLead({ ...leadBase, needsManuel: true });
      console.log(`[Flow] Run ${row.id} needs Manuel: ${reason}`);
    },

    async followsAccount() {
      const t = token();
      if (!t) return null;
      try {
        return await getUserFollowStatus(t, row.igUserId);
      } catch {
        return null;
      }
    },
  };
}

async function dispatch(
  accessToken: string,
  graph: FlowGraph,
  igId: string,
  row: RunRow,
  msg: OutboundMessage,
  node: FlowNode | undefined,
  username: string | null,
  audioUrl: string
): Promise<string | undefined> {
  const text = (t: string) => renderMessageWithoutLink({ message: t, commenterName: username });
  const to = row.igUserId;
  switch (msg.kind) {
    case "text":
      return (await sendDirectMessage(accessToken, igId, to, text(msg.text))).message_id;
    case "quick":
      return (
        await sendDirectMessageWithQuickReplies(
          accessToken,
          igId,
          to,
          text(msg.text),
          msg.choices.map((c) => ({ title: c.label, payload: c.payload }))
        )
      ).message_id;
    case "buttons": {
      const urls = await trackedUrlMap(node);
      const links = msg.links.map((l) => ({ label: l.label, url: urls.get(l.url) ?? l.url }));
      const buttons: TemplateButton[] = [
        ...links.map((l) => ({ type: "web_url" as const, title: l.label, url: l.url })),
        ...msg.choices.map((c) => ({ type: "postback" as const, title: c.label, payload: c.payload })),
      ];
      if (!buttons.length) {
        return (await sendDirectMessage(accessToken, igId, to, text(msg.text))).message_id;
      }
      try {
        return (await sendDirectMessageWithButtons(accessToken, igId, to, text(msg.text), buttons))
          .message_id;
      } catch (err) {
        // Only links can degrade to plain text; a choice needs its button.
        if (msg.choices.length || isTransientMetaError(err) || !(err instanceof MetaApiError)) throw err;
        const body = [text(msg.text), ...links.map((l) => `${l.label}: ${l.url}`)].join("\n");
        return (await sendDirectMessage(accessToken, igId, to, body)).message_id;
      }
    }
    case "audio":
      return (await sendDirectAudio(accessToken, igId, to, audioUrl)).message_id;
    case "legacyLinks":
      await sendRevealDirectMessage(
        accessToken,
        {
          ...row.automation,
          trackedLinks: legacyTrackedLinks(row.automation.trackedLinks, graph, node),
        },
        msg.text,
        msg.linkButtonLabel,
        to,
        username,
        "flow"
      );
      return undefined;
  }
}

// ─── flow-step handler ──────────────────────────────────────────────────────────

/** Pause between tries when a run (or the AI slots) is busy, and how many busy-run tries before a step is dropped. */
const DEFER_MS = 3_000;
const MAX_DEFERRALS = 200;

type Deferred = "busy" | "slots";

/**
 * Applies one event to a run. The state is saved with compare-and-set on
 * `stepCount`; if another step got there first the run is re-read and the
 * event retried once (the engine drops it if it no longer applies).
 *
 * A flow with AI blocks adds two things on top: only a few such steps run at a
 * time in the process, and one step per run (a Redis lock). A step that can't
 * start now is not lost: the caller puts the same job back on the queue.
 */
export async function handleFlowStep(
  job: FlowStepJob,
  /** Set by the worker on the job's last try (BullMQ attempts used up). */
  opts: { lastAttempt?: boolean } = {}
): Promise<void> {
  const res = await applyEvent(job.runId, reviveEvent(job.event), { lastAttempt: opts.lastAttempt });
  if (!res) return;
  const n = (job.deferrals ?? 0) + (res === "busy" ? 1 : 0);
  if (res === "busy" && n > MAX_DEFERRALS) {
    await dropDeferred(job.runId, `${job.event.kind} event`);
    return;
  }
  await getDMQueue().add(
    FLOW_STEP_JOB_NAME,
    { ...job, deferrals: n } satisfies FlowStepJob,
    { delay: DEFER_MS + Math.floor(Math.random() * 1_000), jobId: `flowdefer_${job.runId}_${randomUUID()}` }
  );
}

/** A step that never got the run for ~10 minutes is dropped, but never silently: it is logged and Manuel is flagged. */
async function dropDeferred(runId: string, what: string): Promise<void> {
  console.error(`[Flow] Run ${runId} stayed busy: dropping a ${what}`);
  const row = await prisma.flowRun.findUnique({
    where: { id: runId },
    select: { workspaceId: true, instagramAccountId: true, igUserId: true },
  });
  if (!row) return;
  await prisma.operationalEvent.create({
    data: {
      workspaceId: row.workspaceId,
      source: "SYSTEM",
      level: "ERROR",
      message: `Flow run ${runId} stayed busy for too long: a ${what} was dropped`,
      payload: { runId },
    },
  });
  await upsertLead({
    workspaceId: row.workspaceId,
    instagramAccountId: row.instagramAccountId,
    igUserId: row.igUserId,
    needsManuel: true,
  });
}

async function applyEvent(
  runId: string,
  ev: EngineEvent,
  opts: { rescue?: boolean; lastAttempt?: boolean } = {}
): Promise<Deferred | undefined> {
  const row = await loadRunRow(runId);
  if (!row) return;
  const loaded = await loadFlowVersion(row.flowVersionId);
  if (!loaded) {
    console.error(`[Flow] Run ${row.id}: flow version ${row.flowVersionId} not found`);
    return;
  }
  // Campaigns without AI blocks: exactly the old path, no lock, no extra reads.
  if (!graphHasAi(loaded.graph)) {
    await applyLoop(runId, ev, opts, { row, loaded });
    return;
  }
  if (!takeAiSlot()) return "slots";
  try {
    const token = await acquireRunLock(runId);
    if (!token) return "busy";
    try {
      await applyLoop(runId, ev, opts, undefined, token);
    } catch (err) {
      // The lock expired under a long step: nothing was saved, try the event again later.
      if (err instanceof LockLostError) return "busy";
      throw err;
    } finally {
      await releaseRunLock(runId, token);
    }
  } finally {
    releaseAiSlot();
  }
}

/** How long an AI block waits for the person to finish: people write in several short messages. */
const AI_REPLY_QUIET_MS = 15_000;

/**
 * A reply to an AI block is skipped when the person has written again since: the
 * latest message answers for all of them (the AI reads the whole conversation).
 */
async function supersededReply(row: RunRow, graph: FlowGraph, ev: EngineEvent): Promise<boolean> {
  if (ev.kind !== "reply" || !ev.mid || graph.nodes[row.currentNodeId]?.type !== "ai") return false;
  const mine = await prisma.flowMessage.findFirst({
    where: { runId: row.id, nodeId: `in:${ev.mid}`, direction: "IN" },
    select: { createdAt: true },
  });
  if (!mine) return false;
  const newer = await prisma.flowMessage.findFirst({
    where: { runId: row.id, direction: "IN", kind: "reply", createdAt: { gt: mine.createdAt } },
    select: { id: true },
  });
  return Boolean(newer);
}

async function applyLoop(
  runId: string,
  ev: EngineEvent,
  opts: { rescue?: boolean; lastAttempt?: boolean },
  first?: { row: RunRow; loaded: LoadedFlow },
  lockToken?: string
): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const pre = attempt === 0 ? first : undefined;
    const row = pre?.row ?? (await loadRunRow(runId));
    if (!row) return;
    const loaded = pre?.loaded ?? (await loadFlowVersion(row.flowVersionId));
    if (!loaded) {
      console.error(`[Flow] Run ${row.id}: flow version ${row.flowVersionId} not found`);
      return;
    }
    const state = rowToState(row);
    const inbound =
      "at" in ev && (!state.lastInboundAt || ev.at > state.lastInboundAt) && ev.kind !== "resourceRequest"
        ? ev.at
        : state.lastInboundAt;
    if (await supersededReply(row, loaded.graph, ev)) return;
    const fx = buildEffects(row, loaded.graph, inbound, lockToken, opts.lastAttempt);
    let next: RunState;
    try {
      next = await advance(loaded.graph, state, ev, fx);
    } catch (err) {
      if (err instanceof PausedError) return;
      throw err;
    }
    // The rescue delivers the promised resource and closes the conversation.
    if (opts.rescue && next.resourceSentAt && !state.resourceSentAt) {
      // A run still waiting keeps waiting (the person may yet answer); only
      // resourceSentAt changes. Anything else is closed.
      if (state.status !== "WAITING") {
        next = { ...next, status: "ABANDONED", waitingFor: null, waitUntil: null };
      }
    }
    const data = stateDiff(row, next, loaded.graph);
    if (Object.keys(data).length === 0) return;
    const res = await prisma.flowRun.updateMany({
      where: { id: row.id, stepCount: row.stepCount },
      data,
    });
    if (res.count > 0) {
      if (next.result && next.result !== (row.result ?? null)) {
        await upsertLead({
          workspaceId: row.workspaceId,
          instagramAccountId: row.instagramAccountId,
          igUserId: row.igUserId,
          result: next.result,
          runId: row.id,
        });
      }
      return;
    }
  }
}

// ─── Rescue: the promised resource always arrives ──────────────────────────────

/**
 * (Re)arms the rescue of a run for 23 h after its last inbound message: the
 * delayed job is removed by its id and added again.
 */
export async function scheduleRescue(
  runId: string,
  lastInboundAt: Date,
  /** Re-arming from inside the running job: its own id is still taken. */
  fromRunningJob = false
): Promise<void> {
  const queue = getDMQueue();
  const dueAt = lastInboundAt.getTime() + RESCUE_AFTER_MS;
  const jobId = fromRunningJob ? `${flowRescueJobId(runId)}_${dueAt}` : flowRescueJobId(runId);
  await queue.remove(jobId).catch(() => 0);
  await queue.add(
    FLOW_RESCUE_JOB_NAME,
    { runId } satisfies FlowRescueJob,
    { delay: Math.max(0, lastInboundAt.getTime() + RESCUE_AFTER_MS - Date.now()), jobId }
  );
}

/**
 * Fires ~23 h after the last inbound message. Re-reads the run: delivers the
 * promised resource only if it was never sent and the window is still open;
 * a PAUSED (Manuel) or DONE run gets nothing.
 */
export async function handleFlowRescue(job: FlowRescueJob): Promise<void> {
  const row = await prisma.flowRun.findUnique({
    where: { id: job.runId },
    select: { status: true, resourceSentAt: true, lastInboundAt: true, flowVersionId: true },
  });
  if (!row) return;
  if (row.status === "PAUSED" || row.status === "DONE") return;
  if (row.resourceSentAt || !row.lastInboundAt) return;
  const dueAt = row.lastInboundAt.getTime() + RESCUE_AFTER_MS;
  if (Date.now() < dueAt - 60_000) {
    // A newer message moved the deadline but the old job was still running
    // when it was removed: arm the right one.
    await scheduleRescue(job.runId, row.lastInboundAt, true);
    return;
  }
  const loaded = await loadFlowVersion(row.flowVersionId);
  if (!loaded?.graph.promisedResourceNodeId) return;
  const res = await applyEvent(job.runId, { kind: "resourceRequest", at: new Date() }, { rescue: true });
  if (res) {
    const n = (job.deferrals ?? 0) + (res === "busy" ? 1 : 0);
    if (res === "busy" && n > MAX_DEFERRALS) {
      await dropDeferred(job.runId, "rescue of the promised resource");
      return;
    }
    await getDMQueue().add(
      FLOW_RESCUE_JOB_NAME,
      { ...job, deferrals: n } satisfies FlowRescueJob,
      { delay: DEFER_MS, jobId: `flowrescuedefer_${job.runId}_${randomUUID()}` }
    );
  }
}

// ─── Manuel writes by hand ──────────────────────────────────────────────────────

/**
 * Pauses every open run of the person whose campaign has its own graph
 * (phase-1 runs are left alone: their echoes are the usual automatic replies).
 * Bumps `stepCount` so a step that already read the run cannot save over it.
 */
export async function pauseRunsForManual(
  instagramAccountRowId: string,
  igUserId: string
): Promise<number> {
  const runs = await prisma.flowRun.findMany({
    where: {
      instagramAccountId: instagramAccountRowId,
      igUserId,
      status: { in: ["ACTIVE", "WAITING"] },
      automation: { activeFlowVersionId: { not: null } },
      ...freshWhere(),
    },
    select: { id: true, workspaceId: true },
  });
  if (!runs.length) return 0;
  await prisma.flowRun.updateMany({
    where: { id: { in: runs.map((r) => r.id) }, status: { in: ["ACTIVE", "WAITING"] } },
    data: { status: "PAUSED", pausedReason: "manual", stepCount: { increment: 1 } },
  });
  // Manuel is already on it.
  await upsertLead({
    workspaceId: runs[0].workspaceId,
    instagramAccountId: instagramAccountRowId,
    igUserId,
    needsManuel: false,
  });
  return runs.length;
}

/** Cheap pre-check for the webhook: is there anything an echo could pause? */
export async function hasPausableRun(instagramId: string, igUserId: string): Promise<boolean> {
  const rowId = await accountRowId(instagramId);
  if (!rowId) return false;
  const run = await prisma.flowRun.findFirst({
    where: {
      instagramAccountId: rowId,
      igUserId,
      status: { in: ["ACTIVE", "WAITING"] },
      automation: { activeFlowVersionId: { not: null } },
      ...freshWhere(),
    },
    select: { id: true },
  });
  return Boolean(run);
}

/**
 * An echo is a message our account sent. Ours (a recorded mid, or sent by this
 * app) is ignored; anything else is Manuel writing by hand: the bot goes quiet.
 */
export async function handleFlowEcho(job: FlowEchoJob): Promise<void> {
  const known = await prisma.flowMessage.findFirst({
    where: { mid: job.mid },
    select: { id: true },
  });
  if (known) return;
  // Every send through lib/meta/client records its mid for an hour (phase-1
  // replies, follow-ups, inbox). Inbox sends pause the runs in their own route.
  try {
    if (await getRedisConnection().exists(`sentmid:${job.mid}`)) return;
  } catch (err) {
    console.error("[Flows] Could not look up the sent message id:", errText(err));
  }
  // Secondary hint only: the app id echoes carry is not confirmed yet.
  const ourApp = process.env.INSTAGRAM_APP_ID;
  if (job.appId && ourApp && job.appId === ourApp) return;
  console.log(`[Flows] echo appId=${job.appId ?? "none"} not recognised as ours; treating as Manuel`);
  const rowId = await accountRowId(job.instagramAccountId);
  if (!rowId) return;
  await pauseRunsForManual(rowId, job.recipientId);
}

// ─── Entry: first message of a campaign with its own graph ─────────────────────

export type FirstSend = {
  runId: string;
  nodeId: string;
  kind: "text" | "buttons";
  text: string;
  buttons: TemplateButton[];
  after:
    | { status: "WAITING"; nodeId: string }
    | { status: "ACTIVE"; nodeId: string }
    | { status: "DONE"; nodeId: string };
};

/** Whether the person already has an open conversation on this campaign. */
export async function hasOpenFlowRun(automationId: string, igUserId: string): Promise<boolean> {
  const run = await prisma.flowRun.findFirst({
    where: {
      automationId,
      igUserId,
      status: { in: [...OPEN_STATUSES] },
      ...freshWhere(),
      // A run that never sent anything is a failed first attempt being retried.
      messages: { some: { direction: "OUT" } },
    },
    select: { id: true },
  });
  return Boolean(run);
}

export function firstBlockNeedsFollowCheck(graph: FlowGraph): boolean {
  const trigger = graph.nodes[graph.start];
  const first = trigger && (trigger.out as { next?: string }).next;
  return Boolean(first && graph.nodes[first]?.type === "followGate");
}

/**
 * Creates (or reuses, on a retry) the run and works out what the private reply
 * carries. The caller sends it through processComment's shell and then calls
 * recordFirstSend with the message id Meta returned.
 */
export async function startRunFromComment(input: {
  automation: { id: string; workspaceId: string; instagramAccountId: string };
  flow: LoadedFlow;
  igUserId: string;
  commenterName: string | null;
  follows: boolean | null;
}): Promise<FirstSend | { error: string }> {
  const { automation, flow, igUserId, commenterName, follows } = input;
  const g = flow.graph;

  let runId: string;
  const orphan = await prisma.flowRun.findFirst({
    where: {
      automationId: automation.id,
      igUserId,
      status: "ACTIVE",
      flowVersionId: flow.versionId,
      messages: { none: { direction: "OUT" } },
    },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });
  const trigger = g.nodes[g.start];
  let id = trigger && (trigger.out as { next?: string }).next;
  if (!id) return { error: "The flow has no block after the trigger" };
  if (orphan) {
    runId = orphan.id;
  } else {
    runId = randomUUID();
    await prisma.flowRun.create({
      data: {
        id: runId,
        workspaceId: automation.workspaceId,
        automationId: automation.id,
        flowVersionId: flow.versionId,
        instagramAccountId: automation.instagramAccountId,
        igUserId,
        currentNodeId: id,
        status: "ACTIVE",
      },
    });
  }

  const text = (t: string) => renderMessageWithoutLink({ message: t, commenterName });
  const payload = (nodeId: string, i: number) => `flow:${runId}:${nodeId}:${i}`;

  // A confirmed follower skips the gate (once), exactly like phase 1.
  let node: FlowNode | undefined = g.nodes[id];
  if (node?.type === "followGate" && follows === true) {
    id = node.out.next;
    node = id ? g.nodes[id] : undefined;
    if (!id || !node) return { error: "The follow gate leads nowhere" };
  }
  if (!node) return { error: "Unknown first block" };

  switch (node.type) {
    case "opening":
      return {
        runId,
        nodeId: id,
        kind: "buttons",
        text: text(node.data.text),
        buttons: [{ type: "postback", title: node.data.buttonLabel, payload: payload(id, 0) }],
        after: { status: "WAITING", nodeId: id },
      };
    case "followGate": {
      const d = DEFAULT_FOLLOW_PROMPT.comment;
      return {
        runId,
        nodeId: id,
        kind: "buttons",
        text: text(node.data.prompt || d.text),
        buttons: [
          { type: "postback", title: node.data.buttonLabel || d.buttonLabel, payload: payload(id, 0) },
        ],
        after: { status: "WAITING", nodeId: id },
      };
    }
    case "message": {
      const urls = await trackedUrlMap(node);
      const buttons: TemplateButton[] = [
        ...node.data.links.map((l) => ({
          type: "web_url" as const,
          title: l.label,
          url: urls.get(l.url) ?? l.url,
        })),
        ...node.data.choices.map((c, i) => ({
          type: "postback" as const,
          title: c.label,
          payload: payload(id!, i),
        })),
      ].slice(0, 3);
      const nextId = (node.out as { next?: string }).next;
      return {
        runId,
        nodeId: id,
        kind: buttons.length ? "buttons" : "text",
        text: text(node.data.text),
        buttons,
        after: node.data.choices.length
          ? { status: "WAITING", nodeId: id }
          : nextId
            ? { status: "ACTIVE", nodeId: nextId }
            : { status: "DONE", nodeId: id },
      };
    }
    default:
      await prisma.flowRun.updateMany({ where: { id: runId }, data: { status: "FAILED" } });
      return { error: `A "${node.type}" block can't be the first message of a flow` };
  }
}

/** After Meta accepted the private reply: save it, move the run on, close the others. */
export async function recordFirstSend(
  first: FirstSend,
  input: {
    automation: { id: string; workspaceId: string; instagramAccountId: string };
    igUserId: string;
    commenterName: string | null;
    mid: string | undefined;
    /** Set only when the person wrote to us (DM trigger); a comment leaves it null. */
    inboundAt?: Date;
  }
): Promise<void> {
  const { automation, igUserId } = input;
  try {
    await prisma.flowMessage.create({
      data: {
        runId: first.runId,
        direction: "OUT",
        nodeId: first.nodeId,
        attempt: 0,
        kind: first.kind === "text" ? "text" : "buttons",
        text: first.text,
        mid: input.mid ?? null,
      },
    });
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
  }
  await prisma.flowRun.update({
    where: { id: first.runId },
    data: {
      currentNodeId: first.after.nodeId,
      status: first.after.status,
      waitingFor: first.after.status === "WAITING" ? "tap" : null,
      waitingNodeId: first.after.status === "WAITING" ? first.after.nodeId : null,
      // Null until a real tap or reply, unless the person wrote to us first.
      ...(input.inboundAt ? { lastInboundAt: input.inboundAt } : {}),
      stepCount: 0,
    },
  });
  // A new campaign replaces whatever the person had open ("sustituida").
  await prisma.flowRun.updateMany({
    where: {
      instagramAccountId: automation.instagramAccountId,
      igUserId,
      id: { not: first.runId },
      status: { in: ["ACTIVE", "WAITING"] },
    },
    data: { status: "DONE", waitingFor: null, waitUntil: null },
  });
  await upsertLead({
    workspaceId: automation.workspaceId,
    instagramAccountId: automation.instagramAccountId,
    igUserId,
    username: input.commenterName,
    runId: first.runId,
  });
  if (input.inboundAt) {
    try {
      await scheduleRescue(first.runId, input.inboundAt);
    } catch (err) {
      console.error(`[Flows] Could not arm the rescue of run ${first.runId}:`, errText(err));
    }
  }
  if (first.after.status === "ACTIVE") {
    await getDMQueue().add(
      FLOW_STEP_JOB_NAME,
      { runId: first.runId, event: { kind: "start" } } satisfies FlowStepJob,
      { jobId: flowStepJobId(first.runId, 0, "start") }
    );
  }
}

// ─── Inbound: replies and taps go to the run that is waiting ───────────────────

async function accountRowId(instagramId: string): Promise<string | null> {
  const acc = await prisma.instagramAccount.findUnique({
    where: { instagramId },
    select: { id: true },
  });
  return acc?.id ?? null;
}

/** Every inbound DM or tap keeps the 24 h window of the person's open runs fresh. */
export async function noteInbound(
  instagramAccountRowId: string,
  igUserId: string,
  at: Date
): Promise<void> {
  const where = {
    instagramAccountId: instagramAccountRowId,
    igUserId,
    status: { in: [...OPEN_STATUSES] },
    ...freshWhere(),
  };
  const runs = await prisma.flowRun.findMany({ where, select: { id: true } });
  if (!runs.length) return;
  await prisma.flowRun.updateMany({
    where: { id: { in: runs.map((r) => r.id) } },
    data: { lastInboundAt: at },
  });
  // The rescue is part of the guarantee, but never costs the person their reply.
  for (const r of runs) {
    try {
      await scheduleRescue(r.id, at);
    } catch (err) {
      console.error(`[Flows] Could not arm the rescue of run ${r.id}:`, errText(err));
    }
  }
}

function parseFlowPayload(
  payload: string
): { runId: string; nodeId: string; index: number } | null {
  if (!payload.startsWith("flow:")) return null;
  const rest = payload.slice(5);
  const first = rest.indexOf(":");
  const last = rest.lastIndexOf(":");
  if (first < 0 || last <= first) return null;
  const index = Number(rest.slice(last + 1));
  if (!Number.isInteger(index)) return null;
  return { runId: rest.slice(0, first), nodeId: rest.slice(first + 1, last), index };
}

/** Stores the inbound message once per mid; false when it was already stored. */
async function claimInbound(
  runId: string,
  mid: string,
  kind: "reply" | "tap",
  text: string
): Promise<{ id: string } | null> {
  try {
    return await prisma.flowMessage.create({
      data: { runId, direction: "IN", nodeId: `in:${mid}`, attempt: 0, kind, text },
      select: { id: true },
    });
  } catch (err) {
    if (isUniqueViolation(err)) return null;
    throw err;
  }
}

async function enqueueStep(
  runId: string,
  stepCount: number,
  ev: EngineEvent,
  kind: string,
  extra: string,
  delay?: number
): Promise<void> {
  await getDMQueue().add(
    FLOW_STEP_JOB_NAME,
    { runId, event: serializeEvent(ev) } satisfies FlowStepJob,
    { jobId: flowStepJobId(runId, stepCount, kind, extra), ...(delay ? { delay } : {}) }
  );
}

/** Runs the enqueues; if any throws, the dedupe row goes so the retry starts clean. */
async function enqueueOrUnclaim(claimedId: string | undefined, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    if (claimedId) await prisma.flowMessage.delete({ where: { id: claimedId } }).catch(() => {});
    throw err;
  }
}

/**
 * An inbound DM. If the person has a run waiting for a reply or a tap, the
 * message belongs to it (and does not fire any campaign keyword). Returns true
 * when it was routed.
 */
export async function routeInboundToRun(event: {
  instagramAccountId: string;
  senderId: string;
  messageId: string;
  text: string;
  quickReplyPayload?: string;
}): Promise<boolean> {
  const rowId = await accountRowId(event.instagramAccountId);
  if (!rowId) return false;
  const at = new Date();
  await noteInbound(rowId, event.senderId, at);

  const run = await prisma.flowRun.findFirst({
    where: {
      instagramAccountId: rowId,
      igUserId: event.senderId,
      status: "WAITING",
      waitingFor: { in: ["reply", "tap"] },
      ...freshWhere(),
    },
    orderBy: { createdAt: "desc" },
    include: { automation: { select: { keywords: true, wholeWordMatch: true, matchAnyWord: true } } },
  });
  if (!run) return false;

  const claimed = await claimInbound(run.id, event.messageId, "reply", event.text);
  if (!claimed) return true; // Meta retried the webhook: already handled

  let quickReplyIndex: number | undefined;
  const qr = event.quickReplyPayload ? parseFlowPayload(event.quickReplyPayload) : null;
  if (qr && qr.runId === run.id && qr.nodeId === run.currentNodeId) quickReplyIndex = qr.index;

  const a = run.automation;
  await enqueueOrUnclaim(claimed.id, async () => {
    // Only questions and AI blocks wait for a "reply"; only the AI waits for the person to finish.
    const atAi =
      run.waitingFor === "reply" &&
      (await loadFlowVersion(run.flowVersionId))?.graph.nodes[run.currentNodeId]?.type === "ai";
    await enqueueStep(
      run.id,
      run.stepCount,
      {
        kind: "reply",
        text: event.text,
        mid: event.messageId,
        ...(quickReplyIndex !== undefined ? { quickReplyIndex } : {}),
        nodeId: run.currentNodeId,
        at,
      },
      "reply",
      event.messageId,
      atAi ? AI_REPLY_QUIET_MS : undefined
    );
    // Asking for the campaign's keyword again means "send me the resource".
    if (!a.matchAnyWord && matchKeywords(event.text, a.keywords, a.wholeWordMatch).matched) {
      await enqueueStep(run.id, run.stepCount, { kind: "resourceRequest", at }, "resourceRequest", event.messageId);
    }
  });
  return true;
}

/** A `flow:<runId>:<nodeId>:<i>` button tap. */
export async function routeFlowTap(event: {
  instagramAccountId: string;
  userId: string;
  payload: string;
  mid?: string;
}): Promise<boolean> {
  const parsed = parseFlowPayload(event.payload);
  if (!parsed) return false;
  const rowId = await accountRowId(event.instagramAccountId);
  if (!rowId) return true;
  const at = new Date();
  await noteInbound(rowId, event.userId, at);

  const run = await prisma.flowRun.findFirst({
    where: { id: parsed.runId, instagramAccountId: rowId, igUserId: event.userId },
    select: { id: true, stepCount: true },
  });
  if (!run) return true;

  let claimedId: string | undefined;
  if (event.mid) {
    const claimed = await claimInbound(run.id, event.mid, "tap", event.payload);
    if (!claimed) return true;
    claimedId = claimed.id;
  }
  await enqueueOrUnclaim(claimedId, () =>
    enqueueStep(
      run.id,
      run.stepCount,
      { kind: "tap", choiceIndex: parsed.index, nodeId: parsed.nodeId, at },
      "tap",
      `${parsed.nodeId}:${parsed.index}`
    )
  );
  return true;
}

/**
 * A DM that fires a graph campaign's keyword: the person wrote to us, so the
 * first block goes out as a direct message through the runtime.
 */
export async function startRunFromMessage(input: {
  automation: {
    id: string;
    workspaceId: string;
    instagramAccountId: string;
    instagramAccount: { instagramId: string; accessToken: string | null };
  };
  flow: LoadedFlow;
  igUserId: string;
  commenterName: string | null;
  at: Date;
}): Promise<void> {
  const { automation, flow, igUserId, commenterName, at } = input;
  if (!automation.instagramAccount.accessToken) throw new Error("No Instagram access token available");
  const token = decryptToken(automation.instagramAccount.accessToken);
  const igId = automation.instagramAccount.instagramId;
  const follows = firstBlockNeedsFollowCheck(flow.graph)
    ? await getUserFollowStatus(token, igUserId)
    : null;
  const first = await startRunFromComment({ automation, flow, igUserId, commenterName, follows });
  if ("error" in first) throw new Error(first.error);
  const res = first.buttons.length
    ? await sendDirectMessageWithButtons(token, igId, igUserId, first.text, first.buttons)
    : await sendDirectMessage(token, igId, igUserId, first.text);
  await recordFirstSend(first, {
    automation,
    igUserId,
    commenterName,
    mid: res?.message_id,
    inboundAt: at,
  });
}
