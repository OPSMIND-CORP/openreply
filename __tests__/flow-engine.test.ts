import { describe, it, expect } from "vitest";
import type { FlowGraph, FlowNode } from "@/lib/flows/graph";
import type { AiDecision } from "@/lib/flows/ai";
import {
  advance,
  MAX_STEPS_PER_ADVANCE,
  type AiTurnInput,
  type EngineEffects,
  type EngineEvent,
  type OutboundMessage,
  type RunState,
} from "@/lib/flows/engine";

const NOW = new Date("2026-12-20T12:00:00Z");
const end: FlowNode = { type: "end", data: {}, out: {} };

function fakeFx(
  opts: { sendResult?: "sent" | "windowClosed" | "failed"; ai?: AiDecision[] } = {}
) {
  const aiCalls: { nodeId: string; attempt: number; input: AiTurnInput }[] = [];
  const sent: { msg: OutboundMessage; nodeId: string }[] = [];
  const scheduled: { ev: EngineEvent; ms: number }[] = [];
  const notes: string[] = [];
  const fields: Record<string, string>[] = [];
  const fx: EngineEffects = {
    async send(msg, nodeId) {
      const r = opts.sendResult ?? "sent";
      if (r === "sent") sent.push({ msg, nodeId });
      return r;
    },
    async schedule(ev, ms) {
      scheduled.push({ ev, ms });
    },
    async setLeadFields(f) {
      fields.push(f);
    },
    async notifyManuel(n) {
      notes.push(n);
    },
    async markNeedsManuel() {},
    async followsAccount() {
      return true;
    },
    async callAi(nodeId, attempt, input) {
      aiCalls.push({ nodeId, attempt, input });
      return opts.ai?.shift() ?? { kind: "error", reason: "no scripted answer", costUsd: 0 };
    },
    now: () => NOW,
  };
  return { fx, sent, scheduled, notes, fields, aiCalls };
}

function run(over: Partial<RunState> = {}): RunState {
  return {
    id: "r1",
    nodeId: "q",
    status: "ACTIVE",
    waitingFor: null,
    lastInboundAt: NOW,
    resourceSentAt: null,
    waitUntil: null,
    vars: {},
    stepCount: 0,
    aiTurns: 0,
    aiLastReplyMid: null,
    result: null,
    ...over,
  };
}

const question: FlowNode = {
  type: "question",
  data: {
    text: "Sector?",
    field: "sector",
    choices: [{ label: "Reformas" }, { label: "Obra nueva" }],
    timeoutMinutes: 30,
  },
  out: { choice0: "a", choice1: "b", other: "c", noReply: "d" },
};
const resourceNode: FlowNode = {
  type: "resource",
  data: { text: "Guide", label: "Get", url: "https://x.test/g" },
  out: { next: "end" },
};

function qGraph(): FlowGraph {
  const mk = (id: string): FlowNode => ({ type: "text", data: { text: id }, out: { next: "end" } });
  return {
    schema: 1,
    start: "q",
    promisedResourceNodeId: "res",
    nodes: { q: question, a: mk("A"), b: mk("B"), c: mk("C"), d: mk("D"), res: resourceNode, end },
  };
}

