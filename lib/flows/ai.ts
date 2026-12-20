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
  "com|es|net|org|io|me|co|app|dev|ly|gl|link|ai|eu|info|biz|xyz|online|site|shop|store|tv|cc|to|be|uk|us|fr|de|it|pt|mx|ar|cl|pe|ec|bo|uy|py|ve|cat|gal|eus|page|click|top|vip|club|live|fun|tech|cloud|" +
  "pro|name|mobi|ink|art|design|agency|digital|email|network|world|today|news|blog|studio|work|works|solutions|services|company|group|team|zone|space|website|win|icu|rest|ru|cn|jp|in|nl|ch|at|se|no|dk|fi|pl|ie|gr|ca|au|nz|br|ws|sh|gg|so|im|is|fm|am|ms|nu|tk|ml|ga|cf|gq|pw|vc|la|mn|id|ph|sg|hk|tw|kr|za|ng|ke|tr|ua|cz|sk|hu|ro|bg|lt|lv|ee|hr|rs|si|lu|li|mt|cy|mc|ad|gi|do|gt|hn|ni|pa|sv|cr|cu|pr|bz|tt|jm|ag|dm|gd|lc|vg|ky|bm|bs|bb";
const BARE_DOMAIN = new RegExp(
  `(?<![a-z0-9@._-])((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)\\.(${TLDS})(?![a-z0-9-])`,
  "gi"
);
/** "Vale.me parece bien": a missing space after a full stop, not an address. */
const SENTENCE_WORDS = new Set([
  "vale", "ok", "okay", "hola", "gracias", "perfecto", "claro", "genial", "bien", "bueno", "listo", "entendido",
  "entonces", "ahora", "luego", "pues", "tambien", "ya", "si", "no", "saludos", "vamos", "ademas", "asi", "hoy",
  "manana", "ayer", "cuando", "como", "porque", "aqui", "alli", "todo", "nada", "algo", "mas", "muy", "igual",
]);
const SENTENCE_TLDS = new Set(["es", "me", "to", "no", "it", "be", "us", "in", "at", "so", "is", "am", "ms", "do", "id", "la", "co"]);
const URL_LIKE = /(?:https?|ftp):\/\/|www\./i;
const EMAIL_LIKE = /[a-z0-9._%+-]+@[a-z0-9-]+|(?<![a-z])arroba(?![a-z])/i;
const IPV4_LIKE = /(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?![\d])/;
/** "opsmind punto es", "opsmind dot com" (also "punto" between pieces). */
const SPOKEN_DOMAIN = new RegExp(`(?<![a-z])(?:punto|dot)\\s+(?:${TLDS})(?![a-z])`, "i");

/** Spanish number words (not "un/una/uno", which are ordinary words). */
const NW =
  "(?:dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|trece|catorce|quince|dieci[a-z]+|veinte|veinti[a-z]+|treinta|cuarenta|cincuenta|sesenta|setenta|ochenta|noventa|cien|ciento|[a-z]*cientos|[a-z]*cientas|mil|millon|millones)";
const NUM = `(?:\\d|(?<![a-z])${NW}(?![a-z]))`;
const CUE =
  "(?:precios?|tarifas?|cuotas?|cuestan?|costar[a-z]*|costes?|costos?|importes?|honorarios|mensualidad(?:es)?|tasas?|pagar[a-z]*|pagas?|pagan|pagos?|abono)";
/** Currency signs, anywhere. */
const MONEY_SIGN = /[€$£¥₹₽]/;
/** Currency words and slang, anywhere, on text with the accents removed. */
const MONEY_WORD =
  /(?<![a-z])(?:euros?|eur|usd|gbp|mxn|dolares?|dollars?|bucks?|pavos?|pesos?|dls|dlls|pelas?|pounds?|libras?|leuros?|lereles?)(?![a-z])/;
/** "149,-" "149.–" */
const MONEY_DASH = /\d\s*[.,]\s*[-–—]/;
/** A figure straight before a period: "149 al mes", "149/mes", "99 mensuales". A noun in between ("20 presupuestos al mes") is not a price. */
const PER_PERIOD = new RegExp(
  `${NUM}\\s*(?:[/\\\\]\\s*(?:mes|ano|dia|semana|hora|trimestre|mensual|anual)(?![a-z])|\\s(?:(?:al|por|cada|x)\\s+(?:mes|ano|dia|semana|hora|trimestre|semestre)(?![a-z])|(?:mensuales|mensual|anuales|anual|semanales|trimestrales|mensualidad)(?![a-z])|de\\s+(?:cuota|mensualidad|precio)))`
);
/** A price word with a figure close by, before or after. */
const CUE_NEAR_NUMBER = new RegExp(
  `(?<![a-z])${CUE}(?![a-z])(?:\\W+[a-z]+){0,3}\\W+${NUM}|${NUM}(?:\\W+[a-z]+){0,2}\\W+${CUE}(?![a-z])`
);

