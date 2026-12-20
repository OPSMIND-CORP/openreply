import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
const h = vi.hoisted(() => ({
  ctx: { value: null as null | { workspaceId: string; role: string } },
  convert: vi.fn(),
  assets: [] as Record<string, unknown>[],
  automations: [] as Record<string, unknown>[],
  runs: [] as Record<string, unknown>[],
  prisma: {
    audioAsset: { findMany: vi.fn(), findFirst: vi.fn(), deleteMany: vi.fn(), create: vi.fn(), updateMany: vi.fn() },
    automation: { findMany: vi.fn() },
    flowRun: { findMany: vi.fn() },
  },
}));
vi.mock("@/lib/db/client", () => ({ prisma: h.prisma }));
vi.mock("@/lib/workspace-access", () => ({
  getCurrentWorkspaceContext: async () => h.ctx.value,
  canManageWorkspace: (role: string) => role === "OWNER" || role === "ADMIN",
}));
vi.mock("@/lib/audio/convert", async (orig) => ({
  ...(await orig<typeof import("@/lib/audio/convert")>()),
  convertToM4a: h.convert,
}));

import { NextRequest } from "next/server";
import { DELETE, GET, POST } from "@/app/api/audios/route";
import { POST as TRANSCRIBE } from "@/app/api/audios/transcribe/route";

const mk = (id: string, workspaceId: string, name = id): Row => ({
  id,
  workspaceId,
  name,
  transcript: null,
  mime: "audio/mp4",
  size: 10,
  durationSec: 3,
  data: Buffer.from("secret-bytes"),
  createdAt: new Date("2026-12-24T10:00:00Z"),
});

const url = (q = "") => `https://dm.test/api/audios${q}`;

beforeEach(() => {
  process.env.ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  process.env.NEXTAUTH_URL = "https://dm.test";
  vi.clearAllMocks();
  h.ctx.value = { workspaceId: "ws1", role: "OWNER" };
  h.assets = [mk("audio_ws1", "ws1", "Saludo"), mk("audio_ws2", "ws2", "Ajeno")];
  h.automations = [];
  h.runs = [];
  const sel = (row: Row, select?: Record<string, boolean>) =>
    select ? Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, row[k]])) : row;
  h.prisma.audioAsset.findMany.mockImplementation(async ({ where, select }: { where: Row; select?: Record<string, boolean> }) =>
    h.assets.filter((a) => a.workspaceId === where.workspaceId).map((a) => sel(a, select))
  );
  h.prisma.audioAsset.findFirst.mockImplementation(async ({ where, select }: { where: Row; select?: Record<string, boolean> }) => {
    const a = h.assets.find((x) => x.id === where.id && x.workspaceId === where.workspaceId);
    return a ? sel(a, select) : null;
  });
  h.prisma.audioAsset.deleteMany.mockImplementation(async ({ where }: { where: Row }) => {
    const before = h.assets.length;
    h.assets = h.assets.filter((a) => !(a.id === where.id && a.workspaceId === where.workspaceId));
    return { count: before - h.assets.length };
  });
  h.prisma.automation.findMany.mockImplementation(async () => h.automations);
  h.prisma.flowRun.findMany.mockImplementation(async () => h.runs);
});

const graphWith = (audioId: string) => ({
  schema: 1,
  start: "t",
  nodes: { a: { type: "audio", data: { audioId }, out: { next: "e" } }, e: { type: "end", data: {}, out: {} } },
});

