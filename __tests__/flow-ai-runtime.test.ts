import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;

const h = vi.hoisted(() => {
  const state = {
    run: {} as Row,
    messages: [] as Row[],
    redis: new Map<string, string>(),
    clock: 1_000,
    midSeq: 0,
    failNextCas: false,
    renewals: 0,
    secret: "enc:s3cret" as string | null,
    graph: null as unknown,
  };
  return {
    state,
    callN8n: vi.fn(),
    reserve: vi.fn(),
    record: vi.fn(),
    queueAdd: vi.fn(),
    send: vi.fn(),
    prisma: {
      flowRun: { findUnique: vi.fn(), updateMany: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), update: vi.fn() },
      flowMessage: { create: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), update: vi.fn(), delete: vi.fn() },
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
    sendDirectMessage: h.send,
    sendDirectMessageWithButtons: h.send,
    sendDirectMessageWithQuickReplies: h.send,
    getUserFollowStatus: vi.fn().mockResolvedValue(true),
    sendPrivateReply: vi.fn(),
    sendPrivateReplyWithButtons: vi.fn(),
    sendPrivateReplyWithButton: vi.fn(),
    sendPrivateReplyWithLinkButton: vi.fn(),
    sendDirectMessageWithButton: vi.fn(),
    sendDirectMessageWithLinkButton: vi.fn(),
    sendCommentReply: vi.fn(),
  };
});
vi.mock("@/lib/queue/client", () => ({
  getDMQueue: () => ({ add: h.queueAdd, remove: vi.fn().mockResolvedValue(1) }),
  getRedisConnection: () => ({
    async set(key: string, val: string, ...args: (string | number)[]) {
      if (args.includes("NX") && h.state.redis.has(key)) return null;
      h.state.redis.set(key, val);
      return "OK";
    },
    async get(key: string) {
      return h.state.redis.get(key) ?? null;
    },
    async del(key: string) {
      return h.state.redis.delete(key) ? 1 : 0;
    },
    async eval(script: string, _n: number, key: string, token: string) {
      if (h.state.redis.get(key) !== token) return 0;
      if (script.includes("pexpire")) {
        h.state.renewals++;
        return 1;
      }
      h.state.redis.delete(key);
      return 1;
    },
    async exists() {
      return 0;
    },
  }),
  FLOW_STEP_JOB_NAME: "flow-step",
  FLOW_RESCUE_JOB_NAME: "flow-rescue",
  FLOW_ECHO_JOB_NAME: "flow-echo",
  flowRescueJobId: (r: string) => `flowrescue_${r}`,
  flowStepJobId: (r: string, s: number, k: string, e?: string) => `flowstep_${r}_${s}_${k}${e ? `_${e}` : ""}`,
}));
vi.mock("@/lib/flows/store", () => ({
  loadFlowVersion: vi.fn(async () => ({ versionId: "v1", graph: h.state.graph })),
}));
vi.mock("@/lib/flows/ai-usage", () => ({ reserveAiCall: h.reserve, recordAiCost: h.record }));
vi.mock("@/lib/flows/ai", async (orig) => ({
  ...(await orig<typeof import("@/lib/flows/ai")>()),
  callN8n: h.callN8n,
}));
vi.mock("@/lib/flows/notify", async (orig) => ({
  ...(await orig<typeof import("@/lib/flows/notify")>()),
  sendNotification: vi.fn(),
}));

import { handleFlowStep } from "@/lib/flows/runtime";
import type { AiDecision, AiRequest } from "@/lib/flows/ai";
import { releaseAiSlot, takeAiSlot } from "@/lib/flows/ai-run";

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (k === "OR") return (v as Row[]).some((w) => matches(row, w));
    const cur = row[k];
    if (v && typeof v === "object" && !(v instanceof Date)) {
      const o = v as Record<string, unknown>;
      if ("not" in o) return o.not === null ? cur != null : cur !== o.not;
      if ("lte" in o) return (cur as number) <= (o.lte as number);
      if ("gt" in o) return (cur as number) > (o.gt as number);
      if ("in" in o) return (o.in as unknown[]).includes(cur);
    }
    return cur === v;
  });
}

function aiGraph(mode: "write" | "decide", afterBranch: "end" | "notify" = "end") {
  return {
    schema: 1,
    start: "ai",
    nodes: {
      ai: {
        type: "ai",
        data: {
          webhookUrl: "https://n8n.test/hook",
          mode,
          instructions: "Cualifica",
          branches: ["viable"],
          timeoutMinutes: 30,
        },
        out: { viable: afterBranch, error: "end", noReply: "end" },
      },
      notify: { type: "notify", data: { note: "mira" }, out: {} },
      end: { type: "end", data: {}, out: {} },
    },
  };
}

