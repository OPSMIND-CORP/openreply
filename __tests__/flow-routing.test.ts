import { describe, it, expect, vi, beforeEach } from "vitest";

const {
  mockPrisma,
  mockQueueAdd,
  mockSendPrivateReply,
  mockSendPrivateReplyWithButtons,
  mockSendCommentReply,
  mockSendDirectMessage,
  mockSendDirectMessageWithButtons,
  mockRedisExists,
} = vi.hoisted(() => ({
  mockPrisma: {
    automation: { findMany: vi.fn(), findFirst: vi.fn() },
    dmLog: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      upsert: vi.fn(),
      update: vi.fn(),
      create: vi.fn(),
    },
    instagramAccount: { findUnique: vi.fn() },
    operationalEvent: { create: vi.fn() },
    flowRun: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    flowMessage: { create: vi.fn(), delete: vi.fn(), findFirst: vi.fn(), update: vi.fn() },
    lead: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
    trackedLink: { findMany: vi.fn() },
  },
  mockQueueAdd: vi.fn(),
  mockSendPrivateReply: vi.fn(),
  mockSendPrivateReplyWithButtons: vi.fn(),
  mockSendCommentReply: vi.fn(),
  mockSendDirectMessage: vi.fn(),
  mockSendDirectMessageWithButtons: vi.fn(),
  mockRedisExists: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));

vi.mock("@/lib/meta/client", () => {
  class MetaApiError extends Error {
    constructor(public code: number, _s: unknown, _t: unknown, message: string) {
      super(message);
    }
  }
  return {
    MetaApiError,
    TokenExpiredError: class extends MetaApiError {},
    RateLimitError: class extends MetaApiError {},
    PermissionError: class extends MetaApiError {},
    sendPrivateReply: mockSendPrivateReply,
    sendPrivateReplyWithButtons: mockSendPrivateReplyWithButtons,
    sendPrivateReplyWithButton: vi.fn(),
    sendPrivateReplyWithLinkButton: vi.fn(),
    sendDirectMessage: mockSendDirectMessage,
    sendDirectMessageWithButton: vi.fn(),
    sendDirectMessageWithButtons: mockSendDirectMessageWithButtons,
    sendDirectMessageWithLinkButton: vi.fn(),
    sendDirectMessageWithQuickReplies: vi.fn(),
    getUserFollowStatus: vi.fn().mockResolvedValue(true),
    sendCommentReply: mockSendCommentReply,
  };
});

vi.mock("@/lib/meta/oauth", () => ({ decryptToken: () => "token" }));

vi.mock("@/lib/utils/rate-limiter", () => ({
  reserveDMSlot: vi.fn().mockResolvedValue({
    allowed: true,
    currentCount: 1,
    remainingDMs: 100,
    shouldRequeue: false,
    requeueDelayMs: 0,
    shouldSkip: false,
    reserved: true,
  }),
  metaCooldownRemaining: vi.fn().mockResolvedValue(0),
  startMetaCooldown: vi.fn(),
  clearMetaThrottles: vi.fn().mockResolvedValue(undefined),
  notePaceSuccess: vi.fn().mockResolvedValue(0),
  slowDownPace: vi.fn().mockResolvedValue(0),
  claimPaceSlot: vi.fn().mockResolvedValue(0),
  publicReplyCooldownRemaining: vi.fn().mockResolvedValue(0),
  startPublicReplyCooldown: vi.fn(),
  DM_MIN_INTERVAL_MS: 30_000,
  DM_FRESH_WINDOW_MS: 900_000,
  MAX_REQUEUE_ATTEMPTS: 3,
  META_COOLDOWN_MS: 1_200_000,
}));

vi.mock("@/lib/billing/usage", () => ({
  reserveWorkspaceDMSend: vi.fn().mockResolvedValue({
    allowed: true,
    reserved: true,
    remaining: 100,
    limit: 2000,
    periodStart: new Date("2026-05-01T00:00:00.000Z"),
  }),
  releaseWorkspaceDMReservation: vi.fn(),
}));

vi.mock("@/lib/ops/worker-health", () => ({ recordWorkerAlert: vi.fn() }));

