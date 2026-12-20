import { assertPublicHttpsUrl } from "./ssrf";
import { postSigned, signBody, type SignedPostResult } from "./notify";

/** The whole exchange with n8n, connection included. */
export const AI_TIMEOUT_MS = 20_000;
/** n8n's answer is a small JSON; anything bigger is refused. */
export const AI_MAX_RESPONSE_BYTES = 64 * 1024;
/** A single call never costs this much; a bigger figure is a broken or hostile report. */
export const AI_MAX_CALL_COST_USD = 5;
export const AI_DEFAULT_MAX_CHARS = 400;
export const AI_MAX_CHARS_LIMIT = 1000;
/** The implicit exit every AI block has: the person asks for the promised resource. */
export const PIDE_RECURSO = "pide_recurso";

const MAX_FIELDS = 20;
const MAX_FIELD_VALUE = 500;
const FIELD_KEY = /^[a-z][a-z0-9_]{0,39}$/i;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export type AiRequest = {
  runId: string;
  blockId: string;
  mode: "decide" | "write";
  instructions: string;
  branches: string[];
  campaign: { name: string; goal: string | null; postUrl: string | null; keyword: string | null };
  lead: { username: string | null; fields: Record<string, string> };
  conversation: { from: "lead" | "bot"; text: string; at: string }[];
};

export type AiDecision =
  /** Leave the block by `branch`; a valid `message` (write mode) goes out first. */
  | { kind: "branch"; branch: string; fields: Record<string, string>; message: string | null; costUsd: number }
  /** Write mode, no branch: send `message` and wait for the person's reply. */
  | { kind: "reply"; fields: Record<string, string>; message: string; costUsd: number }
  /** "pide_recurso": deliver the promised resource (after a valid `message`, if any) and keep waiting. */
  | { kind: "resourceRequest"; fields: Record<string, string>; message: string | null; costUsd: number }
  | { kind: "error"; reason: string; costUsd: number };

export type AiBlockRules = { mode: "decide" | "write"; branches: string[]; maxChars: number };

// ─── Message rules ──────────────────────────────────────────────────────────────

/** Top-level domains a bare "name.tld" is refused for. */
const TLDS =
  "com|es|net|org|io|me|co|app|dev|ly|gl|link|ai|eu|info|biz|xyz|online|site|shop|store|tv|cc|to|be|uk|us|fr|de|it|pt|mx|ar|cl|pe|ec|bo|uy|py|ve|cat|gal|eus|page|click|top|vip|club|live|fun|tech|cloud";
const BARE_DOMAIN = new RegExp(
  `(^|[^a-z0-9@._-])(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.)+(?:${TLDS})(?![a-z0-9-])`,
  "i"
);
const URL_LIKE = /(?:https?|ftp):\/\/|www\./i;
/** A currency sign next to a figure, on either side. */
const MONEY_SIGN = /\d\s*[€$£]|[€$£]\s*\d/;
/** Currency words, anywhere: "149 euros", "mil euros", "149eur", "99 USD", "300 dólares". */
const MONEY_WORD = /(?<![a-z])(?:euros?|eur|usd|dolares?|dollars?)(?![a-z])/i;

/** Folds look-alike characters and common obfuscations so the filters see what a person would read. */
function plainText(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[\u200b-\u200f\u2060\ufeff\u00ad]/g, "")
    .replace(/[\[(]\s*\.\s*[\])]/g, ".")
    .replace(/\s+/g, " ");
}

/** null when the text may be sent; otherwise the reason it may not. */
export function checkAiMessage(text: string, maxChars: number): string | null {
  const limit = Math.min(Math.max(Math.floor(maxChars) || AI_DEFAULT_MAX_CHARS, 1), AI_MAX_CHARS_LIMIT);
  if (text.length > limit) return "message_too_long";
  const plain = plainText(text);
  const folded = plain.normalize("NFD").replace(/[̀-ͯ]/g, "");
  if (URL_LIKE.test(plain) || BARE_DOMAIN.test(plain)) return "message_has_link";
  if (MONEY_SIGN.test(plain) || MONEY_WORD.test(folded)) return "message_has_amount";
  return null;
}

// ─── Untrusted pieces of the answer ─────────────────────────────────────────────

