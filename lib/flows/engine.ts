import type { FlowGraph, FlowNode, NodeId } from "./graph";
import { DEFAULT_FOLLOW_PROMPT } from "./walk";
import { splitAiMessage, type AiDecision } from "./ai";

export type RunState = {
  id: string;
  nodeId: string;
  status: "ACTIVE" | "WAITING" | "PAUSED" | "DONE" | "FAILED" | "ABANDONED";
  waitingFor: "reply" | "tap" | "timer" | null;
  /** When the pending timer (question timeout or wait) fires; null if none. */
  waitUntil: Date | null;
  lastInboundAt: Date | null;
  resourceSentAt: Date | null;
  vars: Record<string, string>;
  stepCount: number;
  /** AI calls made in the AI block the run is in; reset to 0 on entering one. */
  aiTurns: number;
  /** Message id of the last reply an AI block took: a replay of the same job is dropped. */
  aiLastReplyMid: string | null;
  result: "viable" | "no_viable" | null;
};

export type EngineEvent =
  | { kind: "start" } // after the private reply, from the node after the first message
  | { kind: "reply"; text: string; quickReplyIndex?: number; nodeId?: string; mid?: string; at: Date }
  | { kind: "tap"; choiceIndex: number; nodeId: string; at: Date }
  /** token = stepCount when the wait was entered; any progress makes it stale. */
  | { kind: "timer"; nodeId: string; token: number }
  | { kind: "resourceRequest"; at: Date }
  | { kind: "resume" };

export type OutboundMessage =
  | { kind: "text"; text: string }
  | {
      kind: "buttons";
      text: string;
      links: { label: string; url: string }[];
      choices: { label: string; payload: string }[];
    }
  | { kind: "quick"; text: string; choices: { label: string; payload: string }[] }
  /** An audio of the library; the runtime resolves the file, signs its URL and records `[audio: …]`. */
  | { kind: "audio"; audioId: string }
  /** Phase-1 "links" block: the runtime resolves the campaign's tracked links. */
  | { kind: "legacyLinks"; text: string; linkButtonLabel: string | null };

/** What the engine knows when an AI block calls out; the runtime adds campaign, lead and conversation. */
export type AiTurnInput = {
  mode: "decide" | "write";
  instructions: string;
  branches: string[];
  maxChars: number;
  vars: Record<string, string>;
  /** The inbound message that triggered this turn; absent when the block was just entered. */
  trigger?: { text: string; mid?: string };
};

export const AI_DEFAULT_MAX_TURNS = 4;

export type EngineEffects = {
  /**
   * `attempt` = run.stepCount for that node, so a retried step never sends twice.
   * "failed" means a PERMANENT failure; the runtime throws on transient errors.
   */
  send(
    msg: OutboundMessage,
    nodeId: string,
    attempt: number
  ): Promise<"sent" | "windowClosed" | "failed">;
  schedule(event: EngineEvent, delayMs: number): Promise<void>;
  setLeadFields(fields: Record<string, string>): Promise<void>;
  notifyManuel(note: string): Promise<void>;
  markNeedsManuel(reason: string): Promise<void>;
  followsAccount(): Promise<boolean | null>;
  /**
   * One call to the AI webhook, already checked against the output rules. Never
   * throws for a bad answer (that is an "error" decision); it throws only to end
   * the step quietly (the run was taken over) or to be retried. `attempt` is the
   * run's stepCount for this turn, so a retried step reuses its first answer.
   */
  callAi(nodeId: string, attempt: number, input: AiTurnInput): Promise<AiDecision>;
  /** Waits as long as a person would take to type `text`, between two parts of one answer. */
  typingPause?(text: string): Promise<void>;
  /** Gives Meta time to deliver a just-sent audio before the next message goes out. */
  afterAudioPause?(): Promise<void>;
  now(): Date;
};

export const MAX_STEPS_PER_ADVANCE = 25;