describe("flow engine", () => {
  it("question: a choice reply exits by that choice and stores the field", async () => {
    const f = fakeFx();
    const waiting = await advance(qGraph(), run(), { kind: "start" }, f.fx);
    expect(waiting.status).toBe("WAITING");
    expect(waiting.waitingFor).toBe("reply");
    expect(f.scheduled[0]).toEqual({
      ev: { kind: "timer", nodeId: "q", token: 1 },
      ms: 30 * 60_000,
    });
    const out = await advance(qGraph(), waiting, { kind: "reply", text: " obra NUEVA ", at: NOW }, f.fx);
    expect(out.status).toBe("DONE");
    expect(out.vars.sector).toBe("obra NUEVA");
    expect(f.fields).toEqual([{ sector: "obra NUEVA" }]);
    expect(f.sent.map((s) => (s.msg as { text: string }).text)).toEqual(["Sector?", "B"]);
  });

  it("question without reply exits by noReply (and a stale timer is ignored)", async () => {
    const f = fakeFx();
    const waiting = await advance(qGraph(), run(), { kind: "start" }, f.fx);
    const stale = await advance(qGraph(), waiting, { kind: "timer", nodeId: "other", token: waiting.stepCount }, f.fx);
    expect(stale.status).toBe("WAITING");
    const out = await advance(qGraph(), waiting, { kind: "timer", nodeId: "q", token: waiting.stepCount }, f.fx);
    expect(f.sent.at(-1)?.nodeId).toBe("d");
    expect(out.status).toBe("DONE");
  });

  it("the promised resource is never sent twice", async () => {
    const f = fakeFx();
    const g = qGraph();
    const sentAt = new Date("2026-12-20T11:00:00Z");
    const s = run({ nodeId: "q", status: "WAITING", waitingFor: "reply", resourceSentAt: sentAt });
    const out = await advance(g, s, { kind: "resourceRequest", at: NOW }, f.fx);
    expect(f.sent).toHaveLength(0);
    expect(out.resourceSentAt).toEqual(sentAt);
    // reaching the resource node normally skips the send too
    const g2: FlowGraph = { ...g, start: "res" };
    const out2 = await advance(g2, run({ nodeId: "res", resourceSentAt: sentAt }), { kind: "start" }, f.fx);
    expect(f.sent).toHaveLength(0);
    expect(out2.status).toBe("DONE");
  });

  it("asking for the resource mid-flow sends it and keeps waiting on the same question", async () => {
    const f = fakeFx();
    const s = run({ status: "WAITING", waitingFor: "reply" });
    const out = await advance(qGraph(), s, { kind: "resourceRequest", at: NOW }, f.fx);
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0].nodeId).toBe("res");
    expect(out.resourceSentAt).toEqual(NOW);
    expect(out.nodeId).toBe("q");
    expect(out.status).toBe("WAITING");
    expect(out.waitingFor).toBe("reply");
  });

  it("a paused run sends nothing, not even the rescue resource", async () => {
    const f = fakeFx();
    const s = run({ status: "PAUSED" });
    for (const ev of [
      { kind: "resourceRequest", at: NOW },
      { kind: "reply", text: "hi", at: NOW },
      { kind: "timer", nodeId: "q", token: 0 },
    ] as EngineEvent[]) {
      const out = await advance(qGraph(), s, ev, f.fx);
      expect(out.status).toBe("PAUSED");
    }
    expect(f.sent).toHaveLength(0);
  });

  it("notify pauses the run and tells Manuel", async () => {
    const f = fakeFx();
    const g: FlowGraph = {
      schema: 1,
      start: "n",
      nodes: { n: { type: "notify", data: { note: "look at this" }, out: {} } },
    };
    const out = await advance(g, run({ nodeId: "n" }), { kind: "start" }, f.fx);
    expect(out.status).toBe("PAUSED");
    expect(f.notes).toEqual(["look at this"]);
  });

  it("a loop without a wait is cut at MAX_STEPS_PER_ADVANCE and fails", async () => {
    const f = fakeFx();
    const g: FlowGraph = {
      schema: 1,
      start: "x",
      nodes: {
        x: { type: "setResult", data: { result: "viable" }, out: { next: "y" } },
        y: { type: "setResult", data: { result: "no_viable" }, out: { next: "x" } },
      },
    };
    const out = await advance(g, run({ nodeId: "x" }), { kind: "start" }, f.fx);
    expect(out.status).toBe("FAILED");
    expect(out.stepCount).toBe(MAX_STEPS_PER_ADVANCE);
  });

  it("outside the window nothing is sent: exits by windowClosed or the run is ABANDONED", async () => {
    const f = fakeFx({ sendResult: "windowClosed" });
    const abandoned = await advance(qGraph(), run(), { kind: "start" }, f.fx);
    expect(abandoned.status).toBe("ABANDONED");
    // a wait node with windowClosed: the window is closed on wake-up
    const g: FlowGraph = {
      schema: 1,
      start: "w",
      nodes: {
        w: { type: "wait", data: { minutes: 60 }, out: { next: "end", windowClosed: "res" } },
        res: resourceNode,
        end,
      },
    };
    const old = new Date(NOW.getTime() - 25 * 3600_000);
    const s = run({ nodeId: "w", status: "WAITING", waitingFor: "timer", lastInboundAt: old });
    const g2 = fakeFx();
    const out = await advance(g, s, { kind: "timer", nodeId: "w", token: 0 }, g2.fx);
    expect(g2.sent[0].nodeId).toBe("res");
    expect(out.status).toBe("DONE");
  });

  it("viable in the call template: gets the booking and then the resource", async () => {
    const f = fakeFx();
    const g: FlowGraph = {
      schema: 1,
      start: "q",
      promisedResourceNodeId: "res",
      nodes: {
        q: {
          type: "question",
          data: { text: "Sector?", field: "sector", choices: [], timeoutMinutes: 60 },
          out: { answer: "check", noReply: "res" },
        },
        check: {
          type: "condition",
          data: { rules: [{ field: "sector", op: "contains", value: "construccion" }] },
          out: { rule0: "call", else: "res" },
        },
        call: {
          type: "booking",
          data: { text: "Book", label: "Book", url: "https://cal.test/x", setResult: "viable" },
          out: { next: "res" },
        },
        res: resourceNode,
        end,
      },
    };
    const w = await advance(g, run(), { kind: "start" }, f.fx);
    const out = await advance(g, w, { kind: "reply", text: "Construcción", at: NOW }, f.fx);
    expect(f.sent.map((s) => s.nodeId)).toEqual(["q", "call", "res"]);
    expect(out.result).toBe("viable");
    expect(out.resourceSentAt).toEqual(NOW);
    expect(out.status).toBe("DONE");
  });

  it("a stale tap on an old button is ignored", async () => {
    const f = fakeFx();
    const g: FlowGraph = {
      schema: 1,
      start: "m",
      nodes: {
        m: {
          type: "message",
          data: { text: "Hi", links: [], choices: [{ label: "Yes" }] },
          out: { choice0: "q" },
        },
        q: question,
        a: end,
        b: end,
        c: end,
        d: end,
        end,
      },
    };
    const w = await advance(g, run({ nodeId: "m" }), { kind: "start" }, f.fx);
    const moved = await advance(g, w, { kind: "tap", choiceIndex: 0, nodeId: "m", at: NOW }, f.fx);
    expect(moved.nodeId).toBe("q");
    const sentBefore = f.sent.length;
    const again = await advance(g, moved, { kind: "tap", choiceIndex: 0, nodeId: "m", at: NOW }, f.fx);
    expect(again.nodeId).toBe("q");
    expect(again.stepCount).toBe(moved.stepCount);
    expect(f.sent).toHaveLength(sentBefore);
  });

  it("a stale timer is ignored after the run moved on", async () => {
    const f = fakeFx();
    const w = await advance(qGraph(), run(), { kind: "start" }, f.fx);
    const token = w.stepCount;
    const moved = await advance(qGraph(), w, { kind: "reply", text: "Reformas", at: NOW }, f.fx);
    expect(moved.status).toBe("DONE");
    const w2 = { ...w, stepCount: token + 3 };
    const out = await advance(qGraph(), w2, { kind: "timer", nodeId: "q", token }, f.fx);
    expect(out).toEqual(w2);
  });

  it("resume after notify continues to the next block", async () => {
    const f = fakeFx();
    const g: FlowGraph = {
      schema: 1,
      start: "n",
      nodes: {
        n: { type: "notify", data: { note: "x" }, out: { next: "res" } },
        res: resourceNode,
        end,
      },
    };
    const paused = await advance(g, run({ nodeId: "n" }), { kind: "start" }, f.fx);
    expect(paused.status).toBe("PAUSED");
    const out = await advance(g, paused, { kind: "resume" }, f.fx);
    expect(f.sent.map((s) => s.nodeId)).toEqual(["res"]);
    expect(out.status).toBe("DONE");
  });

  it("resume of a run paused before its first step sends that step", async () => {
    const f = fakeFx();
    const paused = run({ status: "PAUSED", waitingFor: null });
    const out = await advance(qGraph(), paused, { kind: "resume" }, f.fx);
    expect(f.sent).toHaveLength(1);
    expect(out.status).toBe("WAITING");
    expect(out.waitingFor).toBe("reply");
  });

  it("resume re-arms the question timer", async () => {
    const f = fakeFx();
    const w = await advance(qGraph(), run(), { kind: "start" }, f.fx);
    f.scheduled.length = 0;
    const paused: RunState = { ...w, status: "PAUSED" };
    const out = await advance(qGraph(), paused, { kind: "resume" }, f.fx);
    expect(out.status).toBe("WAITING");
    expect(out.waitingFor).toBe("reply");
    expect(f.scheduled).toEqual([
      { ev: { kind: "timer", nodeId: "q", token: w.stepCount }, ms: 30 * 60_000 },
    ]);
    // past its deadline: behaves as the timer firing now
    const late: RunState = { ...paused, waitUntil: new Date(NOW.getTime() - 1000) };
    const out2 = await advance(qGraph(), late, { kind: "resume" }, f.fx);
    expect(f.sent.at(-1)?.nodeId).toBe("d");
    expect(out2.status).toBe("DONE");
  });
});

