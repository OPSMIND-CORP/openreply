import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  prisma: { audioAsset: { findUnique: vi.fn() } },
}));
vi.mock("@/lib/db/client", () => ({ prisma: h.prisma }));

import { NextRequest } from "next/server";
import { GET } from "@/app/api/audio/[id]/route";
import { signedAudioUrl, signAudio, verifyAudioSignature } from "@/lib/audio/sign";

const ID_A = "cmaudioaaaaaaaaaaaaaaaaaa";
const ID_B = "cmaudiobbbbbbbbbbbbbbbbbb";
const NOW = 1_800_000_000_000;
const bytes = Buffer.from("fake-m4a-bytes");

function req(path: string) {
  return new NextRequest(`https://dm.test${path}`);
}
function call(idParam: string, query: string) {
  return GET(req(`/api/audio/${idParam}${query}`), { params: Promise.resolve({ id: idParam }) });
}
function parts(url: string) {
  const u = new URL(url);
  return { exp: u.searchParams.get("exp")!, sig: u.searchParams.get("sig")! };
}

beforeEach(() => {
  process.env.ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  process.env.NEXTAUTH_URL = "https://dm.test";
  vi.clearAllMocks();
  vi.useRealTimers();
  h.prisma.audioAsset.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
    where.id === ID_A ? { data: bytes, mime: "audio/mp4", size: bytes.length } : null
  );
});

describe("signed audio URL", () => {
  it("serves the audio with a valid signature, with the right headers", async () => {
    const url = signedAudioUrl(ID_A);
    expect(url).toMatch(/^https:\/\/dm\.test\/api\/audio\/cmaudioaaaaaaaaaaaaaaaaaa\.m4a\?exp=\d+&sig=[a-f0-9]{64}$/);
    const { exp, sig } = parts(url);
    const res = await call(`${ID_A}.m4a`, `?exp=${exp}&sig=${sig}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("audio/mp4");
    expect(res.headers.get("content-length")).toBe(String(bytes.length));
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(Buffer.from(await res.arrayBuffer()).equals(bytes)).toBe(true);
  });

  it("an expired URL is a 404 and never touches the database", async () => {
    const { exp, sig } = parts(signedAudioUrl(ID_A, { now: NOW }));
    vi.useFakeTimers({ now: NOW + 61 * 60_000 });
    const res = await call(ID_A, `?exp=${exp}&sig=${sig}`);
    expect(res.status).toBe(404);
    expect(h.prisma.audioAsset.findUnique).not.toHaveBeenCalled();
  });

  it("the signature of another audio does not open this one", async () => {
    const other = parts(signedAudioUrl(ID_B));
    const res = await call(ID_A, `?exp=${other.exp}&sig=${other.sig}`);
    expect(res.status).toBe(404);
    expect(h.prisma.audioAsset.findUnique).not.toHaveBeenCalled();
  });

  it("a tampered expiry, a missing or malformed signature and a bad id are all 404", async () => {
    const { exp, sig } = parts(signedAudioUrl(ID_A));
    const later = String(Number(exp) + 3600);
    for (const [id, q] of [
      [ID_A, `?exp=${later}&sig=${sig}`],
      [ID_A, `?exp=${exp}`],
      [ID_A, `?exp=${exp}&sig=${sig.slice(2)}`],
      [ID_A, `?exp=${exp}&sig=${"z".repeat(64)}`],
      ["../../etc/passwd", `?exp=${exp}&sig=${sig}`],
      ["x", `?exp=${exp}&sig=${sig}`],
    ] as const) {
      expect((await call(id, q)).status).toBe(404);
    }
    expect(h.prisma.audioAsset.findUnique).not.toHaveBeenCalled();
  });

  it("a deleted audio with a valid signature is a 404", async () => {
    h.prisma.audioAsset.findUnique.mockResolvedValue(null);
    const { exp, sig } = parts(signedAudioUrl(ID_A));
    expect((await call(ID_A, `?exp=${exp}&sig=${sig}`)).status).toBe(404);
  });

  it("the key is derived from the encryption key: another key does not verify", () => {
    const exp = Math.floor(NOW / 1000) + 600;
    const sig = signAudio(ID_A, exp);
    expect(verifyAudioSignature(ID_A, String(exp), sig, NOW)).toBe(true);
    process.env.ENCRYPTION_KEY = "f".repeat(64);
    expect(verifyAudioSignature(ID_A, String(exp), sig, NOW)).toBe(false);
  });
});
