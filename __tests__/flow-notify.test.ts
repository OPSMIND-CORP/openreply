import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockPrisma, mockWorkspaceId } = vi.hoisted(() => ({
  mockPrisma: {
    lead: { findFirst: vi.fn(), findMany: vi.fn() },
    flowRun: { findFirst: vi.fn(), findMany: vi.fn() },
    workspace: { findUnique: vi.fn() },
    operationalEvent: { create: vi.fn() },
  },
  mockWorkspaceId: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/auth", () => ({ getCurrentWorkspaceId: mockWorkspaceId }));
vi.mock("@/lib/meta/oauth", () => ({
  decryptToken: (s: string) => s.replace(/^enc:/, ""),
  encryptToken: (s: string) => `enc:${s}`,
}));

import { assertPublicHttpsUrl, isPrivateAddress, UnsafeUrlError } from "@/lib/flows/ssrf";
import { sendNotification, signBody } from "@/lib/flows/notify";
import { GET as getLeads } from "@/app/api/leads/route";
import { NextRequest } from "next/server";

describe("notify webhook: SSRF guard", () => {
  it("rejects private, loopback and link-local addresses", () => {
    for (const ip of [
      "127.0.0.1",
      "10.1.2.3",
      "172.16.0.9",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "::1",
      "fe80::1",
      "fd00::1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::7f00:1",
      "::127.0.0.1",
      "64:ff9b::7f00:1",
      "64:ff9b::a9fe:a9fe",
      "2002:7f00:1::1",
      "2002:c0a8:101::",
      "2001:0:4136:e378:8000:63bf:3fff:fdd2",
    ]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    expect(isPrivateAddress("93.184.216.34")).toBe(false);
    expect(isPrivateAddress("2606:2800:220:1:248:1893:25c8:1946")).toBe(false);
    expect(isPrivateAddress("64:ff9b::5db8:d822")).toBe(false);
    expect(isPrivateAddress("2002:5db8:d822::1")).toBe(false);
  });

  it("only accepts https and checks every resolved address", async () => {
    const pub = async () => ["93.184.216.34"];
    await expect(assertPublicHttpsUrl("https://example.com/h", pub)).resolves.toBeInstanceOf(URL);
    await expect(assertPublicHttpsUrl("http://example.com/h", pub)).rejects.toBeInstanceOf(UnsafeUrlError);
    await expect(assertPublicHttpsUrl("https://u:p@example.com/", pub)).rejects.toBeInstanceOf(UnsafeUrlError);
    await expect(assertPublicHttpsUrl("https://127.0.0.1/", pub)).rejects.toBeInstanceOf(UnsafeUrlError);
    await expect(assertPublicHttpsUrl("https://[::1]/", pub)).rejects.toBeInstanceOf(UnsafeUrlError);
    // A public name that also resolves to an internal address is refused.
    await expect(
      assertPublicHttpsUrl("https://evil.example/", async () => ["93.184.216.34", "10.0.0.5"])
    ).rejects.toBeInstanceOf(UnsafeUrlError);
    await expect(assertPublicHttpsUrl("https://nx.example/", async () => [])).rejects.toBeInstanceOf(UnsafeUrlError);
  });
});

describe("notify webhook: signature and delivery", () => {
  beforeEach(() => vi.clearAllMocks());

  const payload = {
    lead: null,
    run: { id: "r1", campaign: "c", result: null, nodeId: "n" },
    note: "hi",
    conversation: [],
  };

  it("signs the exact body with HMAC-SHA256", () => {
    const body = JSON.stringify(payload);
    expect(signBody("s3cret", "1700000000", body)).toBe(
      `sha256=${createHmac("sha256", "s3cret").update(`1700000000.${body}`).digest("hex")}`
    );
  });

  it("refuses to post to an internal address and logs it without throwing", async () => {
    mockPrisma.workspace.findUnique.mockResolvedValue({
      notifyWebhookUrl: "https://127.0.0.1/hook",
      notifySecret: "enc:abc",
    });
    const post = vi.fn();
    await expect(sendNotification("w1", payload, { post })).resolves.toBeUndefined();
    expect(post).not.toHaveBeenCalled();
    expect(mockPrisma.operationalEvent.create).toHaveBeenCalledTimes(1);
  });

  it("posts the signature of the body it sends", async () => {
    mockPrisma.workspace.findUnique.mockResolvedValue({
      notifyWebhookUrl: "https://8.8.8.8/hook",
      notifySecret: "enc:abc",
    });
    const post = vi.fn().mockResolvedValue(200);
    await sendNotification("w1", payload, { post });
    const [, body, signature, timestamp] = post.mock.calls[0];
    expect(signature).toBe(signBody("abc", timestamp, body));
    expect(mockPrisma.operationalEvent.create).not.toHaveBeenCalled();
  });
});

describe("leads API: workspace scoping", () => {
  beforeEach(() => vi.clearAllMocks());

  it("is closed without a session", async () => {
    mockWorkspaceId.mockResolvedValue(null);
    const res = await getLeads(new NextRequest("http://x/api/leads"));
    expect(res.status).toBe(401);
    expect(mockPrisma.lead.findMany).not.toHaveBeenCalled();
  });

  it("only lists the caller's workspace, whatever the filters say", async () => {
    mockWorkspaceId.mockResolvedValue("w1");
    mockPrisma.lead.findMany.mockResolvedValue([]);
    mockPrisma.flowRun.findMany.mockResolvedValue([]);
    await getLeads(new NextRequest("http://x/api/leads?campaign=other&workspaceId=w2"));
    expect(mockPrisma.flowRun.findMany.mock.calls[0][0].where.workspaceId).toBe("w1");
    expect(mockPrisma.lead.findMany.mock.calls[0][0].where.workspaceId).toBe("w1");
  });

  it("does not return another workspace's lead by id", async () => {
    mockWorkspaceId.mockResolvedValue("w1");
    mockPrisma.lead.findFirst.mockResolvedValue(null);
    const res = await getLeads(new NextRequest("http://x/api/leads?id=foreign"));
    expect(res.status).toBe(404);
    expect(mockPrisma.lead.findFirst.mock.calls[0][0].where).toEqual({ id: "foreign", workspaceId: "w1" });
  });
});
