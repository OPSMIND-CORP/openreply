import { describe, it, expect } from "vitest";
import type { FlowGraph, FlowNode } from "@/lib/flows/graph";
import { parseFlowGraph } from "@/lib/flows/graph";
import { validateForPublish } from "@/lib/flows/validate";

const trigger: FlowNode = {
  type: "trigger",
  data: {
    keywords: ["GUIDE"],
    wholeWordMatch: true,
    matchAnyWord: false,
    postId: null,
    matchAnyPost: true,
    pendingNextReel: false,
    dmTriggerEnabled: false,
    publicReply: { enabled: false, messages: [] },
  },
  out: { next: "hello" },
};

const end: FlowNode = { type: "end", data: {}, out: {} };

/** "Qualify, then call or resource": the shape of the template of Task 8. */
function qualifyGraph(): FlowGraph {
  return {
    schema: 1,
    start: "trigger",
    promisedResourceNodeId: "resource",
    nodes: {
      trigger,
      hello: {
        type: "message",
        data: { text: "Want the guide?", links: [], choices: [{ label: "Yes, send it" }] },
        out: { choice0: "sector" },
      },
      sector: {
        type: "question",
        data: { text: "Which sector are you in?", field: "sector", choices: [], timeoutMinutes: 60 },
        out: { answer: "check", noReply: "resource" },
      },
      check: {
        type: "condition",
        data: { rules: [{ field: "sector", op: "equals", value: "construction" }] },
        out: { rule0: "call", else: "resource" },
      },
      call: {
        type: "booking",
        data: { text: "Book a call", label: "Book", url: "https://cal.example/x", setResult: "viable" },
        out: { next: "resource" },
      },
      resource: {
        type: "resource",
        data: { text: "Here is the guide", label: "Get it", url: "https://example.com/guide" },
        out: { next: "end" },
      },
      end,
    },
  };
}

function errorsOf(g: FlowGraph) {
  const r = validateForPublish(g);
  return r.ok ? [] : r.errors;
}

function messagesOf(g: FlowGraph) {
  return errorsOf(g).map((e) => e.message);
}

