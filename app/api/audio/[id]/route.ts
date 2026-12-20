import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db/client";
import { isAudioId, verifyAudioSignature } from "@/lib/audio/sign";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ id: string }> };

const notFound = () => new NextResponse(null, { status: 404 });

/** `bytes=a-b`, `bytes=a-` or `bytes=-n` against a file of `size` bytes; null if unusable. */
function parseRange(header: string, size: number): { start: number; end: number } | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === "" && m[2] === "")) return null;
  let start: number;
  let end: number;
  if (m[1] === "") {
    const n = Number(m[2]);
    if (n === 0) return null;
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  return start <= end && start < size ? { start, end } : null;
}

/**
 * Public, signed download for Meta's fetcher. Anything wrong (bad id, expired,
 * signature of another audio, missing audio) is the same empty 404.
 */
async function serve(request: NextRequest, { params }: Props, head: boolean) {
  const raw = (await params).id;
  const id = raw.endsWith(".m4a") ? raw.slice(0, -4) : raw;
  const q = request.nextUrl.searchParams;
  if (!isAudioId(id) || !verifyAudioSignature(id, q.get("exp"), q.get("sig"))) return notFound();

  const audio = await prisma.audioAsset.findUnique({
    where: { id },
    select: { data: true, mime: true, size: true },
  });
  if (!audio) return notFound();

  const body = Buffer.from(audio.data);
  const headers: Record<string, string> = {
    "Content-Type": audio.mime,
    "X-Content-Type-Options": "nosniff",
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, max-age=300",
    "Content-Disposition": 'inline; filename="audio.m4a"',
  };

  const rangeHeader = request.headers.get("range");
  if (rangeHeader) {
    const range = parseRange(rangeHeader, body.length);
    if (!range) {
      return new NextResponse(null, {
        status: 416,
        headers: { ...headers, "Content-Range": `bytes */${body.length}` },
      });
    }
    const slice = body.subarray(range.start, range.end + 1);
    return new NextResponse(head ? null : new Uint8Array(slice), {
      status: 206,
      headers: {
        ...headers,
        "Content-Length": String(slice.length),
        "Content-Range": `bytes ${range.start}-${range.end}/${body.length}`,
      },
    });
  }

  return new NextResponse(head ? null : new Uint8Array(body), {
    status: 200,
    headers: { ...headers, "Content-Length": String(body.length) },
  });
}

export function GET(request: NextRequest, props: Props) {
  return serve(request, props, false);
}

export function HEAD(request: NextRequest, props: Props) {
  return serve(request, props, true);
}
