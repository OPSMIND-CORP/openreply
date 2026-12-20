import { Worker, type Job } from "bullmq";
import { legacyTrackedLinks } from "@/lib/flows/links";
import {
  getDMQueue,
  getRedisConnection,
  FLOW_ECHO_JOB_NAME,
  FLOW_RESCUE_JOB_NAME,
  FLOW_STEP_JOB_NAME,
  MESSAGE_JOB_NAME,
  POSTBACK_JOB_NAME,
  FOLLOWUP_JOB_NAME,
  type DmQueueJob,
  type FlowEchoJob,
  type FlowRescueJob,
  type FlowStepJob,
  type ProcessCommentJob,
  type ProcessMessageJob,
  type ProcessPostbackJob,
  type ProcessFollowUpJob,
} from "./client";
import { prisma } from "@/lib/db/client";
import {
  MetaApiError,
  RateLimitError,
  getUserFollowStatus,
  sendCommentReply,
  sendDirectMessage,
  sendDirectMessageWithButton,
  sendPrivateReply,
  sendPrivateReplyWithButton,
  sendPrivateReplyWithButtons,
  sendPrivateReplyWithLinkButton,
} from "@/lib/meta/client";
import { decryptToken } from "@/lib/meta/oauth";
import { matchKeywords } from "@/lib/utils/keyword-matcher";
import {
  DM_FRESH_WINDOW_MS,
  DM_MIN_INTERVAL_MS,
  MAX_REQUEUE_ATTEMPTS,
  META_COOLDOWN_MS,
  claimPaceSlot,
  clearMetaThrottles,
  notePaceSuccess,
  slowDownPace,
  metaCooldownRemaining,
  publicReplyCooldownRemaining,
  reserveDMSlot,
  startMetaCooldown,
  startPublicReplyCooldown,
} from "@/lib/utils/rate-limiter";
import {
  releaseWorkspaceDMReservation,
  reserveWorkspaceDMSend,
} from "@/lib/billing/usage";
import { recordWorkerAlert } from "@/lib/ops/worker-health";
import {
  renderMessageWithTracking,
  renderMessageWithoutLink,
} from "@/lib/tracking/message";
import {
  entryPlan,
  followUpPlan,
  needsFollowCheck,
  postbackPlan,
  publicReplyPool,
} from "@/lib/flows/walk";
import {
  findOpenRun,
  loadActiveFlow,
  loadFlowVersion,
  recordRunStep,
  type LoadedFlow,
} from "@/lib/flows/store";

import {
  buildInlineLinkFallback,
  buildLinkButtons,
  isTemplateRejection,
  sendRevealDirectMessage,
} from "@/lib/flows/reveal";

import {
  firstBlockNeedsFollowCheck,
  handleFlowEcho,
  handleFlowRescue,
  handleFlowStep,
  hasOpenFlowRun,
  noteInbound,
  recordFirstSend,
  routeFlowTap,
  routeInboundToRun,
  startRunFromComment,
  startRunFromMessage,
  type FirstSend,
} from "@/lib/flows/runtime";

const BACKOFF_DELAYS = [5 * 60 * 1000, 15 * 60 * 1000, 45 * 60 * 1000];

/**
 * Push a comment's DM back while Instagram throttles the account, instead of
 * burning the job's 3 attempts and leaving it FAILED. Returns false once the
 * comment has been pushed back MAX_REQUEUE_ATTEMPTS times (the caller then
 * records the failure). A few minutes of jitter stop every deferred comment
 * from retrying at the same instant.
 */
async function deferComment(
  job: Job<ProcessCommentJob>,
  automationId: string,
  commentId: string,
  matchedKeyword: string | null,
  delayMs: number,
  reason: string
): Promise<boolean> {
  const attempt = job.data.requeueAttempt ?? 0;
  if (attempt >= MAX_REQUEUE_ATTEMPTS) return false;
  await prisma.dmLog.update({
    where: { automationId_commentId: { automationId, commentId } },
    data: { status: "PENDING", matchedKeyword, errorMessage: reason },
  });
  await getDMQueue().add(
    "process-comment",
    {
      ...job.data,
      firstSeenAt: job.data.firstSeenAt ?? job.timestamp,
      requeueAttempt: attempt + 1,
    },
    {
      delay: delayMs + Math.floor(Math.random() * 5 * 60 * 1000),
      jobId: `comment_${job.data.instagramAccountId}_${commentId}_retry_${attempt + 1}`,
    }
  );
  return true;
}

// Instagram accepts a private reply up to 7 days after the comment; stop a bit
// before so the last attempt is not wasted on an expired comment.
const PRIVATE_REPLY_MAX_AGE_MS = 6.5 * 24 * 60 * 60 * 1000;

/**
 * The account's next send slot is taken: wait for it. Fresh comments come back
 * right after the slot frees up (with a little jitter so they don't collide);
 * older ones and the requeued backlog come back later, so whoever commented a
 * minute ago is served first. Waiting never counts as a failed attempt.
 */
async function deferForPace(
  job: Job<ProcessCommentJob>,
  waitMs: number,
  fresh: boolean
): Promise<boolean> {
  const firstSeenAt = job.data.firstSeenAt ?? job.timestamp;
  if (Date.now() - firstSeenAt > PRIVATE_REPLY_MAX_AGE_MS) return false;
  const waits = (job.data.paceWaits ?? 0) + 1;
  const jitter = fresh
    ? Math.floor(Math.random() * Math.max(DM_MIN_INTERVAL_MS, 5000))
    : 2 * 60 * 1000 + Math.floor(Math.random() * 8 * 60 * 1000);
  await getDMQueue().add(
    "process-comment",
    { ...job.data, firstSeenAt, paceWaits: waits },
    {
      delay: waitMs + jitter,
      jobId: `comment_${job.data.instagramAccountId}_${job.data.commentId}_r${job.data.requeueAttempt ?? 0}_pace_${waits}`,
    }
  );
  return true;
}

/** Run status after a successful send: waiting for a tap or the follow-up, else done. */
function runStatusAfter(
  plan: { kind: "opening" | "followPrompt" | "links" },
  flow: LoadedFlow
): "WAITING" | "DONE" {
  if (plan.kind !== "links") return "WAITING";
  return followUpPlan(flow.graph) ? "WAITING" : "DONE";
}

