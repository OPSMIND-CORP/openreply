import type { FlowGraph, FlowNode, NodeId } from "./graph";
import { DEFAULT_FOLLOW_PROMPT } from "./walk";

export type RunState = {
  id: string;
  nodeId: string;
  status: "ACTIVE" | "WAITING" | "PAUSED" | "DONE" | "FAILED" | "ABANDONED";
  waitingFor: "reply" | "tap" | "timer" | null;
  lastInboundAt: Date | null;
  resourceSentAt: Date | null;
  vars: Record<string, string>;
  stepCount: number;
  result: "viable" | "no_viable" | null;
};

export type EngineEvent =
  | { kind: "start" } // after the private reply, from the node after the first message
  | { kind: "reply"; text: string; quickReplyIndex?: number; at: Date }
  | { kind: "tap"; choiceIndex: number; at: Date }
  | { kind: "timer"; nodeId: string }
  | { kind: "resourceRequest"; at: Date };

export type OutboundMessage =
  | { kind: "text"; text: string }
  | {
      kind: "buttons";
      text: string;
      links: { label: string; url: string }[];
      choices: { label: string; payload: string }[];
    }
  | { kind: "quick"; text: string; choices: { label: string; payload: string }[] };

export type EngineEffects = {
  send(msg: OutboundMessage, nodeId: string): Promise<"sent" | "windowClosed" | "failed">;
  schedule(event: EngineEvent, delayMs: number): Promise<void>;
  setLeadFields(fields: Record<string, string>): Promise<void>;
  notifyManuel(note: string): Promise<void>;
  followsAccount(): Promise<boolean | null>;
  now(): Date;
};

export const MAX_STEPS_PER_ADVANCE = 25;

const TERMINAL = new Set<RunState["status"]>(["DONE", "FAILED", "ABANDONED"]);
const DAY_MS = 24 * 60 * 60 * 1000;

function norm(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .trim()
    .toLowerCase();
}

function payload(runId: string, nodeId: string, i: number): string {
  return `flow:${runId}:${nodeId}:${i}`;
}

function port(node: FlowNode, name: string): NodeId | undefined {
  return (node.out as Record<string, NodeId | undefined>)[name];
}

function matchChoice(choices: { label: string }[], text: string): number {
  const t = norm(text);
  return choices.findIndex((c) => norm(c.label) === t);
}

/**
 * Moves a run forward from one event until a block waits or the flow ends.
 * Pure over injected effects; never mutates the input state.
 */
