import { beforeEach, describe, expect, it, vi } from "vitest";

type UsageRow = {
  id: string;
  workspaceId: string;
  month: string;
  calls: number;
  costUsd: number;
  warned80: boolean;
  warnedCap: boolean;
};

const { mockPrisma, db, mockNotice } = vi.hoisted(() => {
  const db = {
    ws: { aiMonthlyCapUsd: 10 as number | string, aiMonthlyMaxCalls: 100, aiSecret: "enc:s3cret" as string | null },
    rows: new Map<string, UsageRow>(),
  };
  const matches = (row: UsageRow, where: Record<string, unknown>) =>
    Object.entries(where).every(([k, v]) => {
      const cur = (row as unknown as Record<string, unknown>)[k];
      if (v && typeof v === "object" && "lt" in (v as object)) return Number(cur) < Number((v as { lt: unknown }).lt);
      return cur === v;
    });
  const mockPrisma = {
    workspace: { findUnique: vi.fn(async () => db.ws) },
    operationalEvent: { create: vi.fn() },
    aiUsage: {
      createMany: vi.fn(async ({ data }: { data: { workspaceId: string; month: string }[] }) => {
        for (const d of data) {
          const key = `${d.workspaceId}|${d.month}`;
          if (!db.rows.has(key))
            db.rows.set(key, { id: key, ...d, calls: 0, costUsd: 0, warned80: false, warnedCap: false });
        }
        return { count: 0 };
      }),
      findUnique: vi.fn(async ({ where }: { where: { workspaceId_month: { workspaceId: string; month: string } } }) => {
        const w = where.workspaceId_month;
        return db.rows.get(`${w.workspaceId}|${w.month}`) ?? null;
      }),
      updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        let count = 0;
        for (const row of db.rows.values()) {
          if (!matches(row, where)) continue;
          count++;
          for (const [k, v] of Object.entries(data)) {
            const r = row as unknown as Record<string, unknown>;
            if (v && typeof v === "object" && "increment" in (v as object)) {
              r[k] = Number(r[k]) + Number((v as { increment: number }).increment);
            } else r[k] = v;
          }
        }
        return { count };
      }),
    },
  };
  return { mockPrisma, db, mockNotice: vi.fn() };
});

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/meta/oauth", () => ({
  decryptToken: (s: string) => s.replace(/^enc:/, ""),
  encryptToken: (s: string) => `enc:${s}`,
}));
vi.mock("@/lib/flows/notify", async (orig) => ({
  ...(await orig<typeof import("@/lib/flows/notify")>()),
  sendSpendNotice: mockNotice,
}));

import {
  callN8n,
  checkAiMessage,
  checkAiResponse,
  sanitizeFields,
  type AiRequest,
} from "@/lib/flows/ai";
import { signBody } from "@/lib/flows/notify";
import { aiMonthKey, recordAiCost, reserveAiCall } from "@/lib/flows/ai-usage";

const write = { mode: "write" as const, branches: ["viable", "no_viable"], maxChars: 400 };
const decide = { mode: "decide" as const, branches: ["viable", "no_viable"], maxChars: 400 };

