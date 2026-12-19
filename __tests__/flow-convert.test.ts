import { describe, it, expect } from "vitest";
import { automationToGraph } from "@/lib/flows/convert";
import type { FlowGraph } from "@/lib/flows/graph";

function chain(g: FlowGraph): string[] {
  const ids: string[] = [];
  let id: string | undefined = g.start;
  while (id) {
    ids.push(id);
    id = (g.nodes[id].out as { next?: string }).next;
  }
  return ids;
}

describe("automationToGraph", () => {
  it("convierte la campaña mínima en trigger → links → end", () => {
    const g = automationToGraph({ keywords: ["LINK"], dmMessage: "Hola {username}" });
    expect(Object.keys(g.nodes).sort()).toEqual(["end", "links", "trigger"]);
    expect(g.nodes.trigger.out).toEqual({ next: "links" });
  });

  it("pone apertura, follow gate, espera y seguimiento en ese orden", () => {
    const g = automationToGraph({
      dmMessage: "x",
      openingDmEnabled: true,
      openingDmMessage: "a",
      openingDmButtonLabel: "b",
      requireFollow: true,
      followUpEnabled: true,
      followUpMessage: "gracias",
      followUpDelayMinutes: 30,
    });
    expect(chain(g)).toEqual(["trigger", "opening", "follow", "links", "wait", "followup", "end"]);
    expect(g.nodes.wait.data).toEqual({ minutes: 30 });
  });

  it("ignora una apertura sin texto o sin botón, como hoy", () => {
    const g = automationToGraph({
      dmMessage: "x",
      openingDmEnabled: true,
      openingDmMessage: "a",
      openingDmButtonLabel: null,
    });
    expect(chain(g)).toEqual(["trigger", "links", "end"]);
  });

  it("sin retraso de seguimiento no hay nodo de espera", () => {
    const g = automationToGraph({
      dmMessage: "x",
      followUpEnabled: true,
      followUpMessage: "gracias",
      followUpDelayMinutes: 0,
    });
    expect(chain(g)).toEqual(["trigger", "links", "followup", "end"]);
  });

  it("resuelve las respuestas públicas: la lista manda; si está vacía, el texto suelto", () => {
    expect(
      automationToGraph({
        dmMessage: "x",
        publicReplyEnabled: true,
        publicReplyMessage: "uno",
        publicReplyMessages: [],
      }).nodes.trigger.data
    ).toMatchObject({ publicReply: { enabled: true, messages: ["uno"] } });
    expect(
      automationToGraph({
        dmMessage: "x",
        publicReplyEnabled: true,
        publicReplyMessage: "uno",
        publicReplyMessages: ["a", "b"],
      }).nodes.trigger.data
    ).toMatchObject({ publicReply: { enabled: true, messages: ["a", "b"] } });
  });

  it("trata los campos ausentes como desactivados (filas antiguas)", () => {
    expect(chain(automationToGraph({ dmMessage: "x" }))).toEqual(["trigger", "links", "end"]);
  });
});