describe("validateForPublish", () => {
  it("acepta la plantilla Cualificar y luego llamada o recurso", () => {
    const g = qualifyGraph();
    expect(validateForPublish(g)).toEqual({ ok: true });
    // And it round-trips through the parser.
    expect(() => parseFlowGraph(JSON.parse(JSON.stringify(g)))).not.toThrow();
  });

  it("el primer bloque tras el disparador no puede ser una pregunta", () => {
    const g = qualifyGraph();
    g.nodes.trigger = { ...trigger, out: { next: "sector" } } as FlowNode;
    expect(messagesOf(g).join("|")).toMatch(/first block after the trigger/);
  });

  it("el primer mensaje necesita una opción o un enlace", () => {
    const g = qualifyGraph();
    g.nodes.hello = {
      type: "message",
      data: { text: "Hi", links: [], choices: [] },
      out: { next: "sector" },
    };
    expect(messagesOf(g).join("|")).toMatch(/at least one choice or link/);
  });

  it("el primer mensaje con solo enlaces avisa de que la conversación no sigue", () => {
    const g = qualifyGraph();
    g.nodes.hello = {
      type: "message",
      data: { text: "Hi", links: [{ label: "Open", url: "https://x.example" }], choices: [] },
      out: { next: "sector" },
    };
    expect(messagesOf(g)).toContain(
      "The conversation can't continue after this block until the person replies"
    );
  });

  it("toda salida obligatoria tiene que estar conectada", () => {
    const g = qualifyGraph();
    g.nodes.sector = { ...g.nodes.sector, out: { answer: "check" } } as FlowNode;
    g.nodes.check = { ...g.nodes.check, out: { rule0: "call" } } as FlowNode;
    const errs = errorsOf(g);
    expect(errs).toContainEqual({ nodeId: "sector", message: 'Connect the "noReply" output' });
    expect(errs).toContainEqual({ nodeId: "check", message: 'Connect the "else" output' });
  });

  it("el tiempo de la pregunta va de 1 a 1380 minutos", () => {
    for (const timeoutMinutes of [0, 1381]) {
      const g = qualifyGraph();
      const q = g.nodes.sector;
      if (q.type !== "question") throw new Error("setup");
      q.data.timeoutMinutes = timeoutMinutes;
      expect(messagesOf(g).join("|")).toMatch(/between 1 and 1380/);
    }
  });

  it("el campo de la pregunta es obligatorio y solo letras minúsculas y guion bajo", () => {
    for (const field of ["", "Sector1"]) {
      const g = qualifyGraph();
      const q = g.nodes.sector;
      if (q.type !== "question") throw new Error("setup");
      q.data.field = field;
      expect(messagesOf(g).join("|")).toMatch(/field name/);
    }
  });

  it("una pregunta admite hasta 13 opciones de 20 caracteres", () => {
    const g = qualifyGraph();
    const q = g.nodes.sector;
    if (q.type !== "question") throw new Error("setup");
    q.data.choices = Array.from({ length: 14 }, (_, i) => ({ label: `o${i}` }));
    q.out = { ...q.out, ...Object.fromEntries(q.data.choices.map((_, i) => [`choice${i}`, "check"])) };
    expect(messagesOf(g).join("|")).toMatch(/at most 13 choices/);

    q.data.choices = [{ label: "x".repeat(21) }];
    q.out = { choice0: "check", noReply: "resource" };
    expect(messagesOf(g).join("|")).toMatch(/at most 20 characters/);
  });

  it("un mensaje admite hasta 3 enlaces, y opciones y enlaces suman 3", () => {
    const g = qualifyGraph();
    const m = g.nodes.hello;
    if (m.type !== "message") throw new Error("setup");
    const link = { label: "L", url: "https://x.example" };
    m.data.links = [link, link, link, link];
    expect(messagesOf(g).join("|")).toMatch(/at most 3 links/);

    m.data.links = [link, link];
    m.data.choices = [{ label: "a" }, { label: "b" }];
    m.out = { choice0: "sector", choice1: "sector" };
    expect(messagesOf(g).join("|")).toMatch(/at most 3 in total/);
  });

  it("los textos no pasan de 640 caracteres", () => {
    const g = qualifyGraph();
    const r = g.nodes.resource;
    if (r.type !== "resource") throw new Error("setup");
    r.data.text = "x".repeat(641);
    expect(errorsOf(g)).toContainEqual({
      nodeId: "resource",
      message: "The text can be at most 640 characters",
    });
  });

  it("el recurso prometido tiene que ser un bloque Resource", () => {
    const g = qualifyGraph();
    g.promisedResourceNodeId = "call";
    expect(errorsOf(g)).toContainEqual({
      nodeId: "call",
      message: "The promised resource must point to a Resource block",
    });
  });

  it("un ciclo sin ningún bloque que espere se rechaza, y con una espera se acepta", () => {
    const g = qualifyGraph();
    g.nodes.check = {
      type: "condition",
      data: { rules: [{ field: "sector", op: "isSet" }] },
      out: { rule0: "call", else: "check" },
    };
    g.nodes.call = {
      type: "setResult",
      data: { result: "viable" },
      out: { next: "check" },
    };
    expect(messagesOf(g).join("|")).toMatch(/never waits/);

    g.nodes.call = { type: "wait", data: { minutes: 5 }, out: { next: "check" } };
    g.nodes.check = {
      type: "condition",
      data: { rules: [{ field: "sector", op: "isSet" }] },
      out: { rule0: "call", else: "resource" },
    };
    expect(validateForPublish(g)).toEqual({ ok: true });
  });

  it("a wait of 0 minutes is rejected", () => {
    const g = qualifyGraph();
    g.nodes.pause = { type: "wait", data: { minutes: 0 }, out: { next: "resource" } };
    g.nodes.sector = { ...g.nodes.sector, out: { answer: "pause", noReply: "resource" } } as FlowNode;
    expect(messagesOf(g).join("|")).toMatch(/wait must be between 1 and 1380/);
  });

  it("a question with choices needs a free-text exit", () => {
    const g = qualifyGraph();
    g.nodes.sector = {
      type: "question",
      data: { text: "Sector?", field: "sector", choices: [{ label: "A" }], timeoutMinutes: 60 },
      out: { choice0: "check", noReply: "resource" },
    };
    expect(messagesOf(g).join("|")).toMatch(/"other" output/);
  });

  it("an unreachable block is rejected", () => {
    const g = qualifyGraph();
    g.nodes.orphan = { type: "text", data: { text: "x" }, out: { next: "end" } };
    expect(errorsOf(g)).toContainEqual({
      nodeId: "orphan",
      message: "This block can't be reached from the trigger",
    });
  });
  it("an AI block must name valid branches and connect every output", () => {
    const g = qualifyGraph();
    g.nodes.sector = { ...g.nodes.sector, out: { answer: "ai", noReply: "resource" } } as FlowNode;
    g.nodes.ai = {
      type: "ai",
      data: {
        webhookUrl: "https://n8n.example.com/webhook/x",
        mode: "decide",
        instructions: "Decide if the lead is viable",
        branches: ["viable", "error"],
        timeoutMinutes: 60,
      },
      out: { viable: "resource", error: "resource" },
    };
    const text = messagesOf(g).join("|");
    expect(text).toMatch(/can't be "error", "noReply" or "pide_recurso"/);
    expect(text).toMatch(/Connect the "noReply" output/);
  });

  it("an AI block can't open the conversation", () => {
    const g = qualifyGraph();
    g.nodes.trigger = { ...trigger, out: { next: "ai" } } as FlowNode;
    g.nodes.ai = {
      type: "ai",
      data: {
        webhookUrl: "http://n8n.example.com/x",
        mode: "write",
        instructions: "x",
        branches: ["viable"],
        timeoutMinutes: 60,
      },
      out: { viable: "resource", error: "resource", noReply: "resource" },
    };
    const text = messagesOf(g).join("|");
    expect(text).toMatch(/first block after the trigger/);
    expect(text).toMatch(/must start with https/);
  });
});

describe("audio block", () => {
  it("needs an audio chosen, can't open the conversation and doesn't count as a wait in a loop", () => {
    const g = qualifyGraph();
    g.nodes.sector = {
      type: "question",
      data: { text: "Which sector are you in?", field: "sector", choices: [], timeoutMinutes: 60 },
      out: { answer: "audio", noReply: "resource" },
    };
    g.nodes.audio = { type: "audio", data: { audioId: "" }, out: { next: "check" } };
    expect(messagesOf(g).join("|")).toMatch(/Choose an audio/);
    g.nodes.audio = { type: "audio", data: { audioId: "a1" }, out: { next: "check" } };
    expect(messagesOf(g)).toEqual([]);

    const opens = qualifyGraph();
    opens.nodes.trigger = { ...trigger, out: { next: "audio" } } as FlowNode;
    opens.nodes.audio = { type: "audio", data: { audioId: "a1" }, out: { next: "hello" } };
    expect(messagesOf(opens).join("|")).toMatch(/first block after the trigger/);

    const loop = qualifyGraph();
    loop.nodes.audio = { type: "audio", data: { audioId: "a1" }, out: { next: "audio" } };
    loop.nodes.sector = {
      type: "question",
      data: { text: "Which sector are you in?", field: "sector", choices: [], timeoutMinutes: 60 },
      out: { answer: "audio", noReply: "resource" },
    };
    expect(messagesOf(loop).join("|")).toMatch(/never waits/);
  });
});
