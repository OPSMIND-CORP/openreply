import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FlowGraph } from "../lib/flows/graph";
import { validateForPublish } from "../lib/flows/validate";
import { buildOfficeGraph } from "../lib/flows/office";
import { advance, type EngineEffects, type OutboundMessage, type RunState } from "../lib/flows/engine";

const { mockPrisma, publish } = vi.hoisted(() => ({
  mockPrisma: {
    automation: {
      findUnique: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    flowVersion: { findFirst: vi.fn() },
    workspace: { findUnique: vi.fn() },
    audioAsset: { findMany: vi.fn() },
  },
  publish: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/flows/publish", () => ({
  publishGraph: publish,
  PublishError: class PublishError extends Error {
    status = 409;
  },
}));

import { POST as create } from "../app/api/office/campaigns/route";
import { POST as activate } from "../app/api/office/campaigns/activate/route";

const URL_BOOK = "https://opsmind.es/reserva?utm_source=instagram&utm_medium=dm&utm_content=oficina";
const template: FlowGraph = {
  schema: 1,
  start: "trigger",
  promisedResourceNodeId: "resource",
  nodes: {
    trigger: {
      type: "trigger",
      data: {
        keywords: ["oficina"], wholeWordMatch: true, matchAnyWord: false, postId: "123",
        matchAnyPost: false, pendingNextReel: false, dmTriggerEnabled: true,
        publicReply: { enabled: true, messages: ["Hecho"] },
      },
      out: { next: "hello" },
    },
    hello: { type: "message", data: { text: "Hola", links: [], choices: [{ label: "Claro" }] }, out: { choice0: "sector" } },
    sector: {
      type: "ai",
      data: { webhookUrl: "https://n8n.example/hook", mode: "write", instructions: "x", branches: ["viable", "no_viable"], timeoutMinutes: 60 },
      out: { viable: "audio", no_viable: "resource", error: "resource", noReply: "resource" },
    },
    audio: { type: "audio", data: { audioId: "aud1" }, out: { next: "call" } },
    call: { type: "booking", data: { text: "Reserva", label: "Reservar", url: URL_BOOK, trackedLinkId: "tl1", setResult: "viable" }, out: { next: "resource" } },
    resource: { type: "resource", data: { text: "Tu recurso", label: "Abrir", url: "https://example.com/r", trackedLinkId: "tl2" }, out: { next: "end" } },
    end: { type: "end", data: {}, out: {} },
  },
};

const input = {
  key: "pub:1:127",
  keyword: "Margen",
  publicReply: "Te lo mando",
  hello: "Hola, ¿te cuento?",
  utmContent: "127",
  resource: { text: "Aquí va", label: "Descargar", url: "https://opsmind.es/r/127" },
};

describe("buildOfficeGraph", () => {
  it("con recurso: el grafo pasa validateForPublish y no toca la plantilla", () => {
    const before = JSON.stringify(template);
    const g = buildOfficeGraph(template, input);
    expect(validateForPublish(g)).toEqual({ ok: true });
    expect(JSON.stringify(template)).toBe(before);
    const t = g.nodes.trigger;
    expect(t.type === "trigger" && t.data.postId).toBe("office:pub:1:127");
    expect(t.type === "trigger" && t.data.dmTriggerEnabled).toBe(false);
    expect(t.type === "trigger" && t.data.keywords).toEqual(["margen", "Margen", "MARGEN"]);
    const call = g.nodes.call;
    expect(call.type === "booking" && call.data.url).toContain("utm_content=127");
    expect(call.type === "booking" && call.data.trackedLinkId).toBeUndefined();
  });

  it("sin recurso: lo quita y las salidas van a una segunda reserva; pasa validateForPublish", () => {
    const g = buildOfficeGraph(template, { ...input, resource: null });
    expect(validateForPublish(g)).toEqual({ ok: true });
    expect(g.promisedResourceNodeId).toBeUndefined();
    expect(Object.values(g.nodes).some((n) => n.type === "resource")).toBe(false);
    const ai = g.nodes.sector;
    const second = g.nodes[(ai.out as Record<string, string>).no_viable];
    expect(second.type === "booking" && second.data.setResult).toBeUndefined();
    expect(second.type === "booking" && second.data.text).toContain("reservar tu llamada");
  });
});

const req = (body: unknown, auth: string | null = "Bearer s3cret") =>
  new Request("http://x/api", {
    method: "POST",
    headers: { "content-type": "application/json", ...(auth ? { authorization: auth } : {}) },
    body: JSON.stringify(body),
  }) as never;

const createBody = { ...input, siblings: [], name: "Vídeo 127", account: "@OpsMind" };
const activateBody = { key: "pub:1:127", siblings: [], postId: "17900", postUrl: "https://www.instagram.com/reel/abc/" };

beforeEach(() => {
  vi.resetAllMocks();
  process.env.OFFICE_API_SECRET = "s3cret";
  process.env.OFFICE_TEMPLATE_AUTOMATION_ID = "tpl";
});

describe("entrada de la oficina: acceso", () => {
  it("sin clave o con otra no se entra, y sin configurar está cerrada", async () => {
    for (const fn of [create, activate]) {
      expect((await fn(req(createBody, null))).status).toBe(401);
      expect((await fn(req(createBody, "Bearer otra"))).status).toBe(401);
    }
    delete process.env.OFFICE_API_SECRET;
    expect((await create(req(createBody, "Bearer "))).status).toBe(503);
    process.env.OFFICE_API_SECRET = "s3cret";
    delete process.env.OFFICE_TEMPLATE_AUTOMATION_ID;
    expect((await activate(req(activateBody))).status).toBe(503);
    expect(mockPrisma.automation.findUnique).not.toHaveBeenCalled();
  });
});

describe("crear", () => {
  const tpl = {
    id: "tpl", workspaceId: "w", instagramAccountId: "ig", wholeWordMatch: true,
    activeFlowVersionId: "v0", instagramAccount: { id: "ig", username: "opsmind" },
  };
  beforeEach(() => {
    mockPrisma.flowVersion.findFirst.mockResolvedValue({ graph: template });
    mockPrisma.workspace.findUnique.mockResolvedValue({ aiSecret: "k" });
    mockPrisma.audioAsset.findMany.mockResolvedValue([{ id: "aud1" }]);
    mockPrisma.automation.findMany.mockResolvedValue([]);
  });

  it("repetir la creación no duplica: devuelve la existente sin publicar", async () => {
    mockPrisma.automation.findUnique
      .mockResolvedValueOnce(tpl)
      .mockResolvedValueOnce({ id: "a1", isActive: false, activeFlowVersionId: "v1" });
    const res = await create(req(createBody));
    expect((await res.json()).data).toMatchObject({ id: "a1", created: false });
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it("dos creaciones a la vez: la que pierde (P2002) usa la fila de la otra", async () => {
    mockPrisma.automation.findUnique
      .mockResolvedValueOnce(tpl)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "a1", isActive: false, activeFlowVersionId: "v1" });
    mockPrisma.automation.create.mockRejectedValue(Object.assign(new Error("u"), { code: "P2002" }));
    const res = await create(req(createBody));
    expect((await res.json()).data).toMatchObject({ id: "a1", created: false });
    expect(publish).not.toHaveBeenCalled();
  });

  it("si la fila quedó sin flujo, el reintento lo publica", async () => {
    const row = { id: "a1", isActive: false, activeFlowVersionId: null };
    mockPrisma.automation.findUnique.mockResolvedValueOnce(tpl).mockResolvedValueOnce(row);
    mockPrisma.automation.findUniqueOrThrow.mockResolvedValue({ ...row, activeFlowVersionId: "v1" });
    publish.mockResolvedValue({});
    const res = await create(req(createBody));
    expect(res.status).toBe(200);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
  });

  it("otra cuenta o palabra en uso: no crea nada", async () => {
    mockPrisma.automation.findUnique.mockResolvedValueOnce(tpl);
    expect((await create(req({ ...createBody, account: "otra" }))).status).toBe(409);
    mockPrisma.automation.findUnique.mockResolvedValueOnce(tpl).mockResolvedValueOnce(null);
    mockPrisma.automation.findMany.mockResolvedValue([{ keywords: ["MÁRGEN"] }]);
    const res = await create(req(createBody));
    expect((await res.json()).code).toBe("keyword_taken");
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
  });
});

describe("activar", () => {
  it("una campaña sin officeKey (creada a mano) no se toca", async () => {
    mockPrisma.automation.findUnique.mockResolvedValue(null);
    const res = await activate(req(activateBody));
    expect(res.status).toBe(404);
    expect(mockPrisma.automation.findUnique).toHaveBeenCalledWith({ where: { officeKey: "pub:1:127" } });
    expect(mockPrisma.automation.update).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  const row = {
    id: "a1", workspaceId: "w", instagramAccountId: "ig", isActive: false, postId: "office:pub:1:127",
    activeFlowVersionId: "v1", flowDraft: null, keywords: ["Margen"],
  };

  it("con el flujo incompleto no se activa", async () => {
    mockPrisma.automation.findUnique.mockResolvedValue(row);
    mockPrisma.automation.findMany.mockResolvedValue([]);
    const g = buildOfficeGraph(template, input);
    const broken = { ...g, nodes: { ...g.nodes, resource: { ...g.nodes.resource, data: { text: "x", label: "y", url: "https://" } } } };
    mockPrisma.flowVersion.findFirst.mockResolvedValue({ graph: broken });
    mockPrisma.workspace.findUnique.mockResolvedValue({ aiSecret: "k" });
    mockPrisma.audioAsset.findMany.mockResolvedValue([{ id: "aud1" }]);
    const res = await activate(req(activateBody));
    expect(res.status).toBe(422);
    expect(publish).not.toHaveBeenCalled();
    expect(mockPrisma.automation.update).not.toHaveBeenCalled();
  });

  it("publica el flujo con el reel real y lo enciende en la misma operación", async () => {
    mockPrisma.automation.findUnique.mockResolvedValue(row);
    mockPrisma.automation.findMany.mockResolvedValue([]);
    mockPrisma.flowVersion.findFirst.mockResolvedValue({ graph: buildOfficeGraph(template, input) });
    mockPrisma.workspace.findUnique.mockResolvedValue({ aiSecret: "k" });
    mockPrisma.audioAsset.findMany.mockResolvedValue([{ id: "aud1" }]);
    publish.mockResolvedValue({});
    const res = await activate(req(activateBody));
    expect((await res.json()).data).toMatchObject({ isActive: true, draftPending: false });
    const [, graph, url, opts] = publish.mock.calls[0];
    expect(graph.nodes.trigger.data.postId).toBe("17900");
    expect(url).toBe(activateBody.postUrl);
    expect(opts.activate).toBe(true);
  });

  it("repetirla cuando ya está activa no cambia nada", async () => {
    mockPrisma.automation.findUnique.mockResolvedValue({ ...row, isActive: true, postId: "17900" });
    const res = await activate(req(activateBody));
    expect(res.status).toBe(200);
    expect(publish).not.toHaveBeenCalled();
    expect(mockPrisma.automation.update).not.toHaveBeenCalled();
  });
});

describe("vídeo de llamada, sin recurso", () => {
  it("quien pide el enlace lo recibe en ese momento, con el nombre del vídeo", async () => {
    const graph = buildOfficeGraph(template, { ...input, resource: null });
    const sent: OutboundMessage[] = [];
    const now = new Date("2026-12-20T12:00:00Z");
    const fx: EngineEffects = {
      send: async (msg) => (sent.push(msg), "sent"),
      schedule: async () => {},
      setLeadFields: async () => {},
      notifyManuel: async () => {},
      markNeedsManuel: async () => {},
      followsAccount: async () => true,
      callAi: async () => ({ kind: "resourceRequest", fields: {}, message: null, costUsd: 0 }),
      now: () => now,
    };
    const run = {
      id: "r", nodeId: "sector", status: "ACTIVE", waitingFor: null, waitUntil: null, lastInboundAt: now,
      resourceSentAt: null, stepCount: 0, aiTurns: 0, vars: {}, result: null,
    } as RunState;
    const out = await advance(graph, run, { kind: "start" }, fx);
    expect(out.status).toBe("DONE");
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent[0])).toContain(`utm_content=${input.utmContent}`);
  });
});