vi.mock("@/lib/queue/client", () => ({
  getDMQueue: () => ({ add: mockQueueAdd, remove: vi.fn().mockResolvedValue(1) }),
  getRedisConnection: () => ({ exists: mockRedisExists }),
  POSTBACK_JOB_NAME: "process-postback",
  FOLLOWUP_JOB_NAME: "process-followup",
  MESSAGE_JOB_NAME: "process-message",
  FLOW_STEP_JOB_NAME: "flow-step",
  FLOW_RESCUE_JOB_NAME: "flow-rescue",
  FLOW_ECHO_JOB_NAME: "flow-echo",
  flowRescueJobId: (runId: string) => `flowrescue_${runId}`,
  flowStepJobId: (runId: string, step: number, kind: string, extra?: string) =>
    `flowstep_${runId}_${step}_${kind}${extra ? `_${extra}` : ""}`,
}));

const graph = {
  schema: 1,
  start: "trigger",
  nodes: {
    trigger: {
      type: "trigger",
      data: {
        keywords: ["GUIDE"],
        wholeWordMatch: true,
        matchAnyWord: false,
        postId: "media_101",
        matchAnyPost: false,
        pendingNextReel: false,
        dmTriggerEnabled: false,
        publicReply: { enabled: true, messages: ["Check your DMs"] },
      },
      out: { next: "m1" },
    },
    m1: {
      type: "message",
      data: { text: "Hi {username}", links: [], choices: [{ label: "Yes" }] },
      out: { choice0: "end" },
    },
    end: { type: "end", data: {}, out: {} },
  },
};

vi.mock("@/lib/flows/store", async () => {
  const { automationToGraph } = await import("../lib/flows/convert");
  return {
    loadActiveFlow: vi.fn(async (a: Parameters<typeof automationToGraph>[0] & { activeFlowVersionId?: string }) => ({
      versionId: a.activeFlowVersionId ? "v_graph" : "v_active",
      graph: a.activeFlowVersionId ? graph : automationToGraph(a),
    })),
    loadFlowVersion: vi.fn(),
    findOpenRun: vi.fn().mockResolvedValue(null),
    recordRunStep: vi.fn(),
  };
});

vi.mock("bullmq", () => ({
  Worker: function (_n: string, processor: unknown) {
    (global as Record<string, unknown>).__flowWorkerProcessor = processor;
    return { on: vi.fn(), close: vi.fn() };
  },
}));

import { createDMWorker } from "../lib/queue/dm-worker";
import { loadFlowVersion } from "../lib/flows/store";

type Processor = (job: Record<string, unknown>) => Promise<void>;
function processor(): Processor {
  createDMWorker();
  return (global as Record<string, unknown>).__flowWorkerProcessor as Processor;
}

const baseAutomation = {
  id: "auto_1",
  workspaceId: "ws_1",
  instagramAccountId: "row_1",
  postId: "media_101",
  keywords: ["GUIDE"],
  dmMessage: "Here you go",
  isActive: true,
  wholeWordMatch: true,
  matchAnyPost: false,
  matchAnyWord: false,
  openingDmEnabled: false,
  openingDmMessage: null,
  openingDmButtonLabel: null,
  linkButtonLabel: null,
  publicReplyEnabled: true,
  publicReplyMessage: "Check your DMs",
  publicReplyMessages: ["Check your DMs"],
  activeFlowVersionId: null as string | null,
  instagramAccount: { id: "row_1", instagramId: "ig_1", accessToken: "enc" },
  workspace: { id: "ws_1" },
  trackedLinks: [],
};

const commentJob = {
  data: {
    instagramAccountId: "ig_1",
    commentId: "c_1",
    commentText: "GUIDE",
    commenterId: "u_1",
    commenterName: "ana",
    mediaId: "media_101",
  },
  id: "job_c1",
  attemptsMade: 0,
  timestamp: Date.now(),
};

function messageJob(mid: string, text: string) {
  return {
    name: "process-message",
    id: `job_${mid}`,
    attemptsMade: 0,
    data: { instagramAccountId: "ig_1", messageId: mid, messageText: text, senderId: "u_1" },
  };
}