/** The flow version a person started with, else the campaign's current one. */
async function loadFlowForPerson(
  automation: Parameters<typeof loadActiveFlow>[0],
  userId: string
): Promise<LoadedFlow> {
  const openRun = await findOpenRun(automation.id, userId);
  if (openRun) {
    const pinned = await loadFlowVersion(openRun.flowVersionId);
    if (pinned) return pinned;
  }
  return loadActiveFlow(automation);
}

function formatError(error: unknown): string {
  if (error instanceof MetaApiError) {
    return `Meta API Error ${error.code}: ${error.message}`;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return "Unknown error";
}

async function processComment(job: Job<ProcessCommentJob>): Promise<void> {
  const {
    instagramAccountId,
    commentId,
    commentText,
    commenterId,
    commenterName,
    mediaId,
    originalMediaId,
  } = job.data;
  const requeueAttempt = job.data.requeueAttempt ?? 0;

  const automations = await prisma.automation.findMany({
    where: {
      // Match campaigns bound to this specific post, plus any-post campaigns.
      // A comment left on an ad carries the ad's own media id, while the
      // campaign is bound to the post the ad was created from, so both ids
      // have to be considered or the comment is dropped without a trace.
      OR: [
        { postId: mediaId },
        ...(originalMediaId ? [{ postId: originalMediaId }] : []),
        { matchAnyPost: true },
      ],
      isActive: true,
      instagramAccount: {
        instagramId: instagramAccountId,
      },
    },
    include: {
      instagramAccount: true,
      workspace: true,
      trackedLinks: {
        select: {
          id: true,
          slug: true,
          label: true,
          destinationUrl: true,
        },
        orderBy: { createdAt: "asc" },
      },
    },
    orderBy: { createdAt: "asc" },
  });

  for (const automation of automations) {
    // "Any word" campaigns fire on every comment; otherwise require a keyword hit.
    const matchResult = automation.matchAnyWord
      ? { matched: true, matchedKeyword: null }
      : matchKeywords(
          commentText,
          automation.keywords,
          automation.wholeWordMatch
        );

    if (!matchResult.matched) {
      continue;
    }

    // What to send comes from the campaign's flow (see lib/flows). Loaded
    // before any pacing or usage logic so it adds nothing between claiming
    // the send slot and sending. Never throws.
    const flow = await loadActiveFlow(automation);
    if (automation.activeFlowVersionId) {
      automation.trackedLinks = legacyTrackedLinks(automation.trackedLinks, flow.graph);
    }

    const existingLog = await prisma.dmLog.findUnique({
      where: {
        automationId_commentId: {
          automationId: automation.id,
          commentId,
        },
      },
    });

    const alreadyDmd = existingLog?.status === "SENT";
    const alreadyPublicReplied = Boolean(existingLog?.publicReplySentAt);
    const needsDm = !alreadyDmd;

    // Skip only when there is genuinely nothing left to do. A comment whose DM
    // already sent but whose public reply never posted (e.g. it hit a rate
    // limit) must still come back so the public reply can be retried.
    if (existingLog?.status === "SKIPPED_PLAN_LIMIT") continue;
    if (alreadyDmd && (alreadyPublicReplied || !automation.publicReplyEnabled)) {
      continue;
    }

    if (!automation.instagramAccount.accessToken) {
      await prisma.dmLog.upsert({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId,
          },
        },
        create: {
          workspaceId: automation.workspaceId,
          automationId: automation.id,
          instagramAccountId: automation.instagramAccountId,
          commenterId,
          commenterName,
          commentText,
          commentId,
          matchedKeyword: matchResult.matchedKeyword,
          status: "FAILED",
          errorMessage: "No Instagram access token available",
        },
        update: {
          status: "FAILED",
          errorMessage: "No Instagram access token available",
        },
      });
      continue;
    }

    let accessToken: string;
    try {
      accessToken = decryptToken(automation.instagramAccount.accessToken);
    } catch {
      await prisma.dmLog.upsert({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId,
          },
        },
        create: {
          workspaceId: automation.workspaceId,
          automationId: automation.id,
          instagramAccountId: automation.instagramAccountId,
          commenterId,
          commenterName,
          commentText,
          commentId,
          matchedKeyword: matchResult.matchedKeyword,
          status: "FAILED",
          errorMessage: "Failed to decrypt Instagram access token",
        },
        update: {
          status: "FAILED",
          errorMessage: "Failed to decrypt Instagram access token",
        },
      });
      continue;
    }

    // Ensure a log row exists before the public reply leg (which updates it).
    // Only (re)set PENDING when the DM will actually be attempted, so a prior
    // SENT is never clobbered while we come back just to retry the public reply.
    if (!existingLog) {
      await prisma.dmLog.create({
        data: {
          workspaceId: automation.workspaceId,
          automationId: automation.id,
          instagramAccountId: automation.instagramAccountId,
          commenterId,
          commenterName,
          commentText,
          commentId,
          matchedKeyword: matchResult.matchedKeyword,
          status: "PENDING",
          attempts: job.attemptsMade + 1,
        },
      });
    } else if (needsDm) {
      await prisma.dmLog.update({
        where: {
          automationId_commentId: { automationId: automation.id, commentId },
        },
        data: {
          status: "PENDING",
          attempts: job.attemptsMade + 1,
          matchedKeyword: matchResult.matchedKeyword,
          errorMessage: null,
        },
      });
    }

    // Public reply leg. It goes out in the same pass as the DM — right after it
    // is sent, or after it fails for good (e.g. a non-follower whose messaging
    // is restricted) — never while the DM is still waiting in the queue: a
    // public "check your DMs" hours before the DM arrives only confuses people,
    // and a backlog of hundreds would fire it in one burst.
    // Idempotent across retries via publicReplySentAt.
    const replyPool = publicReplyPool(flow.graph);
    // While Meta rejects public replies for the app's request limit, every new
    // attempt only burns more of that budget (shared with the DMs): skip them
    // until the pause ends. A skipped public reply is retried on a later pass
    // only if the comment still needs one; the DM is what matters.
    // Same while Instagram is throttling the account's DMs: every queued
    // comment passes through here on each deferral, and a burst of public
    // replies for a backlog of hundreds only drains the shared budget.
    // A comment Instagram reports as gone (deleted / hidden) never comes back:
    // don't keep retrying its public reply.
    const commentGone = /does not exist/i.test(existingLog?.publicReplyError ?? "");
    const postPublicReply = async (): Promise<void> => {
      if (
        automation.publicReplyEnabled &&
        replyPool.length > 0 &&
        !existingLog?.publicReplySentAt &&
        !commentGone &&
        (await publicReplyCooldownRemaining(instagramAccountId)) === 0 &&
        (await metaCooldownRemaining(instagramAccountId)) === 0
      ) {
        try {
          const chosen = replyPool[Math.floor(Math.random() * replyPool.length)];
          const publicReply = renderMessageWithTracking({
            message: chosen,
            commenterName,
            trackedLinks: automation.trackedLinks,
          });
          await sendCommentReply(accessToken, commentId, publicReply);
          await prisma.dmLog.update({
            where: {
              automationId_commentId: { automationId: automation.id, commentId },
            },
            data: { publicReplySentAt: new Date(), publicReplyError: null },
          });
        } catch (error) {
          if (error instanceof RateLimitError) {
            await startPublicReplyCooldown(instagramAccountId);
          }
          console.error(
            "[DM Worker] Public comment reply failed:",
            formatError(error)
          );
          await prisma.dmLog
            .update({
              where: {
                automationId_commentId: { automationId: automation.id, commentId },
              },
              data: { publicReplyError: formatError(error) },
            })
            .catch(() => {});
        }
      }
    };

    // DM already sent on an earlier pass; only the public reply may be left.
    // Don't re-send the DM.
    if (!needsDm) {
      await postPublicReply();
      continue;
    }

    // Campaigns with their own graph: someone who already has a conversation
    // open here is not restarted and gets no second private reply; only the
    // public reply goes out.
    const isGraph = Boolean(automation.activeFlowVersionId);
    if (isGraph && (await hasOpenFlowRun(automation.id, commenterId))) {
      await prisma.dmLog.update({
        where: {
          automationId_commentId: { automationId: automation.id, commentId },
        },
        data: {
          status: "SKIPPED_DEDUP",
          matchedKeyword: matchResult.matchedKeyword,
          errorMessage: "Repeated comment: the conversation is still open",
        },
      });
      await postPublicReply();
      continue;
    }

    // Meta allows exactly ONE private reply per comment, ever — across every
    // campaign. When several campaigns match the same comment (duplicated
    // campaigns, or an any-post campaign overlapping a post-specific one), only
    // the first can deliver; the rest would fail with "The comment is invalid
    // for a private reply". Skip them explicitly instead of burning an API call
    // and logging a failure the user can do nothing about. The public reply
    // above still goes out per campaign — only the DM leg is deduped.
    const privateReplyUsedBy = await prisma.dmLog.findFirst({
      where: {
        commentId,
        status: "SENT",
        automationId: { not: automation.id },
      },
      select: { automation: { select: { name: true } } },
    });
    if (privateReplyUsedBy) {
      await prisma.dmLog.update({
        where: {
          automationId_commentId: { automationId: automation.id, commentId },
        },
        data: {
          status: "SKIPPED_DEDUP",
          matchedKeyword: matchResult.matchedKeyword,
          errorMessage: `Another campaign (${privateReplyUsedBy.automation?.name ?? "unknown"}) already sent the one private reply Instagram allows for this comment`,
        },
      });
      await postPublicReply();
      continue;
    }

    // Instagram is throttling this account right now: don't add to the pile.
    const cooldownMs = await metaCooldownRemaining(instagramAccountId);
    if (cooldownMs > 0) {
      const deferred = await deferComment(
        job,
        automation.id,
        commentId,
        matchResult.matchedKeyword,
        cooldownMs,
        "Instagram rate limit; retry scheduled"
      );
      if (!deferred) {
        await prisma.dmLog.update({
          where: { automationId_commentId: { automationId: automation.id, commentId } },
          data: {
            status: "FAILED",
            matchedKeyword: matchResult.matchedKeyword,
            errorMessage: "Instagram rate limit persisted; gave up after the maximum retries",
          },
        });
      }
      continue;
    }

    // Steady pace per account (IG_DM_MIN_INTERVAL_SECONDS): bursts are what
    // trigger Meta's 613, and each 613 stops the account for minutes.
    const paceWaitMs = await claimPaceSlot(instagramAccountId);
    if (paceWaitMs > 0) {
      const firstSeenAt = job.data.firstSeenAt ?? job.timestamp;
      const fresh =
        requeueAttempt === 0 &&
        !String(job.id ?? "").includes("resend") &&
        Date.now() - firstSeenAt < DM_FRESH_WINDOW_MS;
      if (await deferForPace(job, paceWaitMs, fresh)) {
        await prisma.dmLog.update({
          where: { automationId_commentId: { automationId: automation.id, commentId } },
          data: {
            status: "PENDING",
            matchedKeyword: matchResult.matchedKeyword,
            errorMessage: fresh
              ? "Waiting for the next send slot"
              : "Queued behind newer comments; will send when there is room",
          },
        });
      } else {
        await prisma.dmLog.update({
          where: { automationId_commentId: { automationId: automation.id, commentId } },
          data: {
            status: "FAILED",
            matchedKeyword: matchResult.matchedKeyword,
            errorMessage: "Instagram only allows a private reply within 7 days of the comment",
          },
        });
      }
      continue;
    }

    const usage = await reserveWorkspaceDMSend(automation.workspaceId);
    if (!usage.allowed) {
      await prisma.dmLog.update({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId,
          },
        },
        data: {
          status: "SKIPPED_PLAN_LIMIT",
          matchedKeyword: matchResult.matchedKeyword,
          errorMessage: `Monthly DM limit reached (${usage.limit})`,
        },
      });
      continue;
    }

    let rateLimit;
    try {
      rateLimit = await reserveDMSlot(instagramAccountId, requeueAttempt);
    } catch (error) {
      await releaseWorkspaceDMReservation(
        automation.workspaceId,
        usage.periodStart
      );
      await prisma.dmLog.update({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId,
          },
        },
        data: {
          status: "FAILED",
          attempts: job.attemptsMade + 1,
          errorMessage: formatError(error),
        },
      });
      throw error;
    }

    if (!rateLimit.allowed) {
      await releaseWorkspaceDMReservation(
        automation.workspaceId,
        usage.periodStart
      );

      if (rateLimit.shouldSkip) {
        await prisma.dmLog.update({
          where: {
            automationId_commentId: {
              automationId: automation.id,
              commentId,
            },
          },
          data: {
            status: "SKIPPED_RATE_LIMIT",
            matchedKeyword: matchResult.matchedKeyword,
            errorMessage: "Hourly Instagram DM rate limit reached",
          },
        });
        continue;
      }

      if (rateLimit.shouldRequeue) {
        await prisma.dmLog.update({
          where: {
            automationId_commentId: {
              automationId: automation.id,
              commentId,
            },
          },
          data: {
            status: "PENDING",
            matchedKeyword: matchResult.matchedKeyword,
            errorMessage: "Hourly rate limit hit; retry scheduled",
          },
        });

        await getDMQueue().add(
          "process-comment",
          {
            ...job.data,
            firstSeenAt: job.data.firstSeenAt ?? job.timestamp,
            requeueAttempt: requeueAttempt + 1,
          },
          {
            delay: rateLimit.requeueDelayMs,
            jobId: `comment_${instagramAccountId}_${commentId}_retry_${requeueAttempt + 1}`,
          }
        );
        continue;
      }
    }

    // With an opening DM, the private reply is a button message; tapping it
    // fires a postback that delivers the reveal (see processPostback). Without
    // one, we send the reveal text directly as today.
    //
    // Follow-gating: the link is revealed only after a follow. When an opening
    // DM is enabled it comes FIRST, and its button routes into the follow check
    // (opening DM → follow gate → link). Without an opening DM, we check follow
    // status at comment time: confirmed followers get the link now, everyone
    // else gets the "follow me first" prompt (re-verified on tap).
    let follows: boolean | null = null;
    if (
      isGraph
        ? firstBlockNeedsFollowCheck(flow.graph)
        : needsFollowCheck(flow.graph, "comment")
    ) {
      follows = await getUserFollowStatus(accessToken, commenterId);
    }
    const plan = isGraph
      ? null
      : entryPlan(flow.graph, automation.id, "comment", follows);

    try {
      let graphFirst: FirstSend | null = null;
      let graphMid: string | undefined;
      if (isGraph) {
        const started = await startRunFromComment({
          automation,
          flow,
          igUserId: commenterId,
          commenterName: commenterName ?? null,
          follows,
        });
        if ("error" in started) throw new Error(started.error);
        graphFirst = started;
        const reply = started.buttons.length
          ? await sendPrivateReplyWithButtons(
              accessToken,
              automation.instagramAccount.instagramId,
              commentId,
              started.text,
              started.buttons
            )
          : await sendPrivateReply(
              accessToken,
              automation.instagramAccount.instagramId,
              commentId,
              started.text
            );
        graphMid = reply?.message_id;
      } else if (plan?.kind === "opening") {
        const openingText = renderMessageWithTracking({
          message: plan.text,
          commenterName,
          trackedLinks: [],
        });
        await sendPrivateReplyWithButton(
          accessToken,
          automation.instagramAccount.instagramId,
          commentId,
          openingText,
          plan.buttonLabel,
          plan.payload
        );
      } else if (plan?.kind === "followPrompt") {
        const promptText = renderMessageWithoutLink({
          message: plan.text,
          commenterName,
        });
        await sendPrivateReplyWithButton(
          accessToken,
          automation.instagramAccount.instagramId,
          commentId,
          promptText,
          plan.buttonLabel,
          plan.payload
        );
      } else if (plan && automation.trackedLinks.length > 0) {
        // Try button template first; if Meta rejects it, fall back to inline links.
        const bodyText =
          renderMessageWithoutLink({
            message: plan.text,
            commenterName,
          }) || "Aquí tienes el enlace:";
        const buttons = buildLinkButtons(
          automation.trackedLinks,
          plan.linkButtonLabel
        );

        try {
          await sendPrivateReplyWithLinkButton(
            accessToken,
            automation.instagramAccount.instagramId,
            commentId,
            bodyText,
            buttons
          );
        } catch (buttonError) {
          // Only a template rejection is worth retrying as text. Anything else
          // (closed window, comment already replied to) fails the same way and
          // would replace the real error with a misleading one.
          if (!isTemplateRejection(buttonError)) throw buttonError;

          console.log(
            "[DM Worker] Button template rejected, falling back to inline link:",
            formatError(buttonError)
          );
          const fallbackMessage = buildInlineLinkFallback(
            plan.text,
            commenterName,
            automation.trackedLinks,
            bodyText
          );
          try {
            await sendPrivateReply(
              accessToken,
              automation.instagramAccount.instagramId,
              commentId,
              fallbackMessage
            );
          } catch {
            // The first attempt consumed the comment's single private reply, so
            // this one reports "invalid for a private reply" no matter what the
            // underlying problem was. Surface the original rejection instead.
            throw buttonError;
          }
        }
      } else if (plan) {
        const dmMessage = renderMessageWithTracking({
          message: plan.text,
          commenterName,
          trackedLinks: automation.trackedLinks,
        });
        await sendPrivateReply(
          accessToken,
          automation.instagramAccount.instagramId,
          commentId,
          dmMessage
        );
      }

      await prisma.dmLog.update({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId,
          },
        },
        data: {
          status: "SENT",
          dmSentAt: new Date(),
          errorMessage: null,
        },
      });
      await clearMetaThrottles(instagramAccountId).catch(() => {});
      await postPublicReply();
      const faster = await notePaceSuccess(instagramAccountId).catch(() => 0);
      if (faster > 0) {
        console.log(
          `[DM Worker] ${instagramAccountId} calm for a while; pace now 1 DM / ${Math.round(faster / 1000)} s`
        );
      }
      if (graphFirst) {
        await recordFirstSend(graphFirst, {
          automation,
          igUserId: commenterId,
          commenterName: commenterName ?? null,
          mid: graphMid,
        });
      } else if (plan) {
        await recordRunStep({
          workspaceId: automation.workspaceId,
          automationId: automation.id,
          instagramAccountId: automation.instagramAccountId,
          igUserId: commenterId,
          flowVersionId: flow.versionId,
          nodeId: plan.nodeId,
          status: runStatusAfter(plan, flow),
          entry: true,
        });
      }
    } catch (error) {
      await releaseWorkspaceDMReservation(
        automation.workspaceId,
        usage.periodStart
      );

      // Throttled by Instagram (613 & co.): pause the whole account and retry
      // this comment later. A throttle never consumes the comment's private
      // reply, so it can still be delivered (Instagram allows 7 days).
      if (error instanceof RateLimitError) {
        const pauseMs =
          (await startMetaCooldown(instagramAccountId)) || META_COOLDOWN_MS;
        // Only the first throttle in a row says the pace was too fast. The
        // later ones are single probes into a block that is still on, so they
        // say nothing about the pace and must not keep slowing it down.
        const firstInRow = pauseMs <= META_COOLDOWN_MS;
        const slower = firstInRow
          ? await slowDownPace(instagramAccountId).catch(() => 0)
          : 0;
        console.log(
          `[DM Worker] Instagram throttled ${instagramAccountId}; pausing DMs ${Math.round(pauseMs / 60000)} min${slower ? `, then 1 DM / ${Math.round(slower / 1000)} s` : ""}:`,
          formatError(error)
        );
        if (
          await deferComment(
            job,
            automation.id,
            commentId,
            matchResult.matchedKeyword,
            pauseMs,
            `Instagram rate limit; retry scheduled (${formatError(error).slice(0, 120)})`
          )
        ) {
          continue;
        }
      }

      await prisma.dmLog.update({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId,
          },
        },
        data: {
          status: "FAILED",
          attempts: job.attemptsMade + 1,
          errorMessage: formatError(error),
        },
      });
      await postPublicReply();
      throw error;
    }
  }
}

