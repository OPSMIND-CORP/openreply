import type { FlowGraph, FlowNode, NodeId } from "./graph";

export type PublishError = { nodeId?: string; message: string };
export type PublishResult = { ok: true } | { ok: false; errors: PublishError[] };

const MAX_TEXT = 640;
const MAX_QUICK_REPLIES = 13;
const MAX_BUTTONS = 3;
const MAX_TITLE = 20;
const MAX_TIMEOUT_MINUTES = 23 * 60;
const MAX_AI_BRANCHES = 6;
const RESERVED_AI_BRANCHES: ReadonlySet<string> = new Set(["error", "noReply", "pide_recurso"]);

/** Blocks Meta accepts as the private reply to a comment (text or button template). */
const FIRST_BLOCKS: ReadonlySet<FlowNode["type"]> = new Set([
  "message",
  "opening",
  "followGate",
  // Phase-1 "Send link" is a text + link button template; converted campaigns start with it.
  "links",
]);

/** Blocks after which the conversation stops until the person (or a timer) moves it. */
function waits(node: FlowNode): boolean {
  if (node.type === "wait") return node.data.minutes > 0;
  if (node.type === "ai") return node.data.mode === "write";
  if (node.type === "question" || node.type === "opening" || node.type === "followGate") return true;
  return node.type === "message" && node.data.choices.length > 0;
}

/** Ports that must be connected for the block to be complete. */
function requiredPorts(node: FlowNode): string[] {
  switch (node.type) {
    case "message":
      return node.data.choices.length > 0
        ? node.data.choices.map((_, i) => `choice${i}`)
        : ["next"];
    case "question":
      return [
        ...(node.data.choices.length > 0
          ? node.data.choices.map((_, i) => `choice${i}`)
          : ["answer"]),
        "noReply",
      ];
    case "condition":
      return [...node.data.rules.map((_, i) => `rule${i}`), "else"];
    case "ai":
      return [...node.data.branches, "error", "noReply"];
    case "end":
    case "notify":
      return [];
    default:
      return ["next"];
  }
}

function texts(node: FlowNode): string[] {
  switch (node.type) {
    case "followGate":
      return [node.data.prompt ?? ""];
    case "notify":
      return [node.data.note];
    case "message":
    case "question":
    case "resource":
    case "booking":
    case "opening":
    case "links":
    case "text":
      return [node.data.text];
    default:
      return [];
  }
}

/** Whether the graph has a loop made only of blocks that never wait. */
function findWaitlessCycle(g: FlowGraph): NodeId | null {
  const state = new Map<NodeId, 1 | 2>(); // 1 = on the current path, 2 = done
  const visit = (id: NodeId): NodeId | null => {
    const node = g.nodes[id];
    if (!node || waits(node)) return null;
    if (state.get(id) === 1) return id;
    if (state.get(id) === 2) return null;
    state.set(id, 1);
    for (const target of Object.values(node.out as Record<string, string>)) {
      const hit = visit(target);
      if (hit) return hit;
    }
    state.set(id, 2);
    return null;
  };
  for (const id of Object.keys(g.nodes)) {
    const hit = visit(id);
    if (hit) return hit;
  }
  return null;
}