/** Blocks that send something as soon as they run. */
const SENDS: ReadonlySet<FlowNode["type"]> = new Set([
  "opening", "followGate", "links", "text", "message", "question", "resource", "booking", "audio", "ai",
]);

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
  if (ev.kind === "resume") return resume(g, s, fx);
  if (s.status === "PAUSED" || s.status === "DONE") return s;
  // The rescue may still deliver the promised resource to FAILED/ABANDONED runs.
  if (TERMINAL.has(s.status) && ev.kind !== "resourceRequest") return s;

  if (ev.kind === "resourceRequest") {
    const id = g.promisedResourceNodeId;
    const node = id ? g.nodes[id] : undefined;
    if (id && node && node.type === "resource" && !s.resourceSentAt) {
      const res = await fx.send(resourceMessage(node), id, s.stepCount);
      if (res === "sent") s.resourceSentAt = fx.now();
    }
    return s;
  }

  let target: NodeId | undefined;
  let aiReply: { text: string; mid?: string } | undefined;

  if (ev.kind === "start") {
    if (s.status !== "ACTIVE") return s;
    target = s.nodeId;
  } else {
    if (s.status !== "WAITING") return s;
    const node = g.nodes[s.nodeId];
    if (!node) return fail(s);

    if (ev.kind === "timer") {
      if (ev.nodeId !== s.nodeId || ev.token !== s.stepCount) return s;
      if ((node.type === "question" || node.type === "ai") && s.waitingFor === "reply") {
        s.waitingFor = null;
        s.waitUntil = null;
        target = port(node, "noReply");
        if (!target) return finish(s, "ABANDONED");
      } else if (node.type === "wait" && s.waitingFor === "timer") {
        s.waitingFor = null;
        s.waitUntil = null;
        const closed =
          !s.lastInboundAt || fx.now().getTime() - s.lastInboundAt.getTime() > DAY_MS;
        target = (closed && port(node, "windowClosed")) || port(node, "next");
        if (!target) return finish(s, "DONE");
      } else return s;
    } else if (ev.kind === "tap") {
      if (s.waitingFor !== "tap" || ev.nodeId !== s.nodeId) return s;
      s.lastInboundAt = ev.at;
      if (node.type === "message") {
        if (!node.data.choices[ev.choiceIndex]) return s;
        target = port(node, `choice${ev.choiceIndex}`);
      } else if (node.type === "opening") {
        target = port(node, "next");
      } else if (node.type === "followGate") {
        if ((await fx.followsAccount()) === false) {
          s.stepCount++; // a new attempt, so the re-prompt isn't deduplicated
          const sent = await fx.send(followPrompt(s, s.nodeId, node), s.nodeId, s.stepCount);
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
      if (ev.nodeId !== undefined && ev.nodeId !== s.nodeId) return s;
      if (node.type === "ai" && s.waitingFor === "reply") {
        // The same job run again after its state was saved (worker died before the ack): nothing to do.
        if (ev.mid && ev.mid === s.aiLastReplyMid) return s;
        s.aiLastReplyMid = ev.mid ?? null;
        // Another turn of the conversation: the block's turn counter carries on.
        s.lastInboundAt = ev.at;
        s.waitingFor = null;
        s.waitUntil = null;
        target = s.nodeId;
        aiReply = { text: ev.text, mid: ev.mid };
      } else if (node.type === "question" && s.waitingFor === "reply") {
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
        s.waitUntil = null;
        if (!target) return finish(s, "DONE");
      } else if (s.waitingFor === "tap") {
        s.lastInboundAt = ev.at;
        const idx =
          node.type === "message" ? matchChoice(node.data.choices, ev.text) : -1;
        if (node.type === "message" && idx >= 0) {
          s.waitingFor = null;
          target = port(node, `choice${idx}`);
          if (!target) return finish(s, "DONE");
        } else {
          // Free text where a button tap was expected: keep waiting, flag the lead.
          await fx.markNeedsManuel(`Free-text reply while waiting for a tap: ${ev.text.slice(0, 200)}`);
          return s;
        }
      } else return s;
    }
  }

  s.status = "ACTIVE";
  return run_(g, s, target, fx, aiReply);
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
  fx: EngineEffects,
  /** Set when `start` is an AI block the person just replied to (not a fresh entry). */
  aiReply?: { text: string; mid?: string }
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
      const r = await fx.send(m, id, s.stepCount);
      return r === "sent" ? null : sendFailed(s, r);
    };

    switch (node.type) {
      case "trigger":
      case "setResult":
      case "text":
      case "links":
        if (node.type === "setResult") s.result = node.data.result;
        if (node.type === "text" || node.type === "links") {
          const bad = await sendAndCheck(
            node.type === "links"
              ? { kind: "legacyLinks", text: node.data.text, linkButtonLabel: node.data.linkButtonLabel }
              : { kind: "text", text: node.data.text }
          );
          if (bad) return bad;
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
          const ms = node.data.timeoutMinutes * 60_000;
          await fx.schedule({ kind: "timer", nodeId: id, token: s.stepCount }, ms);
          s.waitUntil = new Date(fx.now().getTime() + ms);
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
      case "audio": {
        const r = await fx.send({ kind: "audio", audioId: node.data.audioId }, id, s.stepCount);
        if (r === "windowClosed") return sendFailed(s, r);
        // A permanent failure (file missing, Meta rejects it) must not end the conversation.
        nextId = r === "failed" ? (port(node, "error") ?? port(node, "next")) : port(node, "next");
        if (r === "sent" && nextId && SENDS.has(g.nodes[nextId]?.type as FlowNode["type"])) {
          await fx.afterAudioPause?.();
        }
        break;
      }
      case "notify":
        await fx.notifyManuel(node.data.note);
        return { ...s, status: "PAUSED", waitingFor: null, waitUntil: null };
      case "wait":
        if (node.data.minutes > 0) {
          const ms = node.data.minutes * 60_000;
          await fx.schedule({ kind: "timer", nodeId: id, token: s.stepCount }, ms);
          s.waitUntil = new Date(fx.now().getTime() + ms);
          return wait(s, id, "timer");
        }
        nextId = port(node, "next");
        break;
      case "ai": {
        const turn = await aiTurn(g, s, id, node, fx, steps === 0 ? aiReply : undefined, sendAndCheck);
        if ("state" in turn) return turn.state;
        nextId = turn.next;
        break;
      }
      case "end":
        return finish(s, "DONE");
    }

    if (!nextId) return finish(s, "DONE");
    id = nextId;
  }
}

