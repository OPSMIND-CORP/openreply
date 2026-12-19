import { describe, it, expect } from "vitest";
import type { FlowGraph, FlowNode } from "@/lib/flows/graph";
import {
  advance,
  MAX_STEPS_PER_ADVANCE,
  type EngineEffects,
  type EngineEvent,
  type OutboundMessage,
  type RunState,
} from "@/lib/flows/engine";

const NOW = new Date("2026-12-20T12:00:00Z");
const end: FlowNode = { type: "end", data: {}, out: {} };

function fakeFx(opts: { sendResult?: "sent" | "windowClosed" | "failed" } = {}) {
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
    now: () => NOW,
  };
  return { fx, sent, scheduled, notes, fields };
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
