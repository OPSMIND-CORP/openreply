import type { FlowGraph, FlowNode, TriggerData } from "./graph";

export type FlowTemplate = {
  id: string;
  label: string;
  description: string;
  build(trigger: TriggerData): FlowGraph;
};

function triggerNode(data: TriggerData, next: string): FlowNode {
  return { type: "trigger", data, out: { next } };
}

const END: FlowNode = { type: "end", data: {}, out: {} };

/**
 * The AI block both templates use in place of the open qualification. The n8n
 * URL stays empty on purpose: the template is a draft until the owner pastes it
 * (publishing asks for it). The instructions are an example in Spanish to edit.
 */
function qualifyingAi(out: Record<string, string>): FlowNode {
  return {
    type: "ai",
    data: {
      webhookUrl: "",
      mode: "write",
      instructions: [
        "Eres el asistente de Manuel en Instagram. Habla en español, cercano y breve.",
        "Tu objetivo es averiguar el sector de la persona (a qué se dedica su negocio) y su situación (qué problema tiene ahora y qué le gustaría resolver).",
        "Haz una sola pregunta cada vez, nunca varias a la vez, y adapta la siguiente a lo que te haya contestado.",
        "Elige viable en cuanto sepas que tiene un negocio o trabaja por su cuenta y que tiene un problema concreto en él; no hace falta saber más. Si además pide hablar con Manuel, elige viable en ese momento. Da por hecho que un negocio tiene clientes: no lo preguntes.",
        "Elige no_viable cuando no tenga negocio, solo sienta curiosidad o lo que busca no encaje con lo que hace Manuel.",
        "Si aún no lo sabes, sigue preguntando; no elijas rama hasta estar razonablemente seguro.",
        "Guarda en los campos sector y situacion lo que vayas averiguando.",
      ].join("\n"),
      branches: ["viable", "no_viable"],
      maxTurns: 5,
      timeoutMinutes: 120,
    },
    out,
  };
}

export const FLOW_TEMPLATES: FlowTemplate[] = [
  {
    id: "resource-then-qualify",
    label: "Resource, then qualify",
    description:
      "Send the promised resource first, then an AI block finds out what they do and tells you about viable leads.",
    build: (trigger) => ({
      schema: 1,
      start: "trigger",
      promisedResourceNodeId: "resource",
      nodes: {
        trigger: triggerNode(trigger, "hello"),
        hello: {
          type: "message",
          data: {
            text: "Hey {username}! Want me to send you the guide?",
            links: [],
            choices: [{ label: "Yes, send it" }],
          },
          out: { choice0: "resource" },
        },
        resource: {
          type: "resource",
          data: { text: "Here it is. Hope it helps!", label: "Get the guide", url: "https://example.com/guide" },
          out: { next: "ask" },
        },
        ask: qualifyingAi({ viable: "notify", no_viable: "end", error: "notify", noReply: "end" }),
        notify: {
          type: "notify",
          data: { note: "Viable lead, or the AI could not decide: take a look at the conversation" },
          out: {},
        },
        end: END,
      },
    }),
  },
  {
    id: "qualify-then-call-or-resource",
    label: "Qualify, then call or resource",
    description:
      "An AI block asks first. Viable leads get the booking link and then the resource; everyone else, and any AI failure, just gets the resource.",
    build: (trigger) => ({
      schema: 1,
      start: "trigger",
      promisedResourceNodeId: "resource",
      nodes: {
        trigger: triggerNode(trigger, "hello"),
        hello: {
          type: "message",
          data: {
            text: "Hey {username}! Want the guide? One quick question first.",
            links: [],
            choices: [{ label: "Sure" }],
          },
          out: { choice0: "sector" },
        },
        sector: qualifyingAi({ viable: "call", no_viable: "resource", error: "resource", noReply: "resource" }),
        call: {
          type: "booking",
          data: {
            text: "Great, let's talk. Pick a time here:",
            label: "Book a call",
            url: "https://cal.example.com/call",
            setResult: "viable",
          },
          out: { next: "resource" },
        },
        resource: {
          type: "resource",
          data: { text: "And here is the guide:", label: "Get the guide", url: "https://example.com/guide" },
          out: { next: "end" },
        },
        end: END,
      },
    }),
  },
];
