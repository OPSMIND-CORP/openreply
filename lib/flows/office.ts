import type { FlowGraph, FlowNode, NodeId } from "./graph";

export type OfficeGraphInput = {
  key: string;
  keyword: string;
  publicReply: string;
  hello: string;
  utmContent: string;
  resource: { text: string; label: string; url: string } | null;
};

/** The template cannot be turned into a campaign for the office (missing blocks). */
export class OfficeTemplateError extends Error {}

const NO_RESOURCE_TEXT = "Aquí tienes el enlace para reservar tu llamada:";

export const officePostId = (key: string) => `office:${key}`;

/** The three spellings people comment: lower case, Capital and UPPER CASE (deduplicated). */
export function keywordVariants(keyword: string): string[] {
  const k = keyword.trim();
  const capital = k.charAt(0).toUpperCase() + k.slice(1).toLowerCase();
  return [...new Set([k.toLowerCase(), capital, k.toUpperCase()])];
}

function withUtm(url: string, utmContent: string): string {
  try {
    const u = new URL(url);
    u.searchParams.set("utm_content", utmContent);
    return u.toString();
  } catch {
    return url;
  }
}

/**
 * Clones the template flow into a campaign for one video. Pure: the template is
 * never modified. Nodes are found by type and by following the trigger, not by id.
 * Throws OfficeTemplateError if the template lacks what is needed.
 */
export function buildOfficeGraph(template: FlowGraph, input: OfficeGraphInput): FlowGraph {
  const graph = structuredClone(template) as FlowGraph;
  const nodes = graph.nodes;

  const trigger = nodes[graph.start];
  if (trigger?.type !== "trigger") throw new OfficeTemplateError("La plantilla no empieza por el disparador");
  const firstId = trigger.out.next;
  const first = nodes[firstId];
  if (first?.type !== "message") {
    throw new OfficeTemplateError("El primer bloque de la plantilla no es un mensaje");
  }
  const bookingIds = Object.keys(nodes).filter((id) => nodes[id].type === "booking");
  if (bookingIds.length === 0) throw new OfficeTemplateError("La plantilla no tiene bloque de reserva");

  // Never share tracked links with the template: publishing creates new ones.
  for (const id of Object.keys(nodes)) {
    const node = nodes[id];
    if (node.type === "message") {
      node.data.links = node.data.links.map((l) => ({ label: l.label, url: l.url }));
    } else if (node.type === "resource" || node.type === "booking") {
      delete node.data.trackedLinkId;
    } else if (node.type === "links") {
      delete node.data.trackedLinkIds;
    }
  }

  trigger.data = {
    ...trigger.data,
    keywords: keywordVariants(input.keyword),
    matchAnyWord: false,
    matchAnyPost: false,
    pendingNextReel: false,
    dmTriggerEnabled: false,
    postId: officePostId(input.key),
    publicReply: { enabled: true, messages: [input.publicReply] },
  };
  first.data.text = input.hello;

  for (const id of bookingIds) {
    const b = nodes[id];
    if (b.type === "booking") b.data.url = withUtm(b.data.url, input.utmContent);
  }

  const resId = graph.promisedResourceNodeId;
  const res = resId ? nodes[resId] : undefined;
  if (input.resource) {
    if (!resId || res?.type !== "resource") {
      throw new OfficeTemplateError("La plantilla no tiene un recurso prometido");
    }
    res.data = { ...res.data, ...input.resource };
    return graph;
  }

  // Call video without resource: the people who would have gotten it get the booking link instead.
  if (!resId || res?.type !== "resource") return graph;
  const after = res.out.next;
  const model = nodes[bookingIds[0]] as Extract<FlowNode, { type: "booking" }>;
  let secondId = "booking2";
  while (nodes[secondId]) secondId += "x";
  nodes[secondId] = {
    type: "booking",
    data: {
      text: NO_RESOURCE_TEXT,
      label: model.data.label,
      url: model.data.url,
    },
    out: { next: after },
    ...(res.position ? { position: res.position } : {}),
  };
  for (const [id, node] of Object.entries(nodes)) {
    if (id === resId) continue;
    const out = node.out as Record<string, NodeId>;
    for (const [port, target] of Object.entries(out)) {
      if (target !== resId) continue;
      // Someone who already got the booking link does not get it twice.
      out[port] = node.type === "booking" ? after : secondId;
    }
  }
  delete nodes[resId];
  delete graph.promisedResourceNodeId;
  return graph;
}