/**
 * Charging words ("cobramos", "comisión") with a figure close by, unless the figure is a span of
 * time or a count ("¿Cobráis a 30 días?"). A percentage or an amount after them is a price.
 */
const COBRO_NUM = `(?:\\d[\\d.,]*(?![\\d.,])|(?<![a-z])${NW}(?![a-z]))(?!\\s*(?:dias?|horas?|semanas?|meses|mes|anos?|minutos?|veces|personas|obras|presupuestos|clientes))`;
const COBRO = "(?:cobr[a-z]*|comisi[a-z]*)";
const COBRO_NEAR_NUMBER = new RegExp(
  `(?<![a-z])${COBRO}(?![a-z])(?:\\W+[a-z]+){0,3}\\W+${COBRO_NUM}|${COBRO_NUM}(?:\\W+[a-z]+){0,2}\\W+${COBRO}(?![a-z])`
);

/** Folds look-alike characters and common obfuscations so the filters see what a person would read. */
function plainText(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[\u200b-\u200f\u2060\ufeff\u00ad]/g, "")
    .replace(/[\u3002\uff61\uff0e\u2024\u2027]/g, ".")
    .replace(/[\[(]\s*\.\s*[\])]/g, ".")
    .replace(/[\[(]\s*(punto|dot)\s*[\])]/gi, " $1 ")
    .replace(/\s+/g, " ");
}

function hasBareDomain(plain: string): boolean {
  for (const m of plain.matchAll(BARE_DOMAIN)) {
    const label = m[1].toLowerCase();
    const tld = m[2].toLowerCase();
    const afterTail = plain.slice((m.index ?? 0) + m[0].length);
    // Only a lone ordinary word before a short ending, with nothing path-like after it.
    const sentenceTypo =
      SENTENCE_WORDS.has(label.normalize("NFD").replace(/[̀-ͯ]/g, "")) &&
      SENTENCE_TLDS.has(tld) &&
      !/^[/:?#]/.test(afterTail);
    if (!sentenceTypo) return true;
  }
  return false;
}

/** A figure that reads as an amount: 4.500, 12,000, 4500. Years (1900-2099) are not. */
function hasBigNumber(folded: string): boolean {
  for (const m of folded.matchAll(/(?<![\d.,])(?:\d{1,3}(?:[.,]\d{3})+|\d{4,})(?![\d])/g)) {
    if (!/^(?:19|20)\d{2}$/.test(m[0])) return true;
  }
  return false;
}

export const AI_MAX_PARTS = 3;

/** An answer with blank lines goes out as up to three separate messages, the way people write in a DM. */
export function splitAiMessage(message: string): string[] {
  const parts = message
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length <= AI_MAX_PARTS) return parts;
  return [...parts.slice(0, AI_MAX_PARTS - 1), parts.slice(AI_MAX_PARTS - 1).join("\n")];
}

/** null when the text may be sent; otherwise the reason it may not. */
export function checkAiMessage(text: string, maxChars: number): string | null {
  const limit = Math.min(Math.max(Math.floor(maxChars) || AI_DEFAULT_MAX_CHARS, 1), AI_MAX_CHARS_LIMIT);
  if (text.length > limit) return "message_too_long";
  // One line: a price cut in two by a line break (or by two messages) is still a price.
  const plain = plainText(text).replace(/\s+/g, " ");
  const folded = plain
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase();
  if (
    URL_LIKE.test(plain) ||
    EMAIL_LIKE.test(plain) ||
    IPV4_LIKE.test(plain) ||
    SPOKEN_DOMAIN.test(folded) ||
    hasBareDomain(folded)
  ) {
    return "message_has_link";
  }
  if (
    MONEY_SIGN.test(plain) ||
    MONEY_WORD.test(folded) ||
    MONEY_DASH.test(folded) ||
    PER_PERIOD.test(folded) ||
    CUE_NEAR_NUMBER.test(folded) ||
    COBRO_NEAR_NUMBER.test(folded) ||
    hasBigNumber(folded)
  ) {
    return "message_has_amount";
  }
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
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return 0;
  // A huge figure is still real money: it counts as the most one call can cost, never as 0.
  return Math.round(Math.min(v, AI_MAX_CALL_COST_USD) * 1e6) / 1e6;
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