// ─── AI block ───────────────────────────────────────────────────────────────────

const aiNode = (over: Partial<Extract<FlowNode, { type: "ai" }>["data"]> = {}): FlowNode => ({
  type: "ai",
  data: {
    webhookUrl: "https://n8n.test/hook",
    mode: "write",
    instructions: "Cualifica",
    branches: ["viable", "no_viable"],
    timeoutMinutes: 30,
    ...over,
  },
  out: { viable: "v", no_viable: "nv", error: "err", noReply: "nr" },
});

function aiGraph(data: Parameters<typeof aiNode>[0] = {}): FlowGraph {
  const mk = (t: string): FlowNode => ({ type: "text", data: { text: t }, out: { next: "end" } });
  return {
    schema: 1,
    start: "ai",
    promisedResourceNodeId: "res",
    nodes: { ai: aiNode(data), v: mk("V"), nv: mk("NV"), err: mk("ERR"), nr: mk("NR"), res: resourceNode, end },
  };
}

const dec = {
  reply: (message: string, fields: Record<string, string> = {}): AiDecision => ({
    kind: "reply",
    message,
    fields,
    costUsd: 0.001,
  }),
  branch: (branch: string, message: string | null = null, fields: Record<string, string> = {}): AiDecision => ({
    kind: "branch",
    branch,
    message,
    fields,
    costUsd: 0.001,
  }),
  resource: (message: string | null = null): AiDecision => ({
    kind: "resourceRequest",
    message,
    fields: {},
    costUsd: 0.001,
  }),
  error: (): AiDecision => ({ kind: "error", reason: "bad", costUsd: 0 }),
};
const texts = (f: { sent: { msg: OutboundMessage }[] }) =>
  f.sent.map((s) => (s.msg as { text: string }).text);

