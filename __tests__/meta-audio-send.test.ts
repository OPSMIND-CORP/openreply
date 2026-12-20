import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ set: vi.fn(async () => "OK") }));
vi.mock("@/lib/queue/client", () => ({ getRedisConnection: () => ({ set: h.set }) }));

import { sendDirectAudio, SENT_MID_TTL_SECONDS } from "@/lib/meta/client";

beforeEach(() => {
  vi.clearAllMocks();
  process.env.REDIS_URL = "redis://x";
});

describe("sendDirectAudio", () => {
  it("sends the audio attachment and records the message id, so its echo is not taken for Manuel", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ recipient_id: "u1", message_id: "mid.AUDIO" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const res = await sendDirectAudio("tok", "ig1", "u1", "https://dm.test/api/audio/x.m4a?exp=1&sig=2");
    expect(res.message_id).toBe("mid.AUDIO");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toMatch(/\/ig1\/messages$/);
    expect(JSON.parse(init.body as string)).toEqual({
      recipient: { id: "u1" },
      message: { attachment: { type: "audio", payload: { url: "https://dm.test/api/audio/x.m4a?exp=1&sig=2" } } },
    });
    expect(h.set).toHaveBeenCalledWith("sentmid:mid.AUDIO", "1", "EX", SENT_MID_TTL_SECONDS);
    vi.unstubAllGlobals();
  });
});
