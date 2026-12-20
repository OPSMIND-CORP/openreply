import type { FlowGraph, FlowNode } from "./graph";

/**
 * The tracked links the phase-1 "links" block may send. A block saved at unlock
 * time names its links exactly; for older graphs it is every link of the
 * campaign except the ones free-canvas blocks reference, so a link added on the
 * canvas never leaks into the old message.
 */
export function legacyTrackedLinks<T extends { id: string }>(
  links: T[],
  graph: FlowGraph,
  node?: FlowNode
): T[] {
  const block =
    node?.type === "links"
      ? node
      : Object.values(graph.nodes).find((n) => n.type === "links");
  if (block?.type === "links" && block.data.trackedLinkIds) {
    const byId = new Map(links.map((l) => [l.id, l]));
    return block.data.trackedLinkIds.flatMap((id) => {
      const hit = byId.get(id);
      return hit ? [hit] : [];
    });
  }
  const claimed = new Set<string>();
  for (const n of Object.values(graph.nodes)) {
    if (n.type === "message") n.data.links.forEach((l) => l.trackedLinkId && claimed.add(l.trackedLinkId));
    if ((n.type === "resource" || n.type === "booking") && n.data.trackedLinkId) {
      claimed.add(n.data.trackedLinkId);
    }
  }
  return links.filter((l) => !claimed.has(l.id));
}
