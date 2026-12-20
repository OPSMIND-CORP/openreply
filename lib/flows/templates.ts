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
        "Contestas los mensajes de nuestra cuenta de Instagram. Habla en español, cercano y breve, y siempre como nosotros: «te podemos ayudar», «lo vemos contigo».",
        "Tu objetivo es averiguar el sector de la persona (a qué se dedica su negocio) y su situación (qué problema tiene ahora y qué le gustaría resolver).",
        "Haz una sola pregunta cada vez, nunca varias a la vez, y adapta la siguiente a lo que te haya contestado.",
        "Elige viable en cuanto sepas a qué se dedica y un problema concreto de su trabajo; no hace falta saber más. Si pide hablar con nosotros o una llamada, elige viable en ese momento. Si dice a qué se dedica, da por hecho que es su negocio y que tiene clientes: no preguntes si trabaja por su cuenta o para una empresa.",
        "Elige no_viable cuando no tenga negocio, solo sienta curiosidad o lo que busca no encaje con lo que hacemos.",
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
            text: "¡Hola {username}! ¿Quieres que te envíe la guía?",
            links: [],
            choices: [{ label: "Sí, envíamela" }],
          },
          out: { choice0: "resource" },
        },
        resource: {
          type: "resource",
          data: { text: "Aquí la tienes. ¡Espero que te sirva!", label: "Abrir la guía", url: "https://" },
          out: { next: "ask" },
        },
        ask: qualifyingAi({ viable: "notify", no_viable: "end", error: "notify", noReply: "end" }),
        notify: {
          type: "notify",
          data: { note: "Lead viable, o la IA no supo decidir: échale un ojo a la conversación" },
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
            text: "¡Hola {username}! ¿Quieres la guía? Antes, una pregunta rápida.",
            links: [],
            choices: [{ label: "Claro" }],
          },
          out: { choice0: "sector" },
        },
        sector: qualifyingAi({ viable: "call", no_viable: "resource", error: "resource", noReply: "resource" }),
        call: {
          type: "booking",
          data: {
            text: "Creo que te podemos ayudar con esto. Elige el hueco que mejor te venga:",
            label: "Reservar llamada",
            url: "https://opsmind.es/reserva?utm_source=instagram&utm_medium=dm",
            setResult: "viable",
          },
          out: { next: "resource" },
        },
        resource: {
          type: "resource",
          data: { text: "Y aquí tienes la guía:", label: "Abrir la guía", url: "https://" },
          out: { next: "end" },
        },
        end: END,
      },
    }),
  },
];