const waitingRun = {
  id: "run_1",
  currentNodeId: "q1",
  stepCount: 2,
  automation: { keywords: ["GUIDE"], wholeWordMatch: true, matchAnyWord: false },
};

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.instagramAccount.findUnique.mockResolvedValue({ id: "row_1", workspaceId: "ws_1" });
  mockPrisma.flowRun.findFirst.mockResolvedValue(null);
  mockPrisma.flowRun.findMany.mockResolvedValue([]);
  mockPrisma.flowRun.findUnique.mockResolvedValue(null);
  mockPrisma.flowMessage.findFirst.mockResolvedValue(null);
  mockPrisma.flowMessage.update.mockResolvedValue({});
  mockPrisma.flowRun.create.mockResolvedValue({});
  mockPrisma.flowRun.update.mockResolvedValue({});
  mockPrisma.flowRun.updateMany.mockResolvedValue({ count: 0 });
  mockPrisma.flowMessage.create.mockResolvedValue({ id: "fm_1" });
  mockPrisma.lead.findUnique.mockResolvedValue(null);
  mockPrisma.lead.create.mockResolvedValue({});
  mockPrisma.automation.findMany.mockResolvedValue([]);
  mockPrisma.dmLog.findUnique.mockResolvedValue(null);
  mockPrisma.dmLog.findFirst.mockResolvedValue(null);
  mockPrisma.dmLog.create.mockResolvedValue({});
  mockPrisma.dmLog.update.mockResolvedValue({});
  mockPrisma.operationalEvent.create.mockResolvedValue({});
  mockQueueAdd.mockResolvedValue({});
  mockRedisExists.mockResolvedValue(0);
  mockSendPrivateReply.mockResolvedValue({ recipient_id: "u_1", message_id: "mid_first" });
  mockSendPrivateReplyWithButtons.mockResolvedValue({ recipient_id: "u_1", message_id: "mid_first" });
  mockSendCommentReply.mockResolvedValue({});
  mockSendDirectMessage.mockResolvedValue({ recipient_id: "u_1", message_id: "mid_dm" });
  mockPrisma.dmLog.upsert.mockResolvedValue({});
});