export async function advance(
  g: FlowGraph,
  run: RunState,
  ev: EngineEvent,
  fx: EngineEffects
): Promise<RunState> {
  const s: RunState = { ...run, vars: { ...run.vars } };
  if (TERMINAL.has(s.status) || s.status === "PAUSED") return s;

  if (ev.kind === "resourceRequest") {
    const id = g.promisedResourceNodeId;
    const node = id ? g.nodes[id] : undefined;
    if (id && node && node.type === "resource" && !s.resourceSentAt) {
      const res = await fx.send(resourceMessage(node), id);
      if (res === "sent") s.resourceSentAt = fx.now();
    }
    return s;
  }

  let target: NodeId | undefined;

  if (ev.kind === "start") {
    if (s.status !== "ACTIVE") return s;
    target = s.nodeId;
  } else {
    if (s.status !== "WAITING") return s;
    const node = g.nodes[s.nodeId];
    if (!node) return fail(s);

    if (ev.kind === "timer") {
      if (ev.nodeId !== s.nodeId) return s;
      if (node.type === "question" && s.waitingFor === "reply") {
        s.waitingFor = null;
        target = port(node, "noReply");
        if (!target) return finish(s, "ABANDONED");
      } else if (node.type === "wait" && s.waitingFor === "timer") {
        s.waitingFor = null;
        const closed =
          !s.lastInboundAt || fx.now().getTime() - s.lastInboundAt.getTime() > DAY_MS;
        target = (closed && port(node, "windowClosed")) || port(node, "next");
        if (!target) return finish(s, "DONE");
      } else return s;
    } else if (ev.kind === "tap") {
      if (s.waitingFor !== "tap") return s;
      s.lastInboundAt = ev.at;
      if (node.type === "message") {
        if (!node.data.choices[ev.choiceIndex]) return s;
        target = port(node, `choice${ev.choiceIndex}`);
      } else if (node.type === "opening") {
        target = port(node, "next");
      } else if (node.type === "followGate") {
        if ((await fx.followsAccount()) === false) {
          const sent = await fx.send(followPrompt(s, s.nodeId, node), s.nodeId);
          if (sent !== "sent") return sendFailed(s, sent);
          return s; // still waiting for a tap
        }
        target = port(node, "next");
      } else return s;
      s.waitingFor = null;
      if (!target) return finish(s, "DONE");
    } else {
      // reply
      if (s.waitingFor !== "reply" && s.waitingFor !== "tap") return s;
      if (node.type === "question" && s.waitingFor === "reply") {
        s.lastInboundAt = ev.at;
        const choices = node.data.choices;
        let idx = -1;
        let text = ev.text.trim();
        if (ev.quickReplyIndex !== undefined && choices[ev.quickReplyIndex]) {
          idx = ev.quickReplyIndex;
          text = choices[idx].label;
        } else if (choices.length) {
          idx = matchChoice(choices, ev.text);
        }
        if (choices.length && idx < 0) target = port(node, "other") ?? port(node, "answer");
        else if (idx >= 0) target = port(node, `choice${idx}`) ?? port(node, "answer");
        else target = port(node, "answer");
        if (!target && choices.length && idx < 0) return s; // nowhere to send free text
        s.vars[node.data.field] = text;
        await fx.setLeadFields({ [node.data.field]: text });
        s.waitingFor = null;
        if (!target) return finish(s, "DONE");
      } else if (node.type === "message" && s.waitingFor === "tap") {
        const idx = matchChoice(node.data.choices, ev.text);
        if (idx < 0) return s;
        s.lastInboundAt = ev.at;
        s.waitingFor = null;
        target = port(node, `choice${idx}`);
        if (!target) return finish(s, "DONE");
      } else return s;
    }
  }

  s.status = "ACTIVE";
  return run_(g, s, target, fx);
}

function finish(s: RunState, status: RunState["status"]): RunState {
  return { ...s, status, waitingFor: null };
}
function fail(s: RunState): RunState {
  return finish(s, "FAILED");
}
function sendFailed(s: RunState, r: "windowClosed" | "failed"): RunState {
  return finish(s, r === "windowClosed" ? "ABANDONED" : "FAILED");
}
function wait(s: RunState, nodeId: NodeId, kind: "reply" | "tap" | "timer"): RunState {
  return { ...s, nodeId, status: "WAITING", waitingFor: kind };
}

function resourceMessage(node: Extract<FlowNode, { type: "resource" | "booking" }>): OutboundMessage {
  return {
    kind: "buttons",
    text: node.data.text,
    links: [{ label: node.data.label, url: node.data.url }],
    choices: [],
  };
}

function followPrompt(
  s: RunState,
  nodeId: NodeId,
  node: Extract<FlowNode, { type: "followGate" }>
): OutboundMessage {
  const d = DEFAULT_FOLLOW_PROMPT.comment;
  return {
    kind: "buttons",
    text: node.data.prompt || d.text,
    links: [],
    choices: [{ label: node.data.buttonLabel || d.buttonLabel, payload: payload(s.id, nodeId, 0) }],
  };
}