/** `fields` from n8n: plain strings under sane names, capped; everything else is dropped. */
export function sanitizeFields(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  let n = 0;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (n >= MAX_FIELDS) break;
    if (FORBIDDEN_KEYS.has(key) || !FIELD_KEY.test(key)) continue;
    if (typeof value !== "string") continue;
    const v = value.trim();
    if (!v || v.length > MAX_FIELD_VALUE) continue;
    out[key] = v;
    n++;
  }
  return out;
}

function sanitizeCost(raw: unknown): number {
  const v = (raw as { costUsd?: unknown } | null | undefined)?.costUsd;
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > AI_MAX_CALL_COST_USD) return 0;
  return Math.round(v * 1e6) / 1e6;
}

const err = (reason: string, costUsd = 0): AiDecision => ({ kind: "error", reason, costUsd });

/**
 * Turns n8n's JSON into what the engine may do. Pure. Anything that breaks a
 * rule is an `error`, and an `error` never carries a message or fields.
 */
export function checkAiResponse(json: unknown, block: AiBlockRules): AiDecision {
  if (!json || typeof json !== "object" || Array.isArray(json)) return err("invalid_response");
  const o = json as Record<string, unknown>;
  const costUsd = sanitizeCost(o.usage);
  const write = block.mode === "write";

  const rawBranch = o.branch;
  if (rawBranch !== undefined && rawBranch !== null && typeof rawBranch !== "string") {
    return err("invalid_branch", costUsd);
  }
  const branch = typeof rawBranch === "string" ? rawBranch : null;
  const known = branch !== null && (branch === PIDE_RECURSO || block.branches.includes(branch));
  if (branch !== null && !known) return err("unknown_branch", costUsd);

  // The message only exists in write mode; a bad one stops everything, whatever the branch.
  let message: string | null = null;
  if (write && o.message !== undefined && o.message !== null) {
    if (typeof o.message !== "string") return err("invalid_message", costUsd);
    const trimmed = o.message.trim();
    if (trimmed) {
      const reason = checkAiMessage(trimmed, block.maxChars);
      if (reason) return err(reason, costUsd);
      message = trimmed;
    }
  }

  const fields = sanitizeFields(o.fields);
  if (branch === PIDE_RECURSO) return { kind: "resourceRequest", fields, message, costUsd };
  if (branch !== null) return { kind: "branch", branch, fields, message, costUsd };
  if (write && message) return { kind: "reply", fields, message, costUsd };
  return err(write ? "no_branch_and_no_message" : "no_branch", costUsd);
}

// ─── The call ───────────────────────────────────────────────────────────────────

export type PostFn = (
  url: URL,
  body: string,
  signature: string,
  timestamp: string
) => Promise<SignedPostResult>;

/**
 * POSTs the request to the block's n8n webhook (signed like the notify webhook:
 * `X-OpenReply-Signature` = sha256 of "<timestamp>.<body>", timestamp in unix
 * seconds in `X-OpenReply-Timestamp`) and checks the answer. Never throws.
 */
export async function callN8n(
  webhookUrl: string,
  secret: string,
  req: AiRequest,
  opts: { maxChars?: number; post?: PostFn } = {}
): Promise<AiDecision> {
  const block: AiBlockRules = {
    mode: req.mode,
    branches: req.branches,
    maxChars: opts.maxChars ?? AI_DEFAULT_MAX_CHARS,
  };
  try {
    const url = await assertPublicHttpsUrl(webhookUrl);
    const body = JSON.stringify(req);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = signBody(secret, timestamp, body);
    const post: PostFn =
      opts.post ??
      ((u, b, sig, ts) => postSigned(u, b, sig, ts, { timeoutMs: AI_TIMEOUT_MS, maxBytes: AI_MAX_RESPONSE_BYTES }));
    const res = await post(url, body, signature, timestamp);
    if (res.status < 200 || res.status >= 300) {
      // Money may have been spent on an answer n8n then rejected: read its cost.
      let spent = 0;
      try {
        spent = sanitizeCost((JSON.parse(res.text) as { usage?: unknown } | null)?.usage);
      } catch {
        // no usable body
      }
      return err(`http_${res.status}`, spent);
    }
    let json: unknown;
    try {
      json = JSON.parse(res.text);
    } catch {
      return err("invalid_json");
    }
    return checkAiResponse(json, block);
  } catch (e) {
    return err(`call_failed: ${e instanceof Error ? e.message : String(e)}`.slice(0, 200));
  }
}
