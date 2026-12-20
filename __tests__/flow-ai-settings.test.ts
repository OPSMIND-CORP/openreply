import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: {
    workspace: { findUnique: vi.fn(), update: vi.fn() },
    workspaceMember: { findFirst: vi.fn() },
    aiUsage: { findUnique: vi.fn() },
  },
}));

const mockContext = (role: string) =>
  mockPrisma.workspaceMember.findFirst.mockResolvedValue({ workspaceId: "w1", workspace: { id: "w1" }, role });

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/meta/oauth", () => ({
  encryptToken: (s: string) => `enc:${s}`,
  decryptToken: (s: string) => s.replace(/^enc:/, ""),
}));
vi.mock("@/lib/auth", () => ({ getCurrentUserId: async () => "u1" }));
vi.mock("@/lib/workspace", () => ({ ensureWorkspaceForUser: vi.fn() }));

import { GET, PUT } from "@/app/api/workspace/ai/route";
import { NextRequest } from "next/server";

const put = (body: unknown) =>
  PUT(new NextRequest("http://localhost/api/workspace/ai", { method: "PUT", body: JSON.stringify(body) }));

describe("AI settings route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockContext("OWNER");
    mockPrisma.workspace.findUnique.mockResolvedValue({
      aiSecret: "enc:topsecret",
      aiMonthlyCapUsd: 50,
      aiMonthlyMaxCalls: 30000,
    });
    mockPrisma.aiUsage.findUnique.mockResolvedValue({ calls: 3, costUsd: 0.5 });
  });

  it("never returns the stored secret", async () => {
    const res = await GET();
    const text = JSON.stringify(await res.json());
    expect(text).not.toContain("topsecret");
    expect(JSON.parse(text).data.hasSecret).toBe(true);
  });

  it("only owners and admins change anything", async () => {
    mockContext("MEMBER");
    const res = await put({ capUsd: 5, rotateSecret: true });
    expect(res.status).toBe(403);
    expect(mockPrisma.workspace.update).not.toHaveBeenCalled();
  });

  it("rejects numbers that are not sane", async () => {
    for (const body of [{ capUsd: -1 }, { capUsd: 1e9 }, { maxCalls: 1.5 }, { maxCalls: -3 }, { capUsd: "5" }]) {
      expect((await put(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(mockPrisma.workspace.update).not.toHaveBeenCalled();
  });

  it("shows a rotated secret once and stores it encrypted", async () => {
    const res = await put({ rotateSecret: true });
    const data = (await res.json()).data;
    expect(data.newSecret).toMatch(/^[0-9a-f]{64}$/);
    expect(mockPrisma.workspace.update.mock.calls[0][0].data.aiSecret).toBe(`enc:${data.newSecret}`);
    const plain = await put({ capUsd: 10 });
    expect((await plain.json()).data.newSecret).toBeUndefined();
  });
});