function seedRun(over: Row = {}) {
  h.state.run = {
    id: "run1",
    workspaceId: "ws1",
    automationId: "a1",
    flowVersionId: "v1",
    instagramAccountId: "row1",
    igUserId: "u1",
    currentNodeId: "ai",
    status: "WAITING",
    waitingFor: "reply",
    waitingNodeId: "ai",
    waitUntil: null,
    lastInboundAt: new Date(),
    resourceSentAt: null,
    vars: {},
    stepCount: 3,
    aiTurns: 1,
    aiLastReplyMid: null,
    result: null,
    pausedReason: null,
    ...over,
  };
}

function addMessage(m: Row) {
  h.state.messages.push({
    id: `m${h.state.messages.length}`,
    attempt: 0,
    mid: null,
    createdAt: new Date(h.state.clock++),
    ...m,
  });
}

const nodeData = { id: "a1", name: "Camp", goal: "Llamadas", postUrl: "https://ig/p", keywords: ["GUIA"], instagramAccount: { instagramId: "ig1", accessToken: "enc:tok" }, trackedLinks: [] };

const reply = (text: string, mid: string) => ({
  runId: "run1",
  event: { kind: "reply" as const, text, nodeId: "ai", mid, at: new Date().toISOString() },
});
const decision = (message: string, extra: Partial<AiDecision> = {}): AiDecision =>
  ({ kind: "reply", message, fields: {}, costUsd: 0.001, ...extra }) as AiDecision;
const tick = () => new Promise((r) => setTimeout(r, 5));
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

