import { describe, it, expect, vi, beforeEach } from "vitest";
import { automationToGraph } from "../lib/flows/convert";

const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: {
    flowVersion: {
      findUnique: vi.fn(),
      aggregate: vi.fn(),
      create: vi.fn(),
    },
    flowRun: {
      findFirst: vi.fn(),
      update: vi.fn(),
      create: vi.fn(),
    },
  },
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));

import { loadActiveFlow, recordRunStep } from "@/lib/flows/store";

const auto = {
  id: "auto_1",
  updatedAt: new Date("2026-12-20T10:00:00Z"),
  keywords: ["LINK"],
  dmMessage: "Hola {username}",
};
const graph = automationToGraph(auto);

describe("flow store", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("crea una sola versión por cada updatedAt aunque dos workers lleguen a la vez", async () => {
    mockPrisma.flowVersion.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "v1", graph });
    mockPrisma.flowVersion.aggregate.mockResolvedValue({ _max: { version: null } });
    mockPrisma.flowVersion.create.mockRejectedValue(
      Object.assign(new Error("unique"), { code: "P2002" }),
    );
    await expect(loadActiveFlow(auto)).resolves.toMatchObject({ versionId: "v1" });
    expect(mockPrisma.flowVersion.create).toHaveBeenCalledTimes(1);
  });

  it("reutiliza la versión existente si la campaña no ha cambiado", async () => {
    mockPrisma.flowVersion.findUnique.mockResolvedValue({ id: "v7", graph });
    await expect(loadActiveFlow(auto)).resolves.toMatchObject({ versionId: "v7" });
    expect(mockPrisma.flowVersion.create).not.toHaveBeenCalled();
  });

  it("numera la versión nueva tras la última", async () => {
    mockPrisma.flowVersion.findUnique.mockResolvedValue(null);
    mockPrisma.flowVersion.aggregate.mockResolvedValue({ _max: { version: 3 } });
    mockPrisma.flowVersion.create.mockResolvedValue({ id: "v4" });
    await expect(loadActiveFlow(auto)).resolves.toMatchObject({ versionId: "v4" });
    expect(mockPrisma.flowVersion.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ automationId: "auto_1", version: 4 }),
    });
  });

  it("registrar una ejecución nunca lanza", async () => {
    mockPrisma.flowRun.findFirst.mockRejectedValue(new Error("db caída"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      recordRunStep({
        workspaceId: "w",
        automationId: "auto_1",
        instagramAccountId: "ig",
        igUserId: "u",
        flowVersionId: "v1",
        nodeId: "links",
        status: "DONE",
      }),
    ).resolves.toBeUndefined();
  });

  it("loadActiveFlow falls back to the in-memory graph when the database fails", async () => {
    mockPrisma.flowVersion.findUnique.mockRejectedValue(new Error("db caída"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(loadActiveFlow(auto)).resolves.toEqual({
      versionId: "unsaved",
      graph,
    });
  });

  it("recordRunStep does nothing for an unsaved version", async () => {
    await recordRunStep({
      workspaceId: "w",
      automationId: "auto_1",
      instagramAccountId: "ig",
      igUserId: "u",
      flowVersionId: "unsaved",
      nodeId: "links",
      status: "DONE",
    });
    expect(mockPrisma.flowRun.findFirst).not.toHaveBeenCalled();
    expect(mockPrisma.flowRun.create).not.toHaveBeenCalled();
  });
});
