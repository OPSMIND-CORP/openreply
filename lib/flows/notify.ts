import { createHmac } from "node:crypto";
import { request } from "node:https";
import { lookup as dnsLookup } from "node:dns";
import { prisma } from "@/lib/db/client";
import { decryptToken } from "@/lib/meta/oauth";
import { assertPublicHttpsUrl, isPrivateAddress, UnsafeUrlError } from "./ssrf";

export const NOTIFY_TIMEOUT_MS = 10_000;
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

/**
 * One POST over https. The address is validated again when the socket connects
 * (inside lookup), so a host that changes its DNS answer after the check can't
 * slip to an internal address. Redirects are not followed.
 */
function postJson(url: URL, body: string, signature: string, timestamp: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: "POST",
        timeout: NOTIFY_TIMEOUT_MS,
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
        res.resume();
        resolve(res.statusCode ?? 0);
      }
    );
    req.on("timeout", () => req.destroy(new Error("Timed out after 10 s")));
    req.on("error", reject);
    req.end(body);
  });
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
  try {
    const ws = await prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { notifyWebhookUrl: true, notifySecret: true },
    });
    if (!ws?.notifyWebhookUrl || !ws.notifySecret) return;
    try {
      const url = await assertPublicHttpsUrl(ws.notifyWebhookUrl);
      const body = JSON.stringify(payload);
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = signBody(decryptToken(ws.notifySecret), timestamp, body);
      const status = await (deps.post ?? postJson)(url, body, signature, timestamp);
      if (status < 200 || status >= 300) throw new Error(`The webhook answered ${status}`);
    } catch (err) {
      await prisma.operationalEvent.create({
        data: {
          workspaceId,
          source: "SYSTEM",
          level: "WARNING",
          message: `Notify webhook failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 500),
          payload: { runId: payload.run.id },
        },
      });
    }
  } catch (err) {
    console.error("[Flow] Could not deliver the notification", err);
  }
}