beforeEach(() => {
  vi.clearAllMocks();
  h.callN8n.mockReset();
  const s = h.state;
  s.messages = [];
  s.redis = new Map();
  s.clock = 1_000;
  s.midSeq = 0;
  s.failNextCas = false;
  s.renewals = 0;
  s.secret = "enc:s3cret";
  s.graph = aiGraph("write");
  seedRun();
  h.prisma.flowRun.findUnique.mockImplementation(async () => ({
    ...s.run,
    automation: { ...nodeData },
  }));
  h.prisma.flowRun.updateMany.mockImplementation(async ({ where, data }: { where: Row; data: Row }) => {
    if (s.failNextCas) {
      s.failNextCas = false;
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
    addMessage(data);
    return s.messages.at(-1);
  });
  h.prisma.flowMessage.findFirst.mockImplementation(async ({ where }: { where: Row }) => s.messages.find((m) => matches(m, where)) ?? null);
  h.prisma.flowMessage.findMany.mockImplementation(async ({ where, take }: { where: Row; take?: number }) => {
    const rows = s.messages.filter((m) => matches(m, where)).sort((a, b) => (b.createdAt as Date).getTime() - (a.createdAt as Date).getTime());
    return take ? rows.slice(0, take) : rows;
  });
  h.prisma.flowMessage.update.mockImplementation(async ({ where, data }: { where: Row; data: Row }) => {
    Object.assign(s.messages.find((m) => m.id === where.id)!, data);
  });
  h.prisma.lead.findUnique.mockResolvedValue({ username: "ana", fields: {} });
  h.prisma.lead.create.mockResolvedValue({});
  h.prisma.lead.update.mockResolvedValue({});
  h.prisma.workspace.findUnique.mockImplementation(async () => ({ aiSecret: s.secret }));
  h.prisma.trackedLink.findMany.mockResolvedValue([]);
  h.queueAdd.mockResolvedValue({});
  h.send.mockImplementation(async () => ({ message_id: `mid_${++s.midSeq}` }));
  h.reserve.mockResolvedValue({ allowed: true });
  h.record.mockResolvedValue(undefined);
  addMessage({ runId: "run1", direction: "OUT", nodeId: "ai", attempt: 2, kind: "text", text: "¿Sector?", mid: "m0" });
});

const sentTexts = () => h.send.mock.calls.map((c) => c[3] as string);

describe("AI block in the runtime", () => {
  it("two replies at once: n8n is never called twice at the same time and the second is processed afterwards", async () => {
    addMessage({ runId: "run1", direction: "IN", nodeId: "in:mA", kind: "reply", text: "A" });
    let running = 0;
    let peak = 0;
    const gate = deferred<AiDecision>();
    const requests: AiRequest[] = [];
    h.callN8n.mockImplementation(async (_u: string, _s: string, req: AiRequest) => {
      requests.push(req);
      running++;
      peak = Math.max(peak, running);
      try {
        return requests.length === 1 ? await gate.promise : decision("segunda");
      } finally {
        running--;
      }
    });

    const first = handleFlowStep(reply("A", "mA"));
    await tick();
    expect(h.callN8n).toHaveBeenCalledTimes(1);
    addMessage({ runId: "run1", direction: "IN", nodeId: "in:mB", kind: "reply", text: "B" });
    await handleFlowStep(reply("B", "mB")); // busy: deferred, not dropped, not concurrent
    expect(h.callN8n).toHaveBeenCalledTimes(1);
    const deferredJob = h.queueAdd.mock.calls.find((c) => c[0] === "flow-step");
    expect(deferredJob).toBeTruthy();
    expect(deferredJob![1].event).toMatchObject({ kind: "reply", text: "B", mid: "mB" });
    expect(deferredJob![2].delay).toBeGreaterThan(0);

    gate.resolve(decision("primera"));
    await first;
    expect(sentTexts()).toEqual(["primera"]);

    await handleFlowStep(deferredJob![1]); // the queue hands it back
    expect(peak).toBe(1);
    expect(sentTexts()).toEqual(["primera", "segunda"]);
    // each turn sees its own message exactly once, in order, and not the later one
    expect(requests[0].conversation.map((m) => m.text)).toEqual(["¿Sector?", "A"]);
    expect(requests[1].conversation.map((m) => m.text)).toEqual(["¿Sector?", "A", "primera", "B"]);
    expect(requests[1].conversation.map((m) => m.from)).toEqual(["bot", "lead", "bot", "lead"]);
    expect([...h.state.redis.keys()].some((k) => k.startsWith("flowlock"))).toBe(false);
  });

  it("Manuel takes over during the call: nothing is sent, saved or notified afterwards (write with message, and decide into notify)", async () => {
    for (const mode of ["write", "decide"] as const) {
      vi.clearAllMocks();
      h.state.graph = aiGraph(mode, "notify");
      seedRun();
      h.state.redis.clear();
      h.state.messages = [];
      addMessage({ runId: "run1", direction: "IN", nodeId: "in:mA", kind: "reply", text: "A" });
      h.reserve.mockResolvedValue({ allowed: true });
      const gate = deferred<AiDecision>();
      h.callN8n.mockImplementation(() => gate.promise);
      const job = handleFlowStep(reply("A", "mA"));
      await tick();
      // pauseRunsForManual: status PAUSED and stepCount bumped
      Object.assign(h.state.run, { status: "PAUSED", stepCount: 4 });
      gate.resolve({ kind: "branch", branch: "viable", message: mode === "write" ? "Perfecto" : null, fields: { a: "b" }, costUsd: 0.01 });
      await job;
      expect(h.send).not.toHaveBeenCalled();
      expect(h.prisma.lead.create).not.toHaveBeenCalled();
      expect(h.prisma.lead.update).not.toHaveBeenCalled();
      expect(h.prisma.operationalEvent.create).not.toHaveBeenCalled();
      expect(h.queueAdd).not.toHaveBeenCalled();
      // the spend of the call that was made is still recorded
      expect(h.record).toHaveBeenCalledWith("ws1", 0.01);
      expect(h.state.run.status).toBe("PAUSED");
      expect(h.state.run.stepCount).toBe(4);
    }
  });

  it("a retry after the message went out reuses the first answer and never sends a different one", async () => {
    addMessage({ runId: "run1", direction: "IN", nodeId: "in:mA", kind: "reply", text: "A" });
    h.callN8n.mockResolvedValueOnce(decision("M1")).mockResolvedValueOnce(decision("M2"));
    h.state.failNextCas = true; // the save fails after Meta accepted the message
    await expect(handleFlowStep(reply("A", "mA"))).rejects.toThrow("db hiccup");
    expect(sentTexts()).toEqual(["M1"]);
    await handleFlowStep(reply("A", "mA"));
    expect(h.callN8n).toHaveBeenCalledTimes(1);
    expect(sentTexts()).toEqual(["M1"]);
    expect(h.state.run.status).toBe("WAITING");
    expect(h.state.run.aiTurns).toBe(2);
  });

  it("without a signing secret the block errors out and n8n is not called", async () => {
    h.state.secret = null;
    addMessage({ runId: "run1", direction: "IN", nodeId: "in:mA", kind: "reply", text: "A" });
    await handleFlowStep(reply("A", "mA"));
    expect(h.callN8n).not.toHaveBeenCalled();
    expect(h.reserve).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.state.run.status).toBe("DONE");
  });

  it("with the cap reached n8n is not called and nothing is sent", async () => {
    h.reserve.mockResolvedValue({ allowed: false, reason: "cap" });
    addMessage({ runId: "run1", direction: "IN", nodeId: "in:mA", kind: "reply", text: "A" });
    await handleFlowStep(reply("A", "mA"));
    expect(h.callN8n).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.state.run.status).toBe("DONE");
  });

  it("a failed call is still recorded as a call (cost 0)", async () => {
    addMessage({ runId: "run1", direction: "IN", nodeId: "in:mA", kind: "reply", text: "A" });
    h.callN8n.mockResolvedValue({ kind: "error", reason: "timeout", costUsd: 0 });
    await handleFlowStep(reply("A", "mA"));
    expect(h.record).toHaveBeenCalledWith("ws1", 0);
    expect(h.send).not.toHaveBeenCalled();
  });

  it("a flow without AI blocks takes no lock and touches no Redis", async () => {
    h.state.graph = {
      schema: 1,
      start: "q",
      nodes: {
        q: { type: "question", data: { text: "?", field: "f", choices: [], timeoutMinutes: 0 }, out: { answer: "end" } },
        end: { type: "end", data: {}, out: {} },
      },
    };
    seedRun({ currentNodeId: "q", waitingNodeId: "q" });
    await handleFlowStep({ runId: "run1", event: { kind: "reply", text: "x", nodeId: "q", at: new Date().toISOString() } });
    expect(h.state.redis.size).toBe(0);
    expect(h.state.run.status).toBe("DONE");
  });

  it("three messages in a row get one answer that reads all three, whatever order their jobs run in", async () => {
    for (const t of ["A", "B", "C"]) addMessage({ runId: "run1", direction: "IN", nodeId: `in:m${t}`, kind: "reply", text: t });
    h.callN8n.mockResolvedValue(decision("una sola"));
    await handleFlowStep(reply("B", "mB"));
    await handleFlowStep(reply("C", "mC"));
    await handleFlowStep(reply("A", "mA"));
    expect(h.callN8n).toHaveBeenCalledTimes(1);
    expect((h.callN8n.mock.calls[0][2] as AiRequest).conversation.map((m) => m.text)).toEqual(["¿Sector?", "A", "B", "C"]);
    expect(sentTexts()).toEqual(["una sola"]);
    expect(h.state.run.aiTurns).toBe(2);
  });

  it("an answer in parts: a retry sends only the missing part, and nothing more once Manuel takes over", async () => {
    const pauses: number[] = [];
    const timers = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
      pauses.push(ms ?? 0);
      queueMicrotask(fn);
      return 0;
    }) as unknown as typeof setTimeout);
    try {
      addMessage({ runId: "run1", direction: "IN", nodeId: "in:mA", kind: "reply", text: "A" });
      h.callN8n.mockResolvedValue(decision("uno\n\ndos\n\ntres"));
      h.send.mockImplementationOnce(async () => ({ message_id: "p1" })).mockImplementationOnce(async () => {
        throw new Error("network");
      });
      await expect(handleFlowStep(reply("A", "mA"))).rejects.toThrow("network");
      await handleFlowStep(reply("A", "mA"));
      expect(h.callN8n).toHaveBeenCalledTimes(1);
      expect(sentTexts()).toEqual(["uno", "dos", "dos", "tres"]); // the first "dos" never went out

      h.send.mockClear();
      addMessage({ runId: "run1", direction: "IN", nodeId: "in:mB", kind: "reply", text: "B" });
      h.send.mockImplementationOnce(async () => {
        Object.assign(h.state.run, { status: "PAUSED", stepCount: (h.state.run.stepCount as number) + 1 });
        return { message_id: "p2" };
      });
      await handleFlowStep(reply("B", "mB"));
      expect(sentTexts()).toEqual(["uno"]);
      expect(Math.max(...pauses)).toBeLessThanOrEqual(3_500);
    } finally {
      timers.mockRestore();
    }
  });

  it("a retry brought by a different message never reuses the first message's answer", async () => {
    addMessage({ runId: "run1", direction: "IN", nodeId: "in:mA", kind: "reply", text: "A" });
    h.callN8n.mockResolvedValueOnce(decision("para A")).mockResolvedValueOnce(decision("para B"));
    h.state.failNextCas = true; // the process "dies" after sending, before saving
    await expect(handleFlowStep(reply("A", "mA"))).rejects.toThrow("db hiccup");
    addMessage({ runId: "run1", direction: "IN", nodeId: "in:mB", kind: "reply", text: "B" });
    await handleFlowStep(reply("B", "mB")); // takes the lock first; the state is still the old one
    expect(h.callN8n).toHaveBeenCalledTimes(2);
    expect(sentTexts()).toContain("para A");
    expect(sentTexts().filter((t) => t === "para A")).toHaveLength(1);
  });

  it("the run lock is renewed before every AI call and a lost lock stops the step before calling or sending", async () => {
    const twoBlocks = aiGraph("decide");
    (twoBlocks.nodes as Record<string, unknown>).ai2 = {
      ...(twoBlocks.nodes.ai as object),
      out: { viable: "end", error: "end", noReply: "end" },
    };
    (twoBlocks.nodes.ai as { out: Record<string, string> }).out.viable = "ai2";
    h.state.graph = twoBlocks;
    seedRun({ status: "ACTIVE", waitingFor: null, waitingNodeId: null });
    let calls = 0;
    h.callN8n.mockImplementation(async () => {
      calls++;
      if (calls === 1) h.state.redis.set("flowlock_run1", "someone-else"); // the lock expired and was taken
      return { kind: "branch", branch: "viable", message: null, fields: {}, costUsd: 0.001 };
    });
    await handleFlowStep({ runId: "run1", event: { kind: "start" } });
    expect(h.state.renewals).toBe(1);
    expect(h.callN8n).toHaveBeenCalledTimes(1); // the second block did not call n8n
    expect(h.send).not.toHaveBeenCalled();
    expect(h.state.run.status).toBe("ACTIVE"); // nothing was saved
    const again = h.queueAdd.mock.calls.find((c) => c[0] === "flow-step");
    expect(again![1]).toMatchObject({ runId: "run1", deferrals: 1 });
    // and the other holder's lock is not released by us
    expect(h.state.redis.get("flowlock_run1")).toBe("someone-else");
  });

  it("slot deferrals do not count; a step that stays blocked by the lock is dropped loudly, not silently", async () => {
    addMessage({ runId: "run1", direction: "IN", nodeId: "in:mA", kind: "reply", text: "A" });
    takeAiSlot();
    takeAiSlot();
    try {
      await handleFlowStep({ ...reply("A", "mA"), deferrals: 500 });
      expect(h.queueAdd.mock.calls.find((c) => c[0] === "flow-step")![1].deferrals).toBe(500);
      expect(h.prisma.operationalEvent.create).not.toHaveBeenCalled();
    } finally {
      releaseAiSlot();
      releaseAiSlot();
    }
    h.queueAdd.mockClear();
    h.state.redis.set("flowlock_run1", "someone-else");
    await handleFlowStep({ ...reply("A", "mA"), deferrals: 200 });
    expect(h.queueAdd).not.toHaveBeenCalled();
    expect(h.prisma.operationalEvent.create).toHaveBeenCalledTimes(1);
    expect(h.prisma.lead.create.mock.calls.length + h.prisma.lead.update.mock.calls.length).toBe(1);
    const data = (h.prisma.lead.create.mock.calls[0] ?? h.prisma.lead.update.mock.calls[0])[0].data;
    expect(data.needsManuel).toBe(true);
  });

  it("the same reply job run again after its state was saved does nothing (but a failed save is retried)", async () => {
    addMessage({ runId: "run1", direction: "IN", nodeId: "in:mA", kind: "reply", text: "A" });
    h.callN8n.mockResolvedValue(decision("uno"));
    h.state.failNextCas = true;
    await expect(handleFlowStep(reply("A", "mA"))).rejects.toThrow("db hiccup");
    expect(h.state.run.aiLastReplyMid).toBeNull();
    await handleFlowStep(reply("A", "mA")); // retry of the failed save: runs
    expect(h.state.run.aiLastReplyMid).toBe("mA");
    await handleFlowStep(reply("A", "mA")); // replay after the save: dropped
    expect(h.callN8n).toHaveBeenCalledTimes(1);
    expect(sentTexts()).toEqual(["uno"]);
  });
});