/**
 * Deliver the reveal message after a user taps an opening DM's button.
 * The postback payload is `reveal:<automationId>`; the sender is the user's
 * IGSID (same id as their comment author id), which we DM directly.
 */
async function processPostback(job: Job<ProcessPostbackJob>): Promise<void> {
  const { instagramAccountId, userId, payload, fallback } = job.data;

  // Buttons of a graph conversation go straight to their run.
  if (payload.startsWith("flow:")) {
    try {
      await routeFlowTap({ instagramAccountId, userId, payload, mid: job.data.mid });
    } catch (err) {
      console.error("[Flows] Could not route the tap:", formatError(err));
    }
    return;
  }
  // Any other tap still counts as the person being active (24 h window).
  await touchInbound(instagramAccountId, userId);

  const isFollowCheck = payload.startsWith("followcheck:");
  if (!isFollowCheck && !payload.startsWith("reveal:")) return;
  const automationId = payload.slice(
    isFollowCheck ? "followcheck:".length : "reveal:".length
  );

  const automation = await prisma.automation.findFirst({
    where: { id: automationId, isActive: true },
    include: {
      instagramAccount: true,
      workspace: true,
      trackedLinks: {
        select: { id: true, slug: true, label: true, destinationUrl: true },
        orderBy: { createdAt: "asc" },
      },
    },
  });

  if (
    !automation ||
    automation.instagramAccount.instagramId !== instagramAccountId ||
    !automation.instagramAccount.accessToken
  ) {
    return;
  }

  // Duplicate sends are enabled: every button tap re-sends the reveal
  // instead of only firing once per person.
  const dedupeId = `reveal:${userId}`;

  if (fallback) {
    const existingReveal = await prisma.dmLog.findUnique({
      where: {
        automationId_commentId: {
          automationId: automation.id,
          commentId: dedupeId,
        },
      },
    });
    if (existingReveal?.status === "SENT") return;
  }

  // Personalize {username} from the opening DM log for this user, if present.
  const openingLog = await prisma.dmLog.findFirst({
    where: { automationId: automation.id, commenterId: userId },
    select: { commenterName: true },
  });
  const commenterName = openingLog?.commenterName ?? null;

  let accessToken: string;
  try {
    accessToken = decryptToken(automation.instagramAccount.accessToken);
  } catch {
    return;
  }

  // The person keeps the flow version they started with, even if the campaign
  // was edited since; a tap with no open run uses the current version.
  const flow = await loadFlowForPerson(automation, userId);

  // Follow-gate: before revealing the link, verify the user follows. On a
  // `followcheck:` tap a non-follower gets the prompt again (no quota spent);
  // on a read fallback a non-follower is silently skipped — the gate must not
  // be bypassable by just reading the DM and waiting. Following, or
  // unverifiable (null), falls through and delivers the link — fail-open so a
  // real follower is never trapped. A plain reveal tap never checks.
  let follows: boolean | null = null;
  if (
    (isFollowCheck || fallback) &&
    needsFollowCheck(flow.graph, "message")
  ) {
    follows = await getUserFollowStatus(accessToken, userId);
  }
  const plan = postbackPlan(
    flow.graph,
    automation.id,
    isFollowCheck ? "followcheck" : "reveal",
    Boolean(fallback),
    follows
  );
  if (plan === "skip") return;
  if (plan.kind !== "links") {
    const promptText = renderMessageWithoutLink({
      message: plan.text,
      commenterName,
    });
    try {
      await sendDirectMessageWithButton(
        accessToken,
        automation.instagramAccount.instagramId,
        userId,
        promptText,
        plan.buttonLabel,
        plan.payload
      );
    } catch (error) {
      console.log(
        "[DM Worker] Failed to re-send follow prompt:",
        formatError(error)
      );
    }
    return;
  }

  const usage = await reserveWorkspaceDMSend(automation.workspaceId);
  if (!usage.allowed) {
    await prisma.dmLog.upsert({
      where: {
        automationId_commentId: { automationId: automation.id, commentId: dedupeId },
      },
      create: {
        workspaceId: automation.workspaceId,
        automationId: automation.id,
        instagramAccountId: automation.instagramAccountId,
        commenterId: userId,
        commenterName,
        commentText: "(button tap)",
        commentId: dedupeId,
        status: "SKIPPED_PLAN_LIMIT",
        errorMessage: `Monthly DM limit reached (${usage.limit})`,
      },
      update: { status: "SKIPPED_PLAN_LIMIT" },
    });
    return;
  }

  try {
    await sendRevealDirectMessage(
      accessToken,
      automation,
      plan.text,
      plan.linkButtonLabel,
      userId,
      commenterName,
      "postback"
    );
    // Optional appreciation follow-up: once the link has been delivered, send a
    // short thank-you. It is scheduled as its own delayed job so it can go out
    // some minutes later (followUpDelayMinutes) rather than immediately. The
    // deterministic job id dedupes repeat button taps to one follow-up per user.
    const followUp = followUpPlan(flow.graph);
    if (followUp) {
      const delayMs = Math.max(0, followUp.delayMinutes) * 60_000;
      await getDMQueue().add(
        FOLLOWUP_JOB_NAME,
        {
          instagramAccountId: automation.instagramAccount.instagramId,
          userId,
          automationId: automation.id,
          commenterName,
          ...(flow.versionId !== "unsaved" && { flowVersionId: flow.versionId }),
        },
        {
          delay: delayMs,
          jobId: `followup_${automation.id}_${userId}`,
        }
      );
    }
    await prisma.dmLog.upsert({
      where: {
        automationId_commentId: { automationId: automation.id, commentId: dedupeId },
      },
      create: {
        workspaceId: automation.workspaceId,
        automationId: automation.id,
        instagramAccountId: automation.instagramAccountId,
        commenterId: userId,
        commenterName,
        commentText: "(button tap)",
        commentId: dedupeId,
        status: "SENT",
        dmSentAt: new Date(),
      },
      update: { status: "SENT", dmSentAt: new Date(), errorMessage: null },
    });
    await recordRunStep({
      workspaceId: automation.workspaceId,
      automationId: automation.id,
      instagramAccountId: automation.instagramAccountId,
      igUserId: userId,
      flowVersionId: flow.versionId,
      nodeId: plan.nodeId,
      status: runStatusAfter(plan, flow),
    });
  } catch (error) {
    await releaseWorkspaceDMReservation(automation.workspaceId, usage.periodStart);

    // The read fallback is speculative: it only runs when the user read the
    // opening DM and never tapped the button, which means they never messaged
    // us, which means the 24-hour window is closed and Meta rejects the send
    // ("outside of allowed window"). That is the expected outcome here, not a
    // failure the user can act on — so don't log it as FAILED and don't retry
    // it against a window that cannot reopen on its own. It still delivers in
    // the case that does work: the user replied by typing instead of tapping.
    if (fallback) {
      console.log(
        "[DM Worker] Read fallback not delivered (messaging window closed):",
        formatError(error)
      );
      return;
    }

    await prisma.dmLog.upsert({
      where: {
        automationId_commentId: { automationId: automation.id, commentId: dedupeId },
      },
      create: {
        workspaceId: automation.workspaceId,
        automationId: automation.id,
        instagramAccountId: automation.instagramAccountId,
        commenterId: userId,
        commenterName,
        commentText: "(button tap)",
        commentId: dedupeId,
        status: "FAILED",
        errorMessage: formatError(error),
      },
      update: { status: "FAILED", errorMessage: formatError(error) },
    });
    throw error;
  }
}

