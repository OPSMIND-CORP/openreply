import { describe, it, expect } from "vitest";
import { automationToGraph } from "@/lib/flows/convert";
import {
  DEFAULT_FOLLOW_PROMPT,
  entryPlan,
  followUpPlan,
  needsFollowCheck,
  postbackPlan,
  publicReplyPool,
  type EntryPath,
} from "@/lib/flows/walk";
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

describe("recorredor", () => {
  const follows: Array<boolean | null> = [true, false, null];
  const paths: EntryPath[] = ["comment", "message"];

  for (const opening of [false, true]) {
    for (const requireFollow of [false, true]) {
      for (const path of paths) {
        for (const f of follows) {
          it(`entrada ${path}, apertura=${opening}, seguir=${requireFollow}, sigue=${f}`, () => {
            const g = automationToGraph({
              dmMessage: "enlace",
              openingDmEnabled: opening,
              openingDmMessage: "hola",
              openingDmButtonLabel: "ver",
              requireFollow,
            });
            const plan = entryPlan(g, "a1", path, f);
            const hasOpening = opening && path === "comment";
            if (hasOpening) {
              expect(plan).toMatchObject({
                kind: "opening",
                payload: requireFollow ? "followcheck:a1" : "reveal:a1",
              });
            } else if (requireFollow && f !== true) {
              expect(plan).toMatchObject({ kind: "followPrompt", payload: "followcheck:a1" });
            } else {
              expect(plan).toMatchObject({ kind: "links", text: "enlace" });
            }
            expect(needsFollowCheck(g, path)).toBe(requireFollow && !hasOpening);
          });
        }
      }
    }
  }

  it("usa el aviso por defecto de cada camino", () => {
    const g = automationToGraph({ dmMessage: "x", requireFollow: true });
    expect(entryPlan(g, "a1", "comment", false)).toMatchObject({
      kind: "followPrompt",
      buttonLabel: DEFAULT_FOLLOW_PROMPT.comment.buttonLabel,
      payload: "followcheck:a1",
    });
    expect(entryPlan(g, "a1", "message", null)).toMatchObject({
      kind: "followPrompt",
      text: DEFAULT_FOLLOW_PROMPT.message.text,
      buttonLabel: DEFAULT_FOLLOW_PROMPT.message.buttonLabel,
    });
  });

  it("el aviso personalizado de la campaña manda sobre el de por defecto", () => {
    const g = automationToGraph({
      dmMessage: "x",
      requireFollow: true,
      followPromptMessage: "sígueme",
      followPromptButtonLabel: "ya",
    });
    expect(entryPlan(g, "a1", "message", false)).toMatchObject({ text: "sígueme", buttonLabel: "ya" });
  });

  it("en un toque de botón, si no se puede comprobar el seguimiento, entrega el enlace", () => {
    const g = automationToGraph({ dmMessage: "x", requireFollow: true });
    expect(postbackPlan(g, "a1", "followcheck", false, null)).toMatchObject({ kind: "links" });
    expect(postbackPlan(g, "a1", "reveal", true, false)).toBe("skip");
    expect(postbackPlan(g, "a1", "followcheck", false, false)).toMatchObject({
      kind: "followPrompt",
      payload: "followcheck:a1",
    });
    // un toque de «reveal» sin lectura no comprueba el seguimiento
    expect(postbackPlan(g, "a1", "reveal", false, false)).toMatchObject({ kind: "links" });
  });

  it("el seguimiento lleva el retraso de la espera", () => {
    const g = automationToGraph({
      dmMessage: "x",
      followUpEnabled: true,
      followUpMessage: "gracias",
      followUpDelayMinutes: 15,
    });
    expect(followUpPlan(g)).toEqual({ nodeId: "followup", delayMinutes: 15, text: "gracias" });
    expect(followUpPlan(automationToGraph({ dmMessage: "x" }))).toBeNull();
  });

  it("la respuesta pública sale vacía si está desactivada", () => {
    expect(publicReplyPool(automationToGraph({ dmMessage: "x", publicReplyMessage: "uno" }))).toEqual([]);
    expect(
      publicReplyPool(automationToGraph({ dmMessage: "x", publicReplyEnabled: true, publicReplyMessage: "uno" }))
    ).toEqual(["uno"]);
  });
});