export function validateForPublish(g: FlowGraph): PublishResult {
  const errors: PublishError[] = [];
  const add = (nodeId: string | undefined, message: string) => errors.push({ nodeId, message });

  // The first block after the trigger.
  const start = g.nodes[g.start];
  if (start?.type === "trigger") {
    const first = g.nodes[start.out.next];
    if (first && !FIRST_BLOCKS.has(first.type)) {
      add(
        start.out.next,
        "The first block after the trigger must be a message, opening DM or follow gate (Instagram only allows text or buttons in the reply to a comment)"
      );
    }
    if (first?.type === "message") {
      const { choices, links } = first.data;
      if (choices.length === 0 && links.length === 0) {
        add(
          start.out.next,
          "The first message needs at least one choice or link to open the conversation"
        );
      } else if (choices.length === 0) {
        add(
          start.out.next,
          "The conversation can't continue after this block until the person replies"
        );
      }
    }
  }

  for (const [id, node] of Object.entries(g.nodes)) {
    const out = node.out as Record<string, string | undefined>;
    for (const port of requiredPorts(node)) {
      if (!out[port]) add(id, `Connect the "${port}" output`);
    }

    if (node.type === "wait") {
      const m = node.data.minutes;
      if (!(m >= 1 && m <= MAX_TIMEOUT_MINUTES)) {
        add(id, "The wait must be between 1 and 1380 minutes (23 h)");
      }
    }

    if (node.type === "ai") {
      const { webhookUrl, instructions, branches, timeoutMinutes, maxTurns, maxChars } = node.data;
      if (!webhookUrl.trim()) {
        add(id, "Paste the n8n webhook URL (the Production URL of your workflow) before publishing");
      } else if (!webhookUrl.startsWith("https://")) {
        add(id, "The n8n webhook URL must start with https://");
      }
      if (!instructions.trim()) add(id, "The instructions can't be empty");
      if (branches.length < 1 || branches.length > MAX_AI_BRANCHES) {
        add(id, `The AI block needs between 1 and ${MAX_AI_BRANCHES} branches`);
      }
      if (branches.some((b) => !/^[a-z_]+$/.test(b))) {
        add(id, "Branch names can only use lowercase letters and underscores");
      }
      if (new Set(branches).size !== branches.length) add(id, "Branch names must be unique");
      if (branches.some((b) => RESERVED_AI_BRANCHES.has(b))) {
        add(id, 'Branch names can\'t be "error", "noReply" or "pide_recurso"');
      }
      if (!(timeoutMinutes >= 1 && timeoutMinutes <= MAX_TIMEOUT_MINUTES)) {
        add(id, "The reply timeout must be between 1 and 1380 minutes (23 h)");
      }
      if (maxTurns !== undefined && !(Number.isInteger(maxTurns) && maxTurns >= 1 && maxTurns <= 10)) {
        add(id, "The maximum number of turns must be between 1 and 10");
      }
      if (maxChars !== undefined && !(Number.isInteger(maxChars) && maxChars >= 1 && maxChars <= 1000)) {
        add(id, "The maximum message length must be between 1 and 1000 characters");
      }
    }

    if (node.type === "audio" && !node.data.audioId.trim()) {
      add(id, "Choose an audio from the library");
    }

    if (node.type === "question") {
      const { field, choices, timeoutMinutes } = node.data;
      if (choices.length > 0 && !out.other && !out.answer) {
        add(id, 'Connect the "other" output so free-text replies have somewhere to go');
      }
      if (!(timeoutMinutes >= 1 && timeoutMinutes <= MAX_TIMEOUT_MINUTES)) {
        add(id, "The reply timeout must be between 1 and 1380 minutes (23 h)");
      }
      if (!field || !/^[a-z_]+$/.test(field)) {
        add(id, "The field name is required and can only use lowercase letters and underscores");
      }
      if (choices.length > MAX_QUICK_REPLIES) {
        add(id, `A question can have at most ${MAX_QUICK_REPLIES} choices`);
      }
      if (choices.some((c) => c.label.length > MAX_TITLE)) {
        add(id, `Choice labels can be at most ${MAX_TITLE} characters`);
      }
    }

    if (node.type === "message") {
      const { choices, links } = node.data;
      if (links.length > MAX_BUTTONS) {
        add(id, `A message can have at most ${MAX_BUTTONS} links`);
      }
      if (choices.length + links.length > MAX_BUTTONS) {
        add(id, `Choices and links share the same buttons: at most ${MAX_BUTTONS} in total`);
      }
      if (choices.some((c) => c.label.length > MAX_TITLE)) {
        add(id, `Choice labels can be at most ${MAX_TITLE} characters`);
      }
    }

    if (
      (node.type === "message" ||
        node.type === "question" ||
        node.type === "resource" ||
        node.type === "booking") &&
      !node.data.text.trim()
    ) {
      add(id, "The text can't be empty");
    }
    const linkList =
      node.type === "message"
        ? node.data.links
        : node.type === "resource" || node.type === "booking"
          ? [node.data]
          : [];
    for (const l of linkList) {
      if (!l.label.trim() || !l.url.trim()) add(id, "Every link needs a label and a URL");
      else if (!l.url.startsWith("https://")) add(id, "Links must start with https://");
      else if (!URL.canParse(l.url.trim())) add(id, "Paste your own link in this block before publishing");
    }

    if (texts(node).some((t) => t.length > MAX_TEXT)) {
      add(id, `The text can be at most ${MAX_TEXT} characters`);
    }
  }

  if (g.promisedResourceNodeId) {
    if (g.nodes[g.promisedResourceNodeId]?.type !== "resource") {
      add(g.promisedResourceNodeId, "The promised resource must point to a Resource block");
    }
  }

  const reachable = new Set<NodeId>();
  const queue: NodeId[] = [g.start];
  while (queue.length) {
    const id = queue.pop()!;
    if (reachable.has(id) || !g.nodes[id]) continue;
    reachable.add(id);
    queue.push(...Object.values(g.nodes[id].out as Record<string, string>));
  }
  for (const id of Object.keys(g.nodes)) {
    if (!reachable.has(id)) add(id, "This block can't be reached from the trigger");
  }
  if (g.promisedResourceNodeId && !reachable.has(g.promisedResourceNodeId)) {
    add(g.promisedResourceNodeId, "The promised resource can't be reached from the trigger");
  }

  const cycleAt = findWaitlessCycle(g);
  if (cycleAt) {
    add(cycleAt, "This loop never waits for the person: add a question, a message with choices or a wait");
  }

  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}