async function run_(
  g: FlowGraph,
  s: RunState,
  start: NodeId,
  fx: EngineEffects
): Promise<RunState> {
  let id: NodeId = start;
  for (let steps = 0; ; steps++) {
    const node = g.nodes[id];
    if (!node) return fail(s);
    if (steps >= MAX_STEPS_PER_ADVANCE) return fail({ ...s, nodeId: id });
    s.nodeId = id;
    s.stepCount++;

    let nextId: NodeId | undefined;
    const sendAndCheck = async (m: OutboundMessage): Promise<RunState | null> => {
      const r = await fx.send(m, id);
      return r === "sent" ? null : sendFailed(s, r);
    };

    switch (node.type) {
      case "trigger":
      case "setResult":
      case "text":
      case "links":
        if (node.type === "setResult") s.result = node.data.result;
        if (node.type === "text" || node.type === "links") {
          if (node.data.text) {
            const bad = await sendAndCheck({ kind: "text", text: node.data.text });
            if (bad) return bad;
          }
        }
        nextId = port(node, "next");
        break;
      case "opening": {
        const bad = await sendAndCheck({
          kind: "buttons",
          text: node.data.text,
          links: [],
          choices: [{ label: node.data.buttonLabel, payload: payload(s.id, id, 0) }],
        });
        if (bad) return bad;
        return wait(s, id, "tap");
      }
      case "followGate": {
        if ((await fx.followsAccount()) === false) {
          const bad = await sendAndCheck(followPrompt(s, id, node));
          if (bad) return bad;
          return wait(s, id, "tap");
        }
        nextId = port(node, "next");
        break;
      }
      case "message": {
        const { text, links, choices } = node.data;
        const msg: OutboundMessage =
          links.length || choices.length
            ? {
                kind: "buttons",
                text,
                links: links.map((l) => ({ label: l.label, url: l.url })),
                choices: choices.map((c, i) => ({ label: c.label, payload: payload(s.id, id, i) })),
              }
            : { kind: "text", text };
        const bad = await sendAndCheck(msg);
        if (bad) return bad;
        if (choices.length) return wait(s, id, "tap");
        nextId = port(node, "next");
        break;
      }
      case "question": {
        const { text, choices } = node.data;
        const bad = await sendAndCheck(
          choices.length
            ? {
                kind: "quick",
                text,
                choices: choices.map((c, i) => ({ label: c.label, payload: payload(s.id, id, i) })),
              }
            : { kind: "text", text }
        );
        if (bad) return bad;
        if (node.data.timeoutMinutes > 0) {
          await fx.schedule({ kind: "timer", nodeId: id }, node.data.timeoutMinutes * 60_000);
        }
        return wait(s, id, "reply");
      }
      case "condition": {
        let hit = -1;
        for (let i = 0; i < node.data.rules.length; i++) {
          if (await ruleMatches(node.data.rules[i], s, fx)) {
            hit = i;
            break;
          }
        }
        nextId = hit >= 0 ? port(node, `rule${hit}`) : port(node, "else");
        break;
      }
      case "resource":
      case "booking": {
        const isPromised = g.promisedResourceNodeId === id;
        if (node.type === "resource" && isPromised && s.resourceSentAt) {
          nextId = port(node, "next");
          break;
        }
        const bad = await sendAndCheck(resourceMessage(node));
        if (bad) return bad;
        if (node.type === "resource" && (isPromised || !g.promisedResourceNodeId)) {
          s.resourceSentAt = fx.now();
        }
        if (node.type === "booking" && node.data.setResult) s.result = node.data.setResult;
        nextId = port(node, "next");
        break;
      }
      case "notify":
        await fx.notifyManuel(node.data.note);
        return { ...s, status: "PAUSED", waitingFor: null };
      case "wait":
        if (node.data.minutes > 0) {
          await fx.schedule({ kind: "timer", nodeId: id }, node.data.minutes * 60_000);
          return wait(s, id, "timer");
        }
        nextId = port(node, "next");
        break;
      case "end":
        return finish(s, "DONE");
    }

    if (!nextId) return finish(s, "DONE");
    id = nextId;
  }
}

async function ruleMatches(
  rule: { field: string; op: "equals" | "contains" | "isSet" | "follows"; value?: string },
  s: RunState,
  fx: EngineEffects
): Promise<boolean> {
  if (rule.op === "follows") return (await fx.followsAccount()) !== false;
  const v = s.vars[rule.field];
  if (rule.op === "isSet") return v !== undefined && v.trim() !== "";
  if (v === undefined) return false;
  if (rule.op === "equals") return norm(v) === norm(rule.value ?? "");
  return norm(v).includes(norm(rule.value ?? ""));
}