describe("flow engine: AI block", () => {
  it("write: sends, waits for the reply with a timer, calls again with it and leaves by the branch", async () => {
    const f = fakeFx({ ai: [dec.reply("¿Qué sector?"), dec.branch("viable", null, { sector: "reformas" })] });
    const w = await advance(aiGraph(), run({ nodeId: "ai" }), { kind: "start" }, f.fx);
    expect(texts(f)).toEqual(["¿Qué sector?"]);
    expect(w.status).toBe("WAITING");
    expect(w.waitingFor).toBe("reply");
    expect(w.aiTurns).toBe(1);
    expect(f.scheduled).toEqual([{ ev: { kind: "timer", nodeId: "ai", token: w.stepCount }, ms: 30 * 60_000 }]);

    const out = await advance(aiGraph(), w, { kind: "reply", text: "reformas", nodeId: "ai", at: NOW }, f.fx);
    expect(f.aiCalls[1].input.trigger).toEqual({ text: "reformas", mid: undefined });
    // every turn is a new step: the send claim and the timer token stay unique
    expect(f.aiCalls[1].attempt).toBeGreaterThan(f.aiCalls[0].attempt);
    expect(out.stepCount).toBeGreaterThan(w.stepCount);
    expect(out.vars.sector).toBe("reformas");
    expect(f.fields).toContainEqual({ sector: "reformas" });
    expect(out.result).toBe("viable");
    expect(texts(f)).toEqual(["¿Qué sector?", "V"]);
    expect(out.status).toBe("DONE");

    // the timer of the first turn is stale once the reply was handled
    const stale = await advance(aiGraph(), { ...w, stepCount: out.stepCount }, { kind: "timer", nodeId: "ai", token: w.stepCount }, f.fx);
    expect(stale.status).toBe("WAITING");
  });

  it("a branch that comes with a valid message sends it first; no_viable also sets the result", async () => {
    const f = fakeFx({ ai: [dec.branch("no_viable", "Gracias, lo verá Manuel")] });
    const out = await advance(aiGraph(), run({ nodeId: "ai" }), { kind: "start" }, f.fx);
    expect(texts(f)).toEqual(["Gracias, lo verá Manuel", "NV"]);
    expect(out.result).toBe("no_viable");
  });

  it("an error answer sends nothing and leaves by error", async () => {
    const f = fakeFx({ ai: [dec.error()] });
    const out = await advance(aiGraph(), run({ nodeId: "ai" }), { kind: "start" }, f.fx);
    expect(texts(f)).toEqual(["ERR"]);
    expect(out.status).toBe("DONE");
  });

  it("decide mode never sends the model's message", async () => {
    const f = fakeFx({ ai: [dec.branch("viable", "texto que no debe salir")] });
    await advance(aiGraph({ mode: "decide" }), run({ nodeId: "ai" }), { kind: "start" }, f.fx);
    expect(texts(f)).toEqual(["V"]);
  });

  it("the person asks for the resource while the AI is talking: gets it once and the conversation goes on", async () => {
    const f = fakeFx({ ai: [dec.reply("¿Sector?"), dec.resource("Te la paso"), dec.reply("¿Y ahora?")] });
    const w = await advance(aiGraph(), run({ nodeId: "ai" }), { kind: "start" }, f.fx);
    // the engine path (keyword): resource goes out, still waiting in the AI block
    const afterKeyword = await advance(aiGraph(), w, { kind: "resourceRequest", at: NOW }, f.fx);
    expect(f.sent.map((s) => s.nodeId)).toEqual(["ai", "res"]);
    expect(afterKeyword.status).toBe("WAITING");
    expect(afterKeyword.nodeId).toBe("ai");
    expect(afterKeyword.aiTurns).toBe(w.aiTurns);
    // the model says pide_recurso afterwards: not sent a second time, still waiting
    const out = await advance(aiGraph(), afterKeyword, { kind: "reply", text: "pásame la guía", nodeId: "ai", at: NOW }, f.fx);
    expect(f.sent.filter((s) => s.nodeId === "res")).toHaveLength(1);
    expect(out.status).toBe("WAITING");
    expect(out.waitingFor).toBe("reply");
    expect(out.nodeId).toBe("ai");
    expect(f.scheduled.at(-1)?.ev).toEqual({ kind: "timer", nodeId: "ai", token: out.stepCount });
  });

  it("pide_recurso delivers the promised resource when it was not sent, and with none to deliver it still waits", async () => {
    const f = fakeFx({ ai: [dec.resource()] });
    const out = await advance(aiGraph(), run({ nodeId: "ai" }), { kind: "start" }, f.fx);
    expect(f.sent.map((s) => s.nodeId)).toEqual(["res"]);
    expect(out.resourceSentAt).toEqual(NOW);
    expect(out.status).toBe("WAITING");

    const g = aiGraph();
    delete g.promisedResourceNodeId;
    const f2 = fakeFx({ ai: [dec.resource()] });
    const out2 = await advance(g, run({ nodeId: "ai" }), { kind: "start" }, f2.fx);
    expect(f2.sent).toHaveLength(0);
    expect(out2.status).toBe("WAITING");
    expect(out2.waitingFor).toBe("reply");
  });

  it("turns exhausted: the AI reads the last reply only to decide, says nothing more and always leaves the block", async () => {
    const g = aiGraph({ maxTurns: 2 });
    const endings: [AiDecision, string][] = [
      [dec.branch("viable"), "V"],
      [{ kind: "error", reason: "http_502", costUsd: 0 }, "NR"],
      [dec.reply("otra pregunta"), "NR"], // never sent: no turns left
    ];
    for (const [ending, exit] of endings) {
      const f = fakeFx({ ai: [dec.reply("uno"), dec.reply("dos"), ending] });
      let s = await advance(g, run({ nodeId: "ai" }), { kind: "start" }, f.fx);
      s = await advance(g, s, { kind: "reply", text: "a", nodeId: "ai", at: NOW }, f.fx);
      expect(s.aiTurns).toBe(2);
      s = await advance(g, s, { kind: "reply", text: "b", nodeId: "ai", at: NOW }, f.fx);
      expect(f.aiCalls.map((c) => c.input.mode)).toEqual(["write", "write", "decide"]);
      expect(texts(f)).toEqual(["uno", "dos", exit]);
      expect(s.status).toBe("DONE");
    }
  });

  it("no reply in time leaves by noReply; entering the block again resets the turns", async () => {
    const f = fakeFx({ ai: [dec.reply("uno")] });
    const w = await advance(aiGraph(), run({ nodeId: "ai", aiTurns: 3 }), { kind: "start" }, f.fx);
    expect(w.aiTurns).toBe(1);
    const out = await advance(aiGraph(), w, { kind: "timer", nodeId: "ai", token: w.stepCount }, f.fx);
    expect(texts(f)).toEqual(["uno", "NR"]);
    expect(out.status).toBe("DONE");
  });

  it("resume: a wait is re-armed like a question; paused before the first call it runs that call", async () => {
    const f = fakeFx({ ai: [dec.reply("uno"), dec.reply("primera")] });
    const w = await advance(aiGraph(), run({ nodeId: "ai" }), { kind: "start" }, f.fx);
    f.scheduled.length = 0;
    const out = await advance(aiGraph(), { ...w, status: "PAUSED" }, { kind: "resume" }, f.fx);
    expect(out.status).toBe("WAITING");
    expect(out.waitingFor).toBe("reply");
    expect(f.aiCalls).toHaveLength(1);
    expect(f.scheduled).toEqual([{ ev: { kind: "timer", nodeId: "ai", token: w.stepCount }, ms: 30 * 60_000 }]);

    const f2 = fakeFx({ ai: [dec.reply("primera")] });
    const out2 = await advance(aiGraph(), run({ nodeId: "ai", status: "PAUSED" }), { kind: "resume" }, f2.fx);
    expect(f2.aiCalls).toHaveLength(1);
    expect(texts(f2)).toEqual(["primera"]);
    expect(out2.status).toBe("WAITING");
  });

  it("a paused run never calls the AI", async () => {
    const f = fakeFx({ ai: [dec.reply("x")] });
    const w = run({ nodeId: "ai", status: "PAUSED", waitingFor: "reply" });
    await advance(aiGraph(), w, { kind: "reply", text: "hola", nodeId: "ai", at: NOW }, f.fx);
    expect(f.aiCalls).toHaveLength(0);
  });

  it("a replayed reply job (same mid, after its state was saved) is dropped: no second call, cost or message", async () => {
    const f = fakeFx({ ai: [dec.reply("uno"), dec.reply("dos"), dec.reply("tres")] });
    const w = await advance(aiGraph(), run({ nodeId: "ai" }), { kind: "start" }, f.fx);
    const ev = { kind: "reply", text: "hola", nodeId: "ai", mid: "m1", at: NOW } as const;
    const s1 = await advance(aiGraph(), w, ev, f.fx);
    expect(s1.aiLastReplyMid).toBe("m1");
    expect(f.aiCalls).toHaveLength(2);
    const replay = await advance(aiGraph(), s1, ev, f.fx);
    expect(f.aiCalls).toHaveLength(2);
    expect(texts(f)).toEqual(["uno", "dos"]);
    expect(replay).toEqual(s1);
    // a different message (a deferred one, or the retry of a turn whose save failed: state without the mid) still works
    await advance(aiGraph(), s1, { ...ev, mid: "m2" }, f.fx);
    await advance(aiGraph(), w, ev, f.fx);
    expect(f.aiCalls).toHaveLength(4);
  });
});