describe("Flow routing", () => {
  it("a DM from someone with a run waiting goes to the run and fires no keyword", async () => {
    mockPrisma.flowRun.findFirst.mockResolvedValue(waitingRun);
    await processor()(messageJob("mid_a", "GUIDE please"));

    // No campaign was looked up, nothing was sent.
    expect(mockPrisma.automation.findMany).not.toHaveBeenCalled();
    expect(mockSendPrivateReply).not.toHaveBeenCalled();
    const flowJobs = mockQueueAdd.mock.calls.filter((c) => c[0] === "flow-step");
    const kinds = flowJobs.map((c) => c[1].event.kind).sort();
    // The reply, plus the resource request because it contains the keyword.
    expect(kinds).toEqual(["reply", "resourceRequest"]);
    expect(flowJobs.find((c) => c[1].event.kind === "reply")![1]).toMatchObject({
      runId: "run_1",
      event: { text: "GUIDE please", nodeId: "q1" },
    });
  });

  it("the same mid does not advance the run twice", async () => {
    mockPrisma.flowRun.findFirst.mockResolvedValue(waitingRun);
    const p = processor();
    await p(messageJob("mid_b", "yes"));
    mockPrisma.flowMessage.create.mockRejectedValueOnce(Object.assign(new Error("dup"), { code: "P2002" }));
    await p(messageJob("mid_b", "yes"));

    const flowJobs = mockQueueAdd.mock.calls.filter((c) => c[0] === "flow-step");
    expect(flowJobs).toHaveLength(1);
    // The inbound is stored under in:<mid>, so the unique key is what dedupes.
    expect(mockPrisma.flowMessage.create.mock.calls[0][0].data).toMatchObject({
      direction: "IN",
      nodeId: "in:mid_b",
    });
  });

  it("a repeated comment with the conversation open only posts the public reply", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      { ...baseAutomation, activeFlowVersionId: "v_graph" },
    ]);
    mockPrisma.flowRun.findFirst.mockResolvedValue({ id: "run_open" });
    await processor()(commentJob);

    expect(mockSendPrivateReply).not.toHaveBeenCalled();
    expect(mockSendPrivateReplyWithButtons).not.toHaveBeenCalled();
    expect(mockPrisma.flowRun.create).not.toHaveBeenCalled();
    expect(mockSendCommentReply).toHaveBeenCalledTimes(1);
  });

  it("a graph campaign sends its first message through the shell and stores the mid", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      { ...baseAutomation, activeFlowVersionId: "v_graph" },
    ]);
    await processor()(commentJob);

    expect(mockSendPrivateReplyWithButtons).toHaveBeenCalledTimes(1);
    const [, , , text, buttons] = mockSendPrivateReplyWithButtons.mock.calls[0];
    expect(text).toBe("Hi ana");
    expect(buttons[0]).toMatchObject({ type: "postback", title: "Yes" });
    expect(buttons[0].payload).toMatch(/^flow:.+:m1:0$/);
    expect(mockPrisma.flowMessage.create.mock.calls[0][0].data).toMatchObject({
      direction: "OUT",
      nodeId: "m1",
      mid: "mid_first",
    });
    expect(mockPrisma.flowRun.update.mock.calls[0][0].data).toMatchObject({
      status: "WAITING",
      waitingFor: "tap",
      currentNodeId: "m1",
    });
  });

  it("campaigns without their own graph keep the phase-1 path", async () => {
    // A DM with nobody waiting falls through to the keyword campaigns...
    mockPrisma.automation.findMany.mockResolvedValue([]);
    await processor()(messageJob("mid_c", "hello"));
    expect(mockPrisma.automation.findMany).toHaveBeenCalledTimes(1);

    // ...and a comment on a campaign with no activeFlowVersionId sends the
    // private reply from its columns without creating a run.
    mockPrisma.automation.findMany.mockResolvedValue([baseAutomation]);
    await processor()(commentJob);
    expect(mockSendPrivateReply).toHaveBeenCalledTimes(1);
    expect(mockSendPrivateReplyWithButtons).not.toHaveBeenCalled();
    expect(mockPrisma.flowRun.create).not.toHaveBeenCalled();
  });

  it("a database error while routing still lets the keyword reply go out", async () => {
    mockPrisma.instagramAccount.findUnique.mockRejectedValueOnce(new Error("db down"));
    mockPrisma.automation.findMany.mockResolvedValue([baseAutomation]);
    await processor()(messageJob("mid_d", "GUIDE"));

    expect(mockSendDirectMessage).toHaveBeenCalledTimes(1);
    expect(mockQueueAdd).not.toHaveBeenCalledWith("flow-step", expect.anything(), expect.anything());
  });

  it("a waiting run older than 24 h no longer captures DMs", async () => {
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
    const run = { ...waitingRun, lastInboundAt: old, createdAt: old };
    type Clause = { lastInboundAt?: { gte: Date } | null; createdAt?: { gte: Date } };
    mockPrisma.flowRun.findFirst.mockImplementation(async (args: { where: { OR?: Clause[] } }) => {
      const fresh = (args.where.OR ?? [{ lastInboundAt: { gte: new Date(0) } }]).some((c) =>
        c.lastInboundAt === null
          ? run.lastInboundAt === null && run.createdAt >= c.createdAt!.gte
          : run.lastInboundAt >= c.lastInboundAt!.gte
      );
      return fresh ? run : null;
    });
    mockPrisma.automation.findMany.mockResolvedValue([]);
    await processor()(messageJob("mid_e", "yes"));

    expect(mockQueueAdd).not.toHaveBeenCalled();
    expect(mockPrisma.automation.findMany).toHaveBeenCalledTimes(1);
  });

  describe("rescue and Manuel", () => {
    const rescueGraph = {
      schema: 1,
      start: "trigger",
      promisedResourceNodeId: "r1",
      nodes: {
        trigger: { ...graph.nodes.trigger, out: { next: "q1" } },
        q1: {
          type: "question",
          data: { text: "Budget?", field: "budget", choices: [], timeoutMinutes: 2000 },
          out: { answer: "end" },
        },
        r1: {
          type: "resource",
          data: { text: "Your guide", label: "Guide", url: "https://example.com/guide" },
          out: { next: "end" },
        },
        end: { type: "end", data: {}, out: {} },
      },
    };
    const hoursAgo = (h: number) => new Date(Date.now() - h * 60 * 60 * 1000);
    const runRow = (over: Record<string, unknown> = {}) => ({
      id: "run_r",
      workspaceId: "ws_1",
      automationId: "auto_1",
      flowVersionId: "v_r",
      instagramAccountId: "row_1",
      igUserId: "u_1",
      currentNodeId: "q1",
      status: "WAITING",
      waitingFor: "reply",
      waitingNodeId: "q1",
      waitUntil: null,
      lastInboundAt: hoursAgo(23),
      resourceSentAt: null,
      pausedReason: null,
      stepCount: 3,
      vars: {},
      result: null,
      automation: {
        instagramAccount: { instagramId: "ig_1", accessToken: "enc" },
        trackedLinks: [],
      },
      ...over,
    });
    const rescueJob = { name: "flow-rescue", id: "flowrescue_run_r", attemptsMade: 0, data: { runId: "run_r" } };
    const echoJob = (data: Record<string, unknown>) => ({
      name: "flow-echo",
      id: "echo_1",
      attemptsMade: 0,
      data: { instagramAccountId: "ig_1", recipientId: "u_1", mid: "mid_x", ...data },
    });

    beforeEach(() => {
      vi.mocked(loadFlowVersion).mockResolvedValue({
        versionId: "v_r",
        graph: rescueGraph,
      } as never);
      mockPrisma.flowRun.updateMany.mockResolvedValue({ count: 1 });
      mockSendDirectMessageWithButtons.mockResolvedValue({ recipient_id: "u_1", message_id: "mid_res" });
    });

    it("at 23 h without an answer it sends the promised resource", async () => {
      mockPrisma.flowRun.findUnique.mockResolvedValue(runRow());
      await processor()(rescueJob);

      expect(mockSendDirectMessageWithButtons).toHaveBeenCalledTimes(1);
      expect(mockSendDirectMessageWithButtons.mock.calls[0][3]).toBe("Your guide");
      // Still waiting for the answer: only resourceSentAt changes.
      const data = mockPrisma.flowRun.updateMany.mock.calls[0][0].data;
      expect(data.resourceSentAt).toBeInstanceOf(Date);
      expect(data.status).toBeUndefined();

      // A run that was not waiting is closed.
      mockPrisma.flowRun.updateMany.mockClear();
      mockPrisma.flowRun.findUnique.mockResolvedValue(
        runRow({ status: "FAILED", waitingFor: null, waitingNodeId: null })
      );
      await processor()(rescueJob);
      expect(mockPrisma.flowRun.updateMany.mock.calls[0][0].data).toMatchObject({ status: "ABANDONED" });
    });

    it("does not resend a resource the person already has", async () => {
      mockPrisma.flowRun.findUnique.mockResolvedValue(runRow({ resourceSentAt: hoursAgo(5) }));
      await processor()(rescueJob);

      expect(mockSendDirectMessageWithButtons).not.toHaveBeenCalled();
      expect(mockPrisma.flowRun.updateMany).not.toHaveBeenCalled();
    });

    it("a paused run gets no rescue", async () => {
      mockPrisma.flowRun.findUnique.mockResolvedValue(runRow({ status: "PAUSED", pausedReason: "manual" }));
      await processor()(rescueJob);

      expect(mockSendDirectMessageWithButtons).not.toHaveBeenCalled();
      expect(mockSendDirectMessage).not.toHaveBeenCalled();
      expect(mockPrisma.flowRun.updateMany).not.toHaveBeenCalled();
    });

    it("an echo that did not come from the engine pauses the open runs", async () => {
      mockPrisma.flowMessage.findFirst.mockResolvedValue(null);
      mockPrisma.flowRun.findMany.mockResolvedValue([{ id: "run_r", workspaceId: "ws_1" }]);
      await processor()(echoJob({}));

      expect(mockPrisma.flowRun.updateMany.mock.calls[0][0]).toMatchObject({
        where: { id: { in: ["run_r"] } },
        data: { status: "PAUSED", pausedReason: "manual" },
      });
      // Manuel is already on it: the lead no longer needs him.
      expect(mockPrisma.lead.create.mock.calls[0][0].data).toMatchObject({ needsManuel: false });
    });

    it("an echo of a message the engine sent does not pause", async () => {
      mockPrisma.flowMessage.findFirst.mockResolvedValue({ id: "fm_9" });
      mockPrisma.flowRun.findMany.mockResolvedValue([{ id: "run_r", workspaceId: "ws_1" }]);
      await processor()(echoJob({}));
      expect(mockPrisma.flowRun.updateMany).not.toHaveBeenCalled();

      // Unknown to the flow but recorded by a send in lib/meta/client (phase-1 reply): ours.
      mockPrisma.flowMessage.findFirst.mockResolvedValue(null);
      mockRedisExists.mockResolvedValueOnce(1);
      await processor()(echoJob({}));
      expect(mockRedisExists).toHaveBeenCalledWith("sentmid:mid_x");
      expect(mockPrisma.flowRun.updateMany).not.toHaveBeenCalled();
    });

    it("a queued step of a paused run sends nothing", async () => {
      mockPrisma.flowRun.findUnique.mockResolvedValue(runRow({ status: "PAUSED", pausedReason: "manual" }));
      await processor()({
        name: "flow-step",
        id: "step_1",
        attemptsMade: 0,
        data: {
          runId: "run_r",
          event: { kind: "reply", text: "5k", nodeId: "q1", at: new Date().toISOString() },
        },
      });

      expect(mockSendDirectMessage).not.toHaveBeenCalled();
      expect(mockSendDirectMessageWithButtons).not.toHaveBeenCalled();
      expect(mockPrisma.flowRun.updateMany).not.toHaveBeenCalled();
    });
  });
});