describe("AI output rules", () => {
  it("a branch that does not exist is an error, in both modes", () => {
    expect(checkAiResponse({ branch: "otra", message: "hola" }, write).kind).toBe("error");
    expect(checkAiResponse({ branch: "otra" }, decide).kind).toBe("error");
    expect(checkAiResponse({ branch: "error" }, decide).kind).toBe("error");
    expect(checkAiResponse({ branch: "toString" }, decide).kind).toBe("error");
    expect(checkAiResponse({ branch: 3 }, decide).kind).toBe("error");
  });

  it("decide needs a branch and ignores the message", () => {
    expect(checkAiResponse({ message: "hola" }, decide).kind).toBe("error");
    expect(checkAiResponse({ branch: null, message: "hola" }, decide).kind).toBe("error");
    expect(checkAiResponse({ branch: "viable", message: "hola" }, decide)).toMatchObject({
      kind: "branch",
      branch: "viable",
      message: null,
    });
    // a message that would break the rules does not matter in decide
    expect(checkAiResponse({ branch: "viable", message: "https://x.es 149 euros" }, decide).kind).toBe("branch");
  });

  it("write: no branch with a valid message means send and wait; no branch and no message is an error", () => {
    expect(checkAiResponse({ branch: null, message: "¿Qué sector?" }, write)).toMatchObject({
      kind: "reply",
      message: "¿Qué sector?",
    });
    expect(checkAiResponse({ message: "¿Qué sector?" }, write).kind).toBe("reply");
    expect(checkAiResponse({ branch: null, message: null }, write).kind).toBe("error");
    expect(checkAiResponse({ branch: null, message: "   " }, write).kind).toBe("error");
    expect(checkAiResponse({}, write).kind).toBe("error");
  });

  it("write: a valid branch leaves the block and sends a valid message first; a bad message sends nothing and errors even with a valid branch", () => {
    expect(checkAiResponse({ branch: "viable", message: "Perfecto" }, write)).toMatchObject({
      kind: "branch",
      branch: "viable",
      message: "Perfecto",
    });
    expect(checkAiResponse({ branch: "viable" }, write)).toMatchObject({ kind: "branch", message: null });
    expect(checkAiResponse({ branch: "viable", message: "mira https://x.es" }, write).kind).toBe("error");
    expect(checkAiResponse({ branch: "pide_recurso", message: "mira www.x.es" }, write).kind).toBe("error");
  });

  it("pide_recurso works in either mode", () => {
    expect(checkAiResponse({ branch: "pide_recurso" }, decide).kind).toBe("resourceRequest");
    expect(checkAiResponse({ branch: "pide_recurso", message: "Te lo paso" }, write)).toMatchObject({
      kind: "resourceRequest",
      message: "Te lo paso",
    });
    expect(checkAiResponse({ branch: "pide_recurso", message: "Te lo paso" }, decide)).toMatchObject({
      kind: "resourceRequest",
      message: null,
    });
  });

  it("messages: no links, bare domains, amounts or overlong text", () => {
    const bad = [
      "Pues mira, el precio es\n\n99 para empresas",
      "mira https://opsmind.es/precios",
      "http://x.com",
      "entra en www.opsmind.es",
      "escríbenos en opsmind.es",
      "hablamos por wa.me/34600000000",
      "OPSMIND.ES",
      "mira ｈｔｔｐｓ：／／x．es",
      "opsmind[.]es",
      "cuesta 149 euros",
      "son 149 €",
      "149€",
      "$99 al mes",
      "99 USD",
      "149 EUR",
      "149eur",
      "mil euros",
      "dos mil euros al año",
      "1.490,50 euros",
      "unos 300 dólares",
      "a".repeat(401),
      // prices without a currency sign or word
      "Son 149 al mes",
      "cuesta 149",
      "149/mes",
      "desde 99 mensuales",
      "precio: 99",
      "tarifa de 299",
      "149 pesos",
      "ciento cuarenta y nueve pavos",
      "ciento cuarenta y nueve €",
      "ciento cuarenta y nueve al mes",
      "149,-",
      "100 bucks",
      "99 dls",
      "£20",
      "mil quinientos de cuota",
      "149 de cuota",
      // links in disguise
      "escríbenos en opsmind。es",
      "mi correo es info@opsmind.es",
      "info arroba opsmind",
      "entra en 185.12.3.4",
      "entra en opsmind punto es",
      "opsmind dot com",
      "entra en opsmind.pro",
      "mira opsmind.agency/precios",
      "Opsmind.es",
      "Cobramos 15% de comisión sobre lo que facturen",
      "Son 35 por hora de trabajo",
      "Te cobramos 5 por ciento de cada obra",
      "El presupuesto total sería de 4.500",
      "Pagarías 89 al trimestre aprox",
      "Entra en opsmind (punto) es y reserva",
    ];
    for (const m of bad) expect(checkAiMessage(m, 400), m).not.toBeNull();
    const ok = [
      "Somos 3 personas en el equipo",
      "Te llamamos en 24 horas",
      "Hola, ¿qué tal? Cuéntame un poco más.",
      "Tenemos 15 años de experiencia en reformas.",
      "Escríbeme entre las 10.30 y las 12.00",
      "Perfecto, lo vemos el 25.",
      "¿Cuántas obras hacéis al mes?",
      "¿Tardáis 2 días en hacer un presupuesto?",
      "¿Hacéis el presupuesto en 2 días?",
      "¿Trabajáis desde 2015?",
      "¿Sois 5 en el equipo?",
      "¿Perdéis 3 horas al día con los partes?",
      "¿Os piden 20 presupuestos al mes?",
      "¿Cuánto cuesta?",
      "Vale.me parece bien",
      "Gracias.Es justo lo que buscaba",
      "Vale, 5 minutos",
      "¿Cobráis a 30 días?",
      "¿Qué porcentaje de obras se retrasa, un 20%?",
      "Llevamos desde 2015 en esto",
    ];
    for (const m of ok) expect(checkAiMessage(m, 400), m).toBeNull();
    expect(checkAiMessage("a".repeat(400), 400)).toBeNull();
  });

  it("fields from n8n are untrusted", () => {
    const parsed = JSON.parse(
      '{"sector":"reformas","__proto__":"x","constructor":"y","bad key":"z","n":3,"o":{"a":1},"long":"' +
        "a".repeat(2000) +
        '","ok_2":"  bien  "}'
    );
    const f = sanitizeFields(parsed);
    expect(f).toEqual({ sector: "reformas", ok_2: "bien" });
    expect(Object.getPrototypeOf(f)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).x).toBeUndefined();
    const many: Record<string, string> = {};
    for (let i = 0; i < 50; i++) many[`k${i}`] = "v";
    expect(Object.keys(sanitizeFields(many))).toHaveLength(20);
    expect(sanitizeFields([1, 2])).toEqual({});
    expect(sanitizeFields("x")).toEqual({});
    // fields of a rejected answer are dropped
    expect(checkAiResponse({ branch: "nope", fields: { a: "b" } }, write)).toMatchObject({ kind: "error" });
  });

  it("cost: finite, not negative, not absurd, otherwise 0", () => {
    const cost = (v: unknown) => checkAiResponse({ branch: "viable", usage: { costUsd: v } }, decide).costUsd;
    expect(cost(0.0123)).toBe(0.0123);
    expect(cost(-1)).toBe(0);
    expect(cost(Number.NaN)).toBe(0);
    expect(cost("0.5")).toBe(0);
    expect(cost(1e9)).toBe(5); // a huge figure counts as the maximum, never as 0
    expect(cost(Infinity)).toBe(0);
    expect(cost(undefined)).toBe(0);
    expect(checkAiResponse({ branch: "viable" }, decide).costUsd).toBe(0);
  });
});