/**
 * Send the scheduled appreciation follow-up. Runs after its delay elapses.
 * Best-effort: if the message can't be delivered (e.g. the 24-hour messaging
 * window closed because the delay was long), it is logged, not retried forever.
 */
async function processFollowUp(job: Job<ProcessFollowUpJob>): Promise<void> {
  const { instagramAccountId, userId, automationId, commenterName, flowVersionId } =
    job.data;

  const automation = await prisma.automation.findFirst({
    where: { id: automationId, isActive: true },
    include: { instagramAccount: true },
  });

  if (
    !automation ||
    !automation.followUpEnabled ||
    !automation.followUpMessage?.trim() ||
    automation.instagramAccount.instagramId !== instagramAccountId ||
    !automation.instagramAccount.accessToken
  ) {
    return;
  }

  let accessToken: string;
  try {
    accessToken = decryptToken(automation.instagramAccount.accessToken);
  } catch {
    return;
  }

  // The text comes from the flow version the person started with; jobs queued
  // before flows existed carry none and use the current version. The live
  // checks above still apply, so disabling the follow-up stops it.
  const pinned = flowVersionId ? await loadFlowVersion(flowVersionId) : null;
  const flow = pinned ?? (await loadActiveFlow(automation));
  const followUp = followUpPlan(flow.graph);
  if (!followUp) return;

  try {
    await sendDirectMessage(
      accessToken,
      automation.instagramAccount.instagramId,
      userId,
      renderMessageWithoutLink({
        message: followUp.text,
        commenterName: commenterName ?? null,
      })
    );
    await recordRunStep({
      workspaceId: automation.workspaceId,
      automationId: automation.id,
      instagramAccountId: automation.instagramAccountId,
      igUserId: userId,
      flowVersionId: flow.versionId,
      nodeId: followUp.nodeId,
      status: "DONE",
    });
  } catch (error) {
    console.log(
      "[DM Worker] Failed to send follow-up message:",
      formatError(error)
    );
  }
}