/**
 * One turn of an AI block: call n8n, then act on the checked answer. Returns the
 * state to stop at (waiting, or a failed send), or the block to go to next.
 */
async function aiTurn(
  g: FlowGraph,
  s: RunState,
  id: NodeId,
  node: Extract<FlowNode, { type: "ai" }>,
  fx: EngineEffects,
  reply: { text: string; mid?: string } | undefined,
  sendAndCheck: (m: OutboundMessage) => Promise<RunState | null>
): Promise<{ state: RunState } | { next: NodeId | undefined }> {
  const d = node.data;
  if (!reply) s.aiTurns = 0;
  // Out of turns: the AI still reads this last reply, but only to pick a branch; it says nothing more.
  const last = s.aiTurns >= (d.maxTurns ?? AI_DEFAULT_MAX_TURNS);
  const mode = last ? "decide" : d.mode;
  s.aiTurns++;

  const decision = await fx.callAi(id, s.stepCount, {
    mode,
    instructions: d.instructions,
    branches: d.branches,
    maxChars: d.maxChars ?? 400,
    vars: { ...s.vars },
    ...(reply ? { trigger: reply } : {}),
  });
  if (decision.kind === "error") return { next: port(node, last ? "noReply" : "error") };

  // Decide mode never talks, whatever the answer says.
  const message = mode === "write" ? decision.message : null;
  if (message) {
    // Each part takes its own step number, so a retry resends only what is missing.
    for (const [i, part] of splitAiMessage(message).entries()) {
      if (i > 0) {
        s.stepCount++;
        await fx.typingPause?.(part);
      }
      const bad = await sendAndCheck({ kind: "text", text: part });
      if (bad) return { state: bad };
    }
  }
  if (Object.keys(decision.fields).length) {
    Object.assign(s.vars, decision.fields);
    await fx.setLeadFields(decision.fields);
  }

  if (decision.kind === "branch") {
    if (decision.branch === "viable" || decision.branch === "no_viable") s.result = decision.branch;
    return { next: port(node, decision.branch) ?? port(node, "error") };
  }

  if (decision.kind === "resourceRequest") {
    const resId = g.promisedResourceNodeId;
    // Nothing promised but the fallback exit hands out a link (a call video: "send me the
    // link"): take it now instead of going silent until the block times out.
    const fallback = port(node, "error");
    if (!resId && fallback && g.nodes[fallback]?.type === "booking") return { next: fallback };
    const res = resId ? g.nodes[resId] : undefined;
    if (resId && res && res.type === "resource" && !s.resourceSentAt) {
      const sent = await fx.send(resourceMessage(res), resId, s.stepCount);
      if (sent !== "sent") return { state: sendFailed(s, sent) };
      s.resourceSentAt = fx.now();
    }
  }

  if (last) return { next: port(node, "noReply") };

  // "reply" and "resourceRequest": wait for the person, with the block's timer.
  if (d.timeoutMinutes > 0) {
    const ms = d.timeoutMinutes * 60_000;
    await fx.schedule({ kind: "timer", nodeId: id, token: s.stepCount }, ms);
    s.waitUntil = new Date(fx.now().getTime() + ms);
  }
  return { state: wait(s, id, "reply") };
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

/** Resumes a PAUSED run: continues after a notify block, or re-arms the wait it was in. */
async function resume(g: FlowGraph, s: RunState, fx: EngineEffects): Promise<RunState> {
  if (s.status !== "PAUSED") return s;
  const node = g.nodes[s.nodeId];
  if (!node) return fail(s);
  if (node.type === "notify") {
    const target = port(node, "next");
    if (!target) return finish(s, "DONE");
    return run_(g, { ...s, status: "ACTIVE" }, target, fx);
  }
  // Paused before its first step ran: nothing was sent yet, so run it now.
  if (!s.waitingFor && node.type !== "wait") {
    return run_(g, { ...s, status: "ACTIVE" }, s.nodeId, fx);
  }
  const kind =
    node.type === "question" || node.type === "ai"
      ? "reply"
      : node.type === "wait"
        ? "timer"
        : node.type === "message" || node.type === "opening" || node.type === "followGate"
          ? "tap"
          : null;
  if (!kind) return fail(s);
  const waiting: RunState = { ...s, status: "WAITING", waitingFor: s.waitingFor ?? kind };
  if (!s.waitUntil) return waiting;
  const remaining = s.waitUntil.getTime() - fx.now().getTime();
  if (remaining <= 0) {
    return advance(g, waiting, { kind: "timer", nodeId: s.nodeId, token: s.stepCount }, fx);
  }
  await fx.schedule({ kind: "timer", nodeId: s.nodeId, token: s.stepCount }, remaining);
  return waiting;
}
