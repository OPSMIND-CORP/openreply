/**
 * BullMQ Queue Client
 *
 * Provides the DM processing queue and Redis connection for BullMQ.
 */

import { Queue } from "bullmq";
import Redis from "ioredis";

let connection: Redis | null = null;

export function getRedisConnection(): Redis {
  if (!connection) {
    connection = new Redis(process.env.REDIS_URL!, {
      maxRetriesPerRequest: null, // Required by BullMQ
    });
  }
  return connection;
}

// ─── DM Queue ───────────────────────────────────────────────────────────────────

export type CommentSource = "WEBHOOK" | "POLLING";

export interface ProcessCommentJob {
  instagramAccountId: string;
  commentId: string;
  commentText: string;
  commenterId: string;
  commenterName?: string;
  mediaId: string;
  // Set when the comment came from an ad: the organic post the ad was made
  // from. Campaigns are bound to that post, so both ids have to be matched.
  originalMediaId?: string;
  requeueAttempt?: number;
  // When the comment first reached the worker (ms). Carried across deferrals so
  // fresh comments can jump the line and stale ones stop before Meta's 7 days.
  firstSeenAt?: number;
  // Times the comment waited for the account's next send slot (pacing).
  paceWaits?: number;
  // Which path enqueued this comment. Recorded in the shared ProcessedComment
  // dedup store so the reconciler can tell webhook- from polling-caught comments.
  source?: CommentSource;
}

// Delivered when a user taps an opening DM's button — carries the reveal target.
export interface ProcessPostbackJob {
  instagramAccountId: string;
  userId: string;
  payload: string;
  mid?: string;
  fallback?: boolean;
}

// Scheduled after the link is delivered, to send the appreciation follow-up.
// Enqueued with a delay (followUpDelayMinutes) so it can fire later, not just
// immediately.
export interface ProcessFollowUpJob {
  instagramAccountId: string;
  userId: string;
  automationId: string;
  commenterName?: string | null;
  // Flow version the person started with; absent on jobs queued before flows.
  flowVersionId?: string;
}

// An inbound DM from a user. Campaigns with `dmTriggerEnabled` whose keywords
// match the text reply to the sender.
export interface ProcessMessageJob {
  instagramAccountId: string;
  messageId: string;
  messageText: string;
  senderId: string;
  // Set when the text is a tap on one of the flow's quick replies.
  quickReplyPayload?: string;
}

// One step of a flow run (conversation engine). Dates travel as ISO strings.
export type FlowStepEventJob =
  | { kind: "start" }
  | { kind: "reply"; text: string; quickReplyIndex?: number; nodeId?: string; mid?: string; at: string }
  | { kind: "tap"; choiceIndex: number; nodeId: string; at: string }
  | { kind: "timer"; nodeId: string; token: number }
  | { kind: "resourceRequest"; at: string }
  | { kind: "resume" };

export interface FlowStepJob {
  runId: string;
  event: FlowStepEventJob;
  // Times this step was put back because the run (or the AI slots) was busy.
  deferrals?: number;
}

// Rescue: ~23 h after the person's last message, deliver the promised resource.
export interface FlowRescueJob {
  runId: string;
  deferrals?: number;
}

// A message the connected account sent (an echo): Manuel writing by hand, or ours.
export interface FlowEchoJob {
  instagramAccountId: string;
  recipientId: string;
  mid: string;
  appId?: string;
}

export type DmQueueJob =
  | ProcessCommentJob
  | ProcessPostbackJob
  | ProcessFollowUpJob
  | ProcessMessageJob
  | FlowStepJob
  | FlowRescueJob
  | FlowEchoJob;

export const POSTBACK_JOB_NAME = "process-postback";
export const FOLLOWUP_JOB_NAME = "process-followup";
export const MESSAGE_JOB_NAME = "process-message";
export const FLOW_STEP_JOB_NAME = "flow-step";
export const FLOW_RESCUE_JOB_NAME = "flow-rescue";
export const FLOW_ECHO_JOB_NAME = "flow-echo";

/** One delayed rescue job per run (BullMQ forbids ":" in ids). */
export function flowRescueJobId(runId: string): string {
  return `flowrescue_${runId}`;
}

export function flowEchoJobId(instagramAccountId: string, mid: string): string {
  return `flowecho_${instagramAccountId}_${Buffer.from(mid).toString("base64url")}`;
}

/**
 * Deterministic id for a flow step. BullMQ forbids ":" in ids, so anything
 * free-form (mids, node ids) goes in as base64url, which is injective.
 */
export function flowStepJobId(
  runId: string,
  stepCount: number,
  kind: string,
  extra?: string
): string {
  const tail = extra ? `_${Buffer.from(extra).toString("base64url")}` : "";
  return `flowstep_${runId}_${stepCount}_${kind}${tail}`;
}

let dmQueue: Queue<DmQueueJob> | null = null;

export function getDMQueue(): Queue<DmQueueJob> {
  if (!dmQueue) {
    dmQueue = new Queue<DmQueueJob>("dm-processing", {
      connection: getRedisConnection(),
      defaultJobOptions: {
        removeOnComplete: { count: 1000 }, // Keep last 1000 completed jobs
        // Clear failed jobs shortly after they exhaust retries. Job ids are
        // deterministic (comment_<acct>_<id>), so a retained failed job would
        // block the polling reconciler from ever retrying that comment. Clearing
        // them lets a later sweep re-enqueue and try again once a transient
        // failure (e.g. an Instagram rate-limit window) has passed. Failure
        // detail is still preserved in DmLog.
        removeOnFail: { age: 300, count: 2000 },
        attempts: 3,
        backoff: {
          type: "custom",
        },
      },
    });
  }
  return dmQueue;
}
