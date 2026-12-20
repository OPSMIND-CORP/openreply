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

export const FLOW_TEMPLATES: FlowTemplate[] = [
  {
    id: "resource-then-qualify",
    label: "Resource, then qualify",
    description: "Send the promised resource first, then ask what they do and tell you about warm leads.",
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
        ask: {
          type: "question",
          data: {
            text: "By the way, what kind of business do you run?",
            field: "business",
            choices: [],
            timeoutMinutes: 120,
          },
          out: { answer: "notify", noReply: "end" },
        },
        notify: {
          type: "notify",
          data: { note: "Answered the qualifying question: take a look at their reply" },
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
      "Ask first. Viable leads get the booking link and then the resource; everyone else just gets the resource.",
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
        sector: {
          type: "question",
          data: {
            text: "Which best describes you?",
            field: "profile",
            choices: [{ label: "Business owner" }, { label: "Freelancer" }, { label: "Just curious" }],
            timeoutMinutes: 120,
          },
          out: { choice0: "call", choice1: "call", choice2: "no", other: "resource", noReply: "resource" },
        },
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
        no: { type: "setResult", data: { result: "no_viable" }, out: { next: "resource" } },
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