describe("n8n call: signature and transport", () => {
  const req: AiRequest = {
    runId: "r1",
    blockId: "ai",
    mode: "write",
    instructions: "x",
    branches: ["viable"],
    campaign: { name: "c", goal: null, postUrl: null, keyword: null },
    lead: { username: null, fields: {} },
    conversation: [],
  };

  it("uses the notify signature scheme: sha256 of timestamp.body, with a fixed vector", () => {
    expect(signBody("s3cret", "1700000000", JSON.stringify({ runId: "r1", mode: "write" }))).toBe(
      "sha256=60ba79e2205855ced8650fc82aa8f9ae81df22d51f4483a5da534e98d44fa577"
    );
  });

  it("signs the exact body it sends, with a timestamp in unix seconds", async () => {
    const post = vi.fn().mockResolvedValue({ status: 200, text: JSON.stringify({ branch: "viable" }) });
    const d = await callN8n("https://8.8.8.8/hook", "s3cret", req, { maxChars: 400, post });
    expect(d.kind).toBe("branch");
    const [, body, signature, timestamp] = post.mock.calls[0];
    expect(timestamp).toMatch(/^\d{10}$/);
    expect(signature).toBe(signBody("s3cret", timestamp, body));
    expect(JSON.parse(body).runId).toBe("r1");
  });

  it("a rejected answer (502) still reports what it cost; an empty 200 is an error", async () => {
    const post = vi
      .fn()
      .mockResolvedValueOnce({ status: 502, text: JSON.stringify({ error: "bad", usage: { costUsd: 0.02 } }) })
      .mockResolvedValueOnce({ status: 401, text: JSON.stringify({ error: "unauthorized", usage: { costUsd: -3 } }) })
      .mockResolvedValueOnce({ status: 502, text: "<html>" })
      .mockResolvedValueOnce({ status: 200, text: "" });
    expect(await callN8n("https://8.8.8.8/h", "s", req, { maxChars: 400, post })).toMatchObject({ kind: "error", costUsd: 0.02 });
    expect(await callN8n("https://8.8.8.8/h", "s", req, { maxChars: 400, post })).toMatchObject({ kind: "error", costUsd: 0 });
    expect(await callN8n("https://8.8.8.8/h", "s", req, { maxChars: 400, post })).toMatchObject({ kind: "error", costUsd: 0 });
    expect(await callN8n("https://8.8.8.8/h", "s", req, { maxChars: 400, post })).toMatchObject({ kind: "error", costUsd: 0 });
  });

  it("network error, non-2xx, bad JSON, and internal addresses are all errors; none throws", async () => {
    const fails = [
      vi.fn().mockRejectedValue(new Error("boom")),
      vi.fn().mockResolvedValue({ status: 500, text: "{}" }),
      vi.fn().mockResolvedValue({ status: 302, text: "" }),
      vi.fn().mockResolvedValue({ status: 200, text: "no json" }),
    ];
    for (const post of fails) {
      expect((await callN8n("https://8.8.8.8/h", "s", req, { maxChars: 400, post })).kind).toBe("error");
    }
    const post = vi.fn();
    expect((await callN8n("https://127.0.0.1/h", "s", req, { maxChars: 400, post })).kind).toBe("error");
    expect((await callN8n("http://8.8.8.8/h", "s", req, { maxChars: 400, post })).kind).toBe("error");
    expect(post).not.toHaveBeenCalled();
  });
});

