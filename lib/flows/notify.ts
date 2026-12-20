import { createHmac } from "node:crypto";
import { request } from "node:https";
import { lookup as dnsLookup } from "node:dns";
import { prisma } from "@/lib/db/client";
import { decryptToken } from "@/lib/meta/oauth";
import { assertPublicHttpsUrl, isPrivateAddress, UnsafeUrlError } from "./ssrf";

export const NOTIFY_TIMEOUT_MS = 10_000;
/** Default cap on what a signed POST reads back (the notify webhook ignores the body). */
const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024;
export const SIGNATURE_HEADER = "X-OpenReply-Signature";
export const TIMESTAMP_HEADER = "X-OpenReply-Timestamp";

/**
 * `sha256=<hex hmac of "<timestamp>.<body>">`. The timestamp (unix seconds) travels in
 * X-OpenReply-Timestamp so the receiver can reject replays.
 */
export function signBody(secret: string, timestamp: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

export type NotifyPayload = {
  lead: {
    igUserId: string;
    username: string | null;
    fields: unknown;
    lastResult: string | null;
  } | null;
  run: { id: string; campaign: string; result: string | null; nodeId: string };
  note: string;
  conversation: { direction: string; kind: string; text: string; at: string }[];
};

export type SignedPostResult = { status: number; text: string };

/**
 * One POST over https. The address is validated again when the socket connects
 * (inside lookup), so a host that changes its DNS answer after the check can't
 * slip to an internal address. Redirects are not followed (a 3xx is just a
 * status). `timeoutMs` bounds the whole exchange, not only idle time, and the
 * response is cut off, as an error, once it passes `maxBytes`.
 */
export function postSigned(
  url: URL,
  body: string,
  signature: string,
  timestamp: string,
  opts: { timeoutMs?: number; maxBytes?: number; readBody?: boolean } = {}
): Promise<SignedPostResult> {
  const timeoutMs = opts.timeoutMs ?? NOTIFY_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const readBody = opts.readBody ?? true;
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      fn();
    };
    const req = request(
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          [SIGNATURE_HEADER]: signature,
          [TIMESTAMP_HEADER]: timestamp,
        },
        lookup: (hostname, options, callback) => {
          dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
            if (err) return callback(err, "", 4);
            const list = addresses as { address: string; family: number }[];
            if (list.length === 0 || list.some((a) => isPrivateAddress(a.address))) {
              return callback(new UnsafeUrlError("Private address"), "", 4);
            }
            if (options.all) {
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              return (callback as any)(null, list);
            }
            return callback(null, list[0].address, list[0].family);
          });
        },
      },
      (res) => {
        if (!readBody) {
          // The status is all that matters: any 2xx is success, the body is not read or buffered.
          res.resume();
          done(() => resolve({ status: res.statusCode ?? 0, text: "" }));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > maxBytes) {
            const err = new Error(`The response is larger than ${maxBytes} bytes`);
            done(() => reject(err));
            req.destroy();
            return;
          }
          chunks.push(c);
        });
        res.on("end", () =>
          done(() => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }))
        );
        res.on("error", (e) => done(() => reject(e)));
      }
    );
    // With the body read this bounds the whole exchange; without it, the wait for the status.
    const deadline = setTimeout(() => {
      const err = new Error(`Timed out after ${Math.round(timeoutMs / 1000)} s`);
      done(() => reject(err));
      req.destroy();
    }, timeoutMs);
    req.on("error", (e) => done(() => reject(e)));
    req.end(body);
  });
}

async function postJson(url: URL, body: string, signature: string, timestamp: string): Promise<number> {
  return (await postSigned(url, body, signature, timestamp, { timeoutMs: NOTIFY_TIMEOUT_MS, readBody: false })).status;
}

/**
 * Tells the workspace's webhook that a conversation needs Manuel. Never throws:
 * a failure is logged as an OperationalEvent and the flow carries on.
 */
export async function sendNotification(
  workspaceId: string,
  payload: NotifyPayload,
  deps: { post?: typeof postJson } = {}
): Promise<void> {
  await deliver(workspaceId, payload, { runId: payload.run.id }, deps);
}

export type SpendNotice = {
  kind: "warn80" | "cap";
  month: string;
  costUsd: number;
  capUsd: number;
  calls: number;
  maxCalls: number;
};

/**
 * Tells the workspace's webhook about the AI spend (true when delivered or when there is no webhook, false when delivery failed) (80 % of the limit, or the
 * limit reached). Same signed delivery as the lead notices; there is no lead or
 * run, so those fields are null and `type` says what it is.
 */
export async function sendSpendNotice(
  workspaceId: string,
  notice: SpendNotice,
  deps: { post?: typeof postJson } = {}
): Promise<boolean> {
  const note =
    notice.kind === "cap"
      ? `AI spending limit reached for ${notice.month}: the AI blocks now take their error exit until next month.`
      : `AI spending is at 80 % of the limit for ${notice.month}.`;
  return deliver(
    workspaceId,
    { type: "ai_spend", lead: null, run: null, note, conversation: [], spend: notice },
    { month: notice.month },
    deps
  );
}

async function deliver(
  workspaceId: string,
  payload: object,
  logPayload: Record<string, string>,
  deps: { post?: typeof postJson }
): Promise<boolean> {
  try {
    const ws = await prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { notifyWebhookUrl: true, notifySecret: true },
    });
    if (!ws?.notifyWebhookUrl || !ws.notifySecret) return true; // nothing to deliver to: not a failure
    try {
      const url = await assertPublicHttpsUrl(ws.notifyWebhookUrl);
      const body = JSON.stringify(payload);
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = signBody(decryptToken(ws.notifySecret), timestamp, body);
      const status = await (deps.post ?? postJson)(url, body, signature, timestamp);
      if (status < 200 || status >= 300) throw new Error(`The webhook answered ${status}`);
      return true;
    } catch (err) {
      await prisma.operationalEvent.create({
        data: {
          workspaceId,
          source: "SYSTEM",
          level: "WARNING",
          message: `Notify webhook failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 500),
          payload: logPayload,
        },
      });
      return false;
    }
  } catch (err) {
    console.error("[Flow] Could not deliver the notification", err);
    return false;
  }
}