describe("flow engine: audio block", () => {
  const audioGraph = (out: { next: string; error?: string }): FlowGraph => ({
    schema: 1,
    start: "au",
    nodes: {
      au: { type: "audio", data: { audioId: "audio_1" }, out },
      ok: { type: "text", data: { text: "sigue" }, out: { next: "end" } },
      bad: { type: "text", data: { text: "fallo" }, out: { next: "end" } },
      end,
    },
  });

  it("sends the audio with the step's own attempt number and goes on by next", async () => {
    const f = fakeFx();
    const out = await advance(audioGraph({ next: "ok", error: "bad" }), run({ nodeId: "au", stepCount: 4 }), { kind: "start" }, f.fx);
    expect(f.sent[0]).toEqual({ msg: { kind: "audio", audioId: "audio_1" }, nodeId: "au" });
    expect(f.sent.map((s) => s.nodeId)).toEqual(["au", "ok"]);
    expect(out.status).toBe("DONE");
  });

  it("a permanent failure does not kill the conversation: error exit if connected, otherwise next", async () => {
    for (const [out, expected] of [
      [{ next: "ok", error: "bad" }, "bad"],
      [{ next: "ok" }, "ok"],
    ] as const) {
      const sent: string[] = [];
      const f = fakeFx();
      const base = f.fx.send;
      f.fx.send = async (msg, nodeId, attempt) => {
        if (msg.kind === "audio") return "failed";
        sent.push(nodeId);
        return base(msg, nodeId, attempt);
      };
      const res = await advance(audioGraph(out), run({ nodeId: "au" }), { kind: "start" }, f.fx);
      expect(sent).toEqual([expected]);
      expect(res.status).toBe("DONE");
    }
  });

  it("outside the 24 h window the run is abandoned like for any other block", async () => {
    const f = fakeFx({ sendResult: "windowClosed" });
    const res = await advance(audioGraph({ next: "ok", error: "bad" }), run({ nodeId: "au" }), { kind: "start" }, f.fx);
    expect(res.status).toBe("ABANDONED");
    expect(f.sent).toHaveLength(0);
  });
});