describe("audio library", () => {
  it("lists only the workspace's own audios and never reads or returns the bytes", async () => {
    const res = await GET();
    const body = await res.json();
    expect(body.data.map((a: Row) => a.id)).toEqual(["audio_ws1"]);
    expect(JSON.stringify(body)).not.toContain("secret-bytes");
    expect(body.data[0]).not.toHaveProperty("data");
    expect(body.data[0].previewUrl).toMatch(/\/api\/audio\/audio_ws1\.m4a\?exp=\d+&sig=[a-f0-9]{64}$/);
    for (const call of h.prisma.audioAsset.findMany.mock.calls) {
      expect(call[0].select).toBeDefined();
      expect(call[0].select.data).toBeUndefined();
    }
  });

  it("another workspace's audio cannot be deleted: 404 and it stays", async () => {
    const res = await DELETE(new NextRequest(url("?id=audio_ws2"), { method: "DELETE" }));
    expect(res.status).toBe(404);
    expect(h.assets.map((a) => a.id)).toContain("audio_ws2");
  });

  it("deletes an unused audio of its own workspace", async () => {
    const res = await DELETE(new NextRequest(url("?id=audio_ws1"), { method: "DELETE" }));
    expect(res.status).toBe(200);
    expect(h.assets.map((a) => a.id)).toEqual(["audio_ws2"]);
  });

  it("refuses to delete (409 with the campaign names) when an active version, a draft or an open run uses it", async () => {
    h.automations = [
      { id: "a1", name: "Camp activa", flowDraft: null, activeFlowVersion: { graph: graphWith("audio_ws1") } },
      { id: "a2", name: "Camp borrador", flowDraft: graphWith("audio_ws1"), activeFlowVersion: null },
      { id: "a3", name: "Otra", flowDraft: graphWith("otro"), activeFlowVersion: { graph: graphWith("otro") } },
    ];
    h.runs = [{ automation: { id: "a4", name: "Camp con conversación abierta" }, flowVersion: { graph: graphWith("audio_ws1") } }];
    const res = await DELETE(new NextRequest(url("?id=audio_ws1"), { method: "DELETE" }));
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.campaigns.sort()).toEqual(["Camp activa", "Camp borrador", "Camp con conversación abierta"].sort());
    expect(h.assets.map((a) => a.id)).toContain("audio_ws1");
  });

  it("writing needs the campaign role: a plain member gets 403 and nothing is converted", async () => {
    h.ctx.value = { workspaceId: "ws1", role: "MEMBER" };
    const fd = new FormData();
    fd.set("file", new File([Buffer.from("x")], "a.mp3"));
    fd.set("name", "x");
    const res = await POST(new NextRequest(url(), { method: "POST", body: fd }));
    expect(res.status).toBe(403);
    expect(h.convert).not.toHaveBeenCalled();
    const del = await DELETE(new NextRequest(url("?id=audio_ws1"), { method: "DELETE" }));
    expect(del.status).toBe(403);
    expect((await GET()).status).toBe(200);
  });
});

describe("transcribing", () => {
  it("only an owner or admin, and only an audio of their own workspace, reaches the transcriber", async () => {
    process.env.STT_URL = "http://stt.test";
    const stt = vi.fn(async () => Response.json({ text: " Hola [música]\n qué tal" }));
    vi.stubGlobal("fetch", stt);
    const call = (id: string) => TRANSCRIBE(new NextRequest(url(`/transcribe?id=${id}`), { method: "POST" }));
    expect((await call("audio_ws2")).status).toBe(404);
    h.ctx.value = { workspaceId: "ws1", role: "MEMBER" };
    expect((await call("audio_ws1")).status).toBe(403);
    expect(stt).not.toHaveBeenCalled();
    h.ctx.value = { workspaceId: "ws1", role: "OWNER" };
    expect(await (await call("audio_ws1")).json()).toEqual({ success: true, data: { transcript: "Hola qué tal" } });
    vi.unstubAllGlobals();
  });
});

describe("publishing checks the audios", () => {
  it("names the audio blocks whose audio is not in the workspace (deleted, or another workspace's)", async () => {
    const { missingAudioBlocks } = await import("@/lib/audio/usage");
    h.prisma.audioAsset.findMany.mockImplementation(async ({ where }: { where: { workspaceId: string; id: { in: string[] } } }) =>
      h.assets.filter((a) => a.workspaceId === where.workspaceId && where.id.in.includes(a.id as string)).map((a) => ({ id: a.id }))
    );
    const graph = {
      nodes: {
        ok: { type: "audio", data: { audioId: "audio_ws1" } },
        gone: { type: "audio", data: { audioId: "deleted" } },
        theirs: { type: "audio", data: { audioId: "audio_ws2" } },
        end: { type: "end", data: {} },
      },
    };
    const missing = await missingAudioBlocks(graph, "ws1");
    expect(missing.map((m) => m.nodeId)).toEqual(["gone", "theirs"]);
  });
});