/**
 * Reply to an inbound DM whose text matches a campaign's keywords.
 *
 * The user has messaged us, so the conversation is already open: this path
 * skips the opening DM (which exists to work around private-reply limits from
 * comments) and delivers the reveal directly, honouring the follow gate.
 * Dedup is per inbound message id, so each message triggers at most one reply.
 */
async function processMessage(job: Job<ProcessMessageJob>): Promise<void> {
  const { instagramAccountId, messageId, messageText, senderId } = job.data;

  // Someone with a conversation waiting for their answer: the message belongs
  // to it and never fires another campaign's keyword.
  // A failure here must never cost the person their keyword reply.
  try {
    if (
      await routeInboundToRun({
        instagramAccountId,
        senderId,
        messageId,
        text: messageText,
        quickReplyPayload: job.data.quickReplyPayload,
      })
    ) {
      return;
    }
  } catch (err) {
    console.error("[Flows] Could not route the DM, using the keyword path:", formatError(err));
  }

  const automations = await prisma.automation.findMany({
    where: {
      dmTriggerEnabled: true,
      isActive: true,
      instagramAccount: { instagramId: instagramAccountId },
    },
    include: {
      instagramAccount: true,
      workspace: true,
      trackedLinks: {
        select: { id: true, slug: true, label: true, destinationUrl: true },
        orderBy: { createdAt: "asc" },
      },
    },
    orderBy: { createdAt: "asc" },
  });

  const dedupeId = `dm:${messageId}`;

  // One reply per incoming message: when several campaigns share a keyword
  // (the same reel posted more than once, say), only the oldest matching one
  // answers. Otherwise the person gets the same DM once per campaign, which
  // reads as spam and spends Instagram's send budget several times over.
  let answered = false;

  for (const automation of automations) {
    if (answered) break;
    const matchResult = automation.matchAnyWord
      ? { matched: true, matchedKeyword: null }
      : matchKeywords(
          messageText,
          automation.keywords,
          automation.wholeWordMatch
        );

    if (!matchResult.matched) continue;
    answered = true;

    const existingLog = await prisma.dmLog.findUnique({
      where: {
        automationId_commentId: {
          automationId: automation.id,
          commentId: dedupeId,
        },
      },
    });

    // Already replied to this message (or deliberately skipped it) — a retry
    // of the job must not send a second DM.
    if (
      existingLog?.status === "SENT" ||
      existingLog?.status === "SKIPPED_PLAN_LIMIT"
    ) {
      continue;
    }

    const logBase = {
      workspaceId: automation.workspaceId,
      automationId: automation.id,
      instagramAccountId: automation.instagramAccountId,
      commenterId: senderId,
      commentText: messageText,
      commentId: dedupeId,
      matchedKeyword: matchResult.matchedKeyword,
    };

    if (!automation.instagramAccount.accessToken) {
      await prisma.dmLog.upsert({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId: dedupeId,
          },
        },
        create: {
          ...logBase,
          status: "FAILED",
          errorMessage: "No Instagram access token available",
        },
        update: {
          status: "FAILED",
          errorMessage: "No Instagram access token available",
        },
      });
      continue;
    }

    let accessToken: string;
    try {
      accessToken = decryptToken(automation.instagramAccount.accessToken);
    } catch {
      await prisma.dmLog.upsert({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId: dedupeId,
          },
        },
        create: {
          ...logBase,
          status: "FAILED",
          errorMessage: "Failed to decrypt Instagram access token",
        },
        update: {
          status: "FAILED",
          errorMessage: "Failed to decrypt Instagram access token",
        },
      });
      continue;
    }

    // Reuse a name captured on an earlier interaction so {username} still
    // renders — the messages webhook carries only the sender's IGSID.
    const priorLog = await prisma.dmLog.findFirst({
      where: { automationId: automation.id, commenterId: senderId },
      select: { commenterName: true },
    });
    const commenterName = priorLog?.commenterName ?? null;

    // Follow gate: anyone not confirmed as a follower gets the prompt instead of
    // the link, with the same `followcheck:` button that re-verifies on tap.
    // `null` (unverifiable) prompts too — this is first contact, exactly like a
    // comment, so it follows processComment's fail-closed rule rather than the
    // postback path's fail-open one. Fail-open is only safe after a tap, where
    // the user has already claimed to follow; here it would hand the link to
    // anyone whose status the API happens not to resolve.
    const flow = await loadActiveFlow(automation);
    if (automation.activeFlowVersionId) {
      automation.trackedLinks = legacyTrackedLinks(automation.trackedLinks, flow.graph);
    }

    // Campaigns with their own graph: the first block goes out as a DM through
    // the engine's runtime; someone with a conversation already open is not restarted.
    if (automation.activeFlowVersionId) {
      if (await hasOpenFlowRun(automation.id, senderId)) continue;
      const graphUsage = await reserveWorkspaceDMSend(automation.workspaceId);
      if (!graphUsage.allowed) {
        await prisma.dmLog.upsert({
          where: { automationId_commentId: { automationId: automation.id, commentId: dedupeId } },
          create: {
            ...logBase,
            status: "SKIPPED_PLAN_LIMIT",
            errorMessage: `Monthly DM limit reached (${graphUsage.limit})`,
          },
          update: {
            status: "SKIPPED_PLAN_LIMIT",
            errorMessage: `Monthly DM limit reached (${graphUsage.limit})`,
          },
        });
        continue;
      }
      try {
        await startRunFromMessage({
          automation,
          flow,
          igUserId: senderId,
          commenterName,
          at: new Date(),
        });
        await prisma.dmLog.upsert({
          where: { automationId_commentId: { automationId: automation.id, commentId: dedupeId } },
          create: { ...logBase, commenterName, status: "SENT", dmSentAt: new Date() },
          update: { status: "SENT", dmSentAt: new Date(), errorMessage: null },
        });
      } catch (error) {
        await releaseWorkspaceDMReservation(automation.workspaceId, graphUsage.periodStart);
        await prisma.dmLog.upsert({
          where: { automationId_commentId: { automationId: automation.id, commentId: dedupeId } },
          create: {
            ...logBase,
            commenterName,
            status: "FAILED",
            attempts: job.attemptsMade + 1,
            errorMessage: formatError(error),
          },
          update: {
            status: "FAILED",
            attempts: job.attemptsMade + 1,
            errorMessage: formatError(error),
          },
        });
        throw error;
      }
      continue;
    }

    let follows: boolean | null = null;
    if (needsFollowCheck(flow.graph, "message")) {
      follows = await getUserFollowStatus(accessToken, senderId);
    }
    const plan = entryPlan(flow.graph, automation.id, "message", follows);

    const usage = await reserveWorkspaceDMSend(automation.workspaceId);
    if (!usage.allowed) {
      await prisma.dmLog.upsert({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId: dedupeId,
          },
        },
        create: {
          ...logBase,
          status: "SKIPPED_PLAN_LIMIT",
          errorMessage: `Monthly DM limit reached (${usage.limit})`,
        },
        update: {
          status: "SKIPPED_PLAN_LIMIT",
          errorMessage: `Monthly DM limit reached (${usage.limit})`,
        },
      });
      continue;
    }

    try {
      if (plan.kind !== "links") {
        const promptText = renderMessageWithoutLink({
          message: plan.text,
          commenterName,
        });
        await sendDirectMessageWithButton(
          accessToken,
          automation.instagramAccount.instagramId,
          senderId,
          promptText,
          plan.buttonLabel,
          plan.payload
        );
      } else {
        await sendRevealDirectMessage(
          accessToken,
          automation,
          plan.text,
          plan.linkButtonLabel,
          senderId,
          commenterName,
          "message trigger"
        );

        // The link has been delivered, so the appreciation follow-up applies
        // here exactly as it does after a button tap. Not scheduled behind the
        // follow prompt — no link went out yet in that branch.
        const followUp = followUpPlan(flow.graph);
        if (followUp) {
          await getDMQueue().add(
            FOLLOWUP_JOB_NAME,
            {
              instagramAccountId: automation.instagramAccount.instagramId,
              userId: senderId,
              automationId: automation.id,
              commenterName,
              ...(flow.versionId !== "unsaved" && { flowVersionId: flow.versionId }),
            },
            {
              delay: Math.max(0, followUp.delayMinutes) * 60_000,
              jobId: `followup_${automation.id}_${senderId}`,
            }
          );
        }
      }

      await prisma.dmLog.upsert({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId: dedupeId,
          },
        },
        create: {
          ...logBase,
          commenterName,
          status: "SENT",
          dmSentAt: new Date(),
        },
        update: {
          status: "SENT",
          dmSentAt: new Date(),
          errorMessage: null,
        },
      });
      await recordRunStep({
        workspaceId: automation.workspaceId,
        automationId: automation.id,
        instagramAccountId: automation.instagramAccountId,
        igUserId: senderId,
        flowVersionId: flow.versionId,
        nodeId: plan.nodeId,
        status: runStatusAfter(plan, flow),
        entry: true,
      });
    } catch (error) {
      await releaseWorkspaceDMReservation(
        automation.workspaceId,
        usage.periodStart
      );
      await prisma.dmLog.upsert({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId: dedupeId,
          },
        },
        create: {
          ...logBase,
          commenterName,
          status: "FAILED",
          attempts: job.attemptsMade + 1,
          errorMessage: formatError(error),
        },
        update: {
          status: "FAILED",
          attempts: job.attemptsMade + 1,
          errorMessage: formatError(error),
        },
      });
      throw error;
    }
  }
}