describe("AI spend cap", () => {
  const now = new Date("2026-12-20T10:00:00Z");
  beforeEach(() => {
    vi.clearAllMocks();
    db.rows.clear();
    db.ws = { aiMonthlyCapUsd: 10, aiMonthlyMaxCalls: 100, aiSecret: "enc:s3cret" };
  });

  it("the month is the calendar month in Madrid", () => {
    expect(aiMonthKey(new Date("2026-12-31T23:30:00Z"))).toBe("2027-01");
    expect(aiMonthKey(new Date("2026-12-31T22:30:00Z"))).toBe("2026-12");
  });

  it("cap reached: the call is refused (so n8n is never called) and the cap notice goes out once", async () => {
    db.rows.set("w1|2026-12", { id: "w1|2026-12", workspaceId: "w1", month: "2026-12", calls: 5, costUsd: 10, warned80: true, warnedCap: false });
    expect(await reserveAiCall("w1", now)).toEqual({ allowed: false, reason: "cap" });
    expect(await reserveAiCall("w1", now)).toEqual({ allowed: false, reason: "cap" });
    expect(db.rows.get("w1|2026-12")!.calls).toBe(5);
    expect(mockNotice).toHaveBeenCalledTimes(1);
    expect(mockNotice.mock.calls[0][1]).toMatchObject({ kind: "cap" });
  });

  it("the call limit also stops calls", async () => {
    db.ws.aiMonthlyMaxCalls = 2;
    expect((await reserveAiCall("w1", now)).allowed).toBe(true);
    expect((await reserveAiCall("w1", now)).allowed).toBe(true);
    expect(await reserveAiCall("w1", now)).toEqual({ allowed: false, reason: "calls" });
  });

  it("a call without usage counts as a call at cost 0", async () => {
    expect((await reserveAiCall("w1", now)).allowed).toBe(true);
    await recordAiCost("w1", 0, now);
    await recordAiCost("w1", Number.NaN, now);
    await recordAiCost("w1", -5, now);
    const row = db.rows.get("w1|2026-12")!;
    expect(row.calls).toBe(1);
    expect(row.costUsd).toBe(0);
  });

  it("the 80 % notice is sent once, however many calls cross it", async () => {
    for (let i = 0; i < 6; i++) {
      expect((await reserveAiCall("w1", now)).allowed).toBe(true);
      await recordAiCost("w1", 1.5, now); // 9 USD after the sixth: past 80 % of 10
    }
    expect(mockNotice).toHaveBeenCalledTimes(1);
    expect(mockNotice.mock.calls[0][1]).toMatchObject({ kind: "warn80" });
    expect(db.rows.get("w1|2026-12")!.costUsd).toBeCloseTo(9);
  });

  it("two workers recording at the same moment send the warning only once", async () => {
    await reserveAiCall("w1", now);
    await Promise.all([recordAiCost("w1", 4.5, now), recordAiCost("w1", 4.5, now)]);
    expect(mockNotice).toHaveBeenCalledTimes(1);
  });

  it("reaching the cap sends the cap notice once, after the 80 % one", async () => {
    for (const cost of [4.9, 4.9, 0.2]) {
      await reserveAiCall("w1", now);
      await recordAiCost("w1", cost, now);
    }
    expect(mockNotice.mock.calls.map((c) => c[1].kind)).toEqual(["warn80", "cap"]);
  });
});
