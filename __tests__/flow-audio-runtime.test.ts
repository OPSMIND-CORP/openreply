import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;

const h = vi.hoisted(() => {
  const state = {
    run: {} as Row,
    messages: [] as Row[],
    midSeq: 0,
    failNextSave: false,
    audio: null as Row | null,
    graph: null as unknown,
  };
  return {
    state,
    sendAudio: vi.fn(),
    prisma: {
      flowRun: { findUnique: vi.fn(), updateMany: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), update: vi.fn() },
      flowMessage: { create: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), update: vi.fn(), delete: vi.fn() },
      audioAsset: { findFirst: vi.fn() },
      lead: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
      workspace: { findUnique: vi.fn() },
      operationalEvent: { create: vi.fn() },
      trackedLink: { findMany: vi.fn() },
    },
  };
});

vi.mock("@/lib/db/client", () => ({ prisma: h.prisma }));
vi.mock("@/lib/meta/oauth", () => ({ decryptToken: (s: string) => s.replace(/^enc:/, "") }));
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
    sendDirectAudio: h.sendAudio,
    sendDirectMessage: vi.fn(async () => ({ message_id: "mid_text" })),
    sendDirectMessageWithButtons: vi.fn(),
    sendDirectMessageWithQuickReplies: vi.fn(),
    getUserFollowStatus: vi.fn().mockResolvedValue(true),
  };
});
vi.mock("@/lib/queue/client", () => ({
  getDMQueue: () => ({ add: vi.fn().mockResolvedValue({}), remove: vi.fn().mockResolvedValue(1) }),
  getRedisConnection: () => ({ exists: async () => 0, get: async () => null, set: async () => "OK", del: async () => 0 }),
  FLOW_STEP_JOB_NAME: "flow-step",
  FLOW_RESCUE_JOB_NAME: "flow-rescue",
  FLOW_ECHO_JOB_NAME: "flow-echo",
  flowRescueJobId: (r: string) => `flowrescue_${r}`,
  flowStepJobId: (r: string, s: number, k: string) => `flowstep_${r}_${s}_${k}`,
}));
vi.mock("@/lib/flows/store", () => ({
  loadFlowVersion: vi.fn(async () => ({ versionId: "v1", graph: h.state.graph })),
}));

import { MetaApiError } from "@/lib/meta/client";
import { handleFlowStep } from "@/lib/flows/runtime";

const graph = (error: boolean) => ({
  schema: 1,
  start: "au",
  nodes: {
    au: { type: "audio", data: { audioId: "audio_1" }, out: { next: "ok", ...(error ? { error: "bad" } : {}) } },
    ok: { type: "end", data: {}, out: {} },
    bad: { type: "end", data: {}, out: {} },
  },
});

const startJob = () => ({ runId: "run1", event: { kind: "start" as const } });

beforeEach(() => {
  vi.clearAllMocks();
  process.env.NEXTAUTH_URL = "https://dm.test";
  process.env.ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const s = h.state;
  s.messages = [];
  s.midSeq = 0;
  s.failNextSave = false;
  s.audio = { name: "Saludo", transcript: "Hola, soy Manuel" };
  s.graph = graph(true);
  s.run = {
    id: "run1", workspaceId: "ws1", automationId: "a1", flowVersionId: "v1", instagramAccountId: "row1",
    igUserId: "u1", currentNodeId: "au", status: "ACTIVE", waitingFor: null, waitingNodeId: null, waitUntil: null,
    lastInboundAt: new Date(), resourceSentAt: null, vars: {}, stepCount: 0, aiTurns: 0, aiLastReplyMid: null,
    result: null, pausedReason: null,
  };
  h.prisma.flowRun.findUnique.mockImplementation(async () => ({
    ...s.run,
    automation: {
      id: "a1", name: "Camp", goal: "x", postUrl: "https://ig/p", keywords: ["GUIA"],
      instagramAccount: { instagramId: "ig1", accessToken: "enc:tok" }, trackedLinks: [],
    },
  }));
  h.prisma.flowRun.updateMany.mockImplementation(async ({ where, data }: { where: Row; data: Row }) => {
    if (s.failNextSave) {
      s.failNextSave = false;
      throw new Error("db hiccup");
    }
    if (s.run.id !== where.id || (where.stepCount !== undefined && s.run.stepCount !== where.stepCount)) return { count: 0 };
    Object.assign(s.run, data);
    return { count: 1 };
  });
  h.prisma.flowRun.findFirst.mockResolvedValue(null);
  h.prisma.flowRun.findMany.mockResolvedValue([]);
  h.prisma.flowMessage.create.mockImplementation(async ({ data }: { data: Row }) => {
    const dup = s.messages.find(
      (m) => m.runId === data.runId && m.nodeId === data.nodeId && m.attempt === data.attempt && m.direction === data.direction
    );
    if (dup) throw Object.assign(new Error("dup"), { code: "P2002" });
    s.messages.push({ id: `m${s.messages.length}`, mid: null, ...data });
    return s.messages.at(-1);
  });
  h.prisma.flowMessage.findFirst.mockImplementation(async ({ where }: { where: Row }) =>
    s.messages.find((m) => Object.entries(where).every(([k, v]) => (typeof v === "object" ? true : m[k] === v))) ?? null
  );
  h.prisma.flowMessage.findMany.mockResolvedValue([]);
  h.prisma.flowMessage.update.mockImplementation(async ({ where, data }: { where: Row; data: Row }) => {
    Object.assign(s.messages.find((m) => m.id === where.id)!, data);
  });
  h.prisma.audioAsset.findFirst.mockImplementation(async ({ where }: { where: Row }) =>
    where.id === "audio_1" && where.workspaceId === "ws1" ? s.audio : null
  );
  h.prisma.lead.findUnique.mockResolvedValue({ username: "ana", fields: {} });
  h.prisma.lead.create.mockResolvedValue({});
  h.prisma.lead.update.mockResolvedValue({});
  h.prisma.trackedLink.findMany.mockResolvedValue([]);
  h.sendAudio.mockImplementation(async () => ({ message_id: `mid_${++s.midSeq}` }));
});