async function touchInbound(instagramId: string, userId: string): Promise<void> {
  try {
    const acc = await prisma.instagramAccount.findUnique({
      where: { instagramId },
      select: { id: true },
    });
    if (acc) await noteInbound(acc.id, userId, new Date());
  } catch (err) {
    console.error("[DM Worker] Could not update lastInboundAt:", formatError(err));
  }
}

async function processJob(job: Job<DmQueueJob>): Promise<void> {
  if (job.name === FLOW_STEP_JOB_NAME) {
    return handleFlowStep((job as Job<FlowStepJob>).data, {
      lastAttempt: job.attemptsMade + 1 >= (job.opts?.attempts ?? 1),
    });
  }
  if (job.name === FLOW_RESCUE_JOB_NAME) {
    return handleFlowRescue((job as Job<FlowRescueJob>).data);
  }
  if (job.name === FLOW_ECHO_JOB_NAME) {
    return handleFlowEcho((job as Job<FlowEchoJob>).data);
  }
  if (job.name === POSTBACK_JOB_NAME) {
    return processPostback(job as Job<ProcessPostbackJob>);
  }
  if (job.name === FOLLOWUP_JOB_NAME) {
    return processFollowUp(job as Job<ProcessFollowUpJob>);
  }
  if (job.name === MESSAGE_JOB_NAME) {
    return processMessage(job as Job<ProcessMessageJob>);
  }
  return processComment(job as Job<ProcessCommentJob>);
}

