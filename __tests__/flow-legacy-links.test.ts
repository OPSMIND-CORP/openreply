import { describe, expect, it } from "vitest";
import { legacyTrackedLinks } from "@/lib/flows/links";
import type { FlowGraph } from "@/lib/flows/graph";

const links = [{ id: "a" }, { id: "b" }, { id: "new" }];

function graph(linksData: Record<string, unknown>): FlowGraph {
  return {
    schema: 1,
    start: "trigger",
    nodes: {
      links: { type: "links", data: { text: "x", linkButtonLabel: null, ...linksData }, out: { next: "res" } },
      res: {
        type: "resource",
        data: { text: "r", label: "Get", url: "https://x.example", trackedLinkId: "new" },
        out: { next: "end" },
      },
      end: { type: "end", data: {}, out: {} },
    },
  } as unknown as FlowGraph;
}

describe("the old links message", () => {
  it("never includes a link added in the free canvas", () => {
    // Unlocked graph: names its links exactly.
    expect(legacyTrackedLinks(links, graph({ trackedLinkIds: ["a", "b"] }))).toEqual([{ id: "a" }, { id: "b" }]);
    // Older graph without the list: everything not claimed by a canvas block.
    expect(legacyTrackedLinks(links, graph({}))).toEqual([{ id: "a" }, { id: "b" }]);
  });
});