describe("audio block in the runtime", () => {
  it("sends the signed URL once and leaves [audio: …] with the transcript in the conversation", async () => {
    await handleFlowStep(startJob());
    expect(h.sendAudio).toHaveBeenCalledTimes(1);
    const [token, igId, to, url] = h.sendAudio.mock.calls[0];
    expect([token, igId, to]).toEqual(["tok", "ig1", "u1"]);
    expect(url).toMatch(/^https:\/\/dm\.test\/api\/audio\/audio_1\.m4a\?exp=\d+&sig=[a-f0-9]{64}$/);
    expect(h.state.messages).toMatchObject([{ kind: "audio", text: "[audio: Hola, soy Manuel]", mid: "mid_1" }]);
    expect(h.state.run.status).toBe("DONE");
  });

  it("without a transcript the conversation shows the name", async () => {
    h.state.audio = { name: "Saludo", transcript: null };
    await handleFlowStep(startJob());
    expect(h.state.messages[0].text).toBe("[audio: Saludo]");
  });

  it("a retry of the same step (the state was not saved) never sends the audio twice", async () => {
    h.state.failNextSave = true;
    await expect(handleFlowStep(startJob())).rejects.toThrow("db hiccup");
    expect(h.sendAudio).toHaveBeenCalledTimes(1);
    await handleFlowStep(startJob());
    expect(h.sendAudio).toHaveBeenCalledTimes(1);
    expect(h.state.messages).toHaveLength(1);
    expect(h.state.run.status).toBe("DONE");
  });

  it("Meta rejects the audio for good: the flow goes on by error, or by next when error is not connected", async () => {
    h.sendAudio.mockRejectedValue(new MetaApiError(100, undefined, undefined, "invalid audio"));
    await handleFlowStep(startJob());
    expect(h.state.run.status).toBe("DONE");
    expect(h.state.run.currentNodeId).toBe("bad");

    h.state.graph = graph(false);
    Object.assign(h.state.run, { status: "ACTIVE", currentNodeId: "au", stepCount: 0 });
    h.state.messages = [];
    await handleFlowStep(startJob());
    expect(h.state.run.status).toBe("DONE");
    expect(h.state.run.currentNodeId).toBe("ok");
  });

  it("the audio is gone from the library: nothing is sent and the flow goes on", async () => {
    h.state.audio = null;
    await handleFlowStep(startJob());
    expect(h.sendAudio).not.toHaveBeenCalled();
    expect(h.state.run.status).toBe("DONE");
    expect(h.state.run.currentNodeId).toBe("bad");
  });

  it("outside the 24 h window nothing is sent", async () => {
    h.state.run.lastInboundAt = new Date(Date.now() - 25 * 3600_000);
    await handleFlowStep(startJob());
    expect(h.sendAudio).not.toHaveBeenCalled();
    expect(h.state.run.status).toBe("ABANDONED");
  });
});