async function recordWorkerFailure(
  job: Job<DmQueueJob> | undefined,
  error: Error
) {
  try {
    const instagramAccountId =
      job && "instagramAccountId" in job.data ? job.data.instagramAccountId : undefined;
    const commentId =
      job && "commentId" in job.data ? job.data.commentId : null;
    const account = instagramAccountId
      ? await prisma.instagramAccount.findUnique({
          where: { instagramId: instagramAccountId },
          select: { workspaceId: true },
        })
      : null;

    await prisma.operationalEvent.create({
      data: {
        workspaceId: account?.workspaceId ?? null,
        source: "WORKER",
        level: "ERROR",
        message: `DM worker job ${job?.id ?? "unknown"} failed: ${error.message}`,
        payload: {
          jobId: job?.id ?? null,
          attemptsMade: job?.attemptsMade ?? null,
          instagramAccountId: instagramAccountId ?? null,
          commentId,
        },
      },
    });

    await recordWorkerAlert({
      level: "error",
      message: error.message,
      jobId: job?.id,
      instagramAccountId,
      commentId: commentId ?? undefined,
    });
  } catch (recordError) {
    console.error(
      "[DM Worker] Failed to record worker failure:",
      formatError(recordError)
    );
  }
}

export function createDMWorker(): Worker<DmQueueJob> {
  const worker = new Worker<DmQueueJob>(
    "dm-processing",
    processJob,
    {
      connection: getRedisConnection(),
      concurrency: 5,
      settings: {
        backoffStrategy: (attemptsMade: number) =>
          BACKOFF_DELAYS[Math.min(attemptsMade - 1, BACKOFF_DELAYS.length - 1)],
      },
    }
  );

  worker.on("completed", (job) => {
    console.log(`[DM Worker] Job ${job.id} completed`);
  });

  worker.on("failed", (job, err) => {
    console.error(
      `[DM Worker] Job ${job?.id} failed (attempt ${job?.attemptsMade}):`,
      err.message
    );
    void recordWorkerFailure(job, err);
  });

  worker.on("error", (err) => {
    console.error("[DM Worker] Worker error:", err.message);
    void prisma.operationalEvent
      .create({
        data: {
          source: "WORKER",
          level: "ERROR",
          message: `DM worker process error: ${err.message}`,
          payload: { name: err.name },
        },
      })
      .catch((recordError) => {
        console.error(
          "[DM Worker] Failed to record worker process error:",
          formatError(recordError)
        );
      });
  });

  return worker;
}

