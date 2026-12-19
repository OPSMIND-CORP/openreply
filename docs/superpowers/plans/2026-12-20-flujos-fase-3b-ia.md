# Flujos, fase 3b: bloque de IA con n8n y tope de gasto. Plan de implementación

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Un bloque «AI (n8n)» en el lienzo que llama a un flujo de n8n en modo decidir o redactar, con las reglas que hace cumplir OpenReply y un tope de gasto mensual.

**Architecture:** El bloque `ai` es un nodo más del motor de la fase 3a. Al llegar a él, el motor llama a `fx.callAi(...)`, que en el runtime hace un `POST` firmado con HMAC a la URL de n8n del bloque y valida la respuesta. En modo redactar, el bloque envía el mensaje validado y espera la respuesta de la persona; al llegar, vuelve a llamar a n8n con la conversación ampliada, hasta que n8n devuelva una rama de salida o se agoten los turnos. El gasto se suma en `AiUsage` por espacio de trabajo y mes; con el tope alcanzado no se llama a n8n.

**Tech Stack:** igual que 3a; n8n (en opsmind-big) con OpenAI.

**Spec:** `docs/superpowers/specs/2026-12-20-flujos-lienzo-design.md` (El bloque de IA, Espera tras redactar, Tope de gasto de IA, El recurso prometido).

## Global Constraints

- Petición y respuesta exactamente como en el diseño (`runId`, `blockId`, `mode`, `instructions`, `branches`, `campaign`, `lead`, `conversation` → `branch`, `fields`, `message`, `usage.costUsd`).
- Reglas que hace cumplir OpenReply: `branch` ∈ ramas del bloque o `"pide_recurso"`, si no → `error`; en `decide` el `message` se ignora; en `write` el `message` ≤ `maxChars` (por defecto 400), sin URLs (`/https?:\/\/|www\./i`) ni importes (`/\d[\d.,]*\s?(€|euros?|\$|usd|eur)\b|(€|\$)\s?\d/i`); si no pasa, no se envía y sale por `error`.
- Tiempo máximo 20 s; error de red, HTTP ≠ 2xx o JSON inválido → `error`.
- Firma: cabecera `X-OpenReply-Signature: sha256=<hex hmac(workspace.aiSecret, body)>`.
- Tope: por defecto 50 $/mes y 30.000 llamadas/mes por espacio de trabajo; aviso al 80 % y al alcanzarlo (una vez por mes cada uno) por el webhook de avisos de 3a. Con el tope alcanzado el bloque sale por `error` sin llamar.
- `"pide_recurso"` lo gestiona el motor como el evento `resourceRequest` de 3a y el bloque sigue esperando.
- Turnos: por defecto 4 por bloque; al agotarlos, `noReply`. Espera de respuesta por turno: `timeoutMinutes` del bloque (≤ 1380).
- Tests solo de lo crítico: reglas de salida, tope, firma.

## Review Focus

1. **n8n responde una rama que no existe** → `error`, sin enviar nada. Test en Task 2.
2. **Mensaje redactado con un precio o un enlace** → no se envía. Test en Task 2.
3. **Tope alcanzado a mitad de una conversación** → la siguiente llamada no se hace y sale por `error` (que en las plantillas lleva al recurso o a «Notify me»). Test en Task 3.
4. **n8n no informa `usage`** → cuenta la llamada (para el máximo de llamadas) con coste 0. Test en Task 3.
5. **La persona pide el recurso mientras la IA está conversando** → recibe el recurso y la conversación sigue. Test en Task 2.

---

### Task 1: Esquema y tipos

**Files:** `prisma/schema.prisma`, migración `20261222120000_ai_block`, `lib/flows/graph.ts`

- `Workspace`: `aiSecret String?`, `aiMonthlyCapUsd Decimal @default(50)`, `aiMonthlyMaxCalls Int @default(30000)`.
- `AiUsage`: `id`, `workspaceId`, `month String` (`"2026-12"`), `calls Int @default(0)`, `costUsd Decimal @default(0)`, `warned80 Boolean @default(false)`, `warnedCap Boolean @default(false)`; `@@unique([workspaceId, month])`.
- Nodo nuevo:
  ```ts
  | { type: "ai"; data: { webhookUrl: string; mode: "decide" | "write"; instructions: string; branches: string[]; maxChars?: number; maxTurns?: number; timeoutMinutes: number }; out: Record<string, NodeId> } // una salida por rama + "error" + "noReply"
  ```
- `validateForPublish` (3a) añade: `webhookUrl` https; `branches` 1–6, `[a-z_]+`, sin `error`/`noReply`/`pide_recurso`; todas las salidas conectadas.

- [ ] Esquema + migración (`prisma migrate diff`), tipos, reglas; `npx prisma validate && npx prisma generate`; `npm run typecheck`; `npx vitest run`. Commit `Flujos 3b: esquema del bloque de IA y del gasto`.

### Task 2: Cliente de n8n y reglas de salida

**Files:** `lib/flows/ai.ts`, `__tests__/flow-ai.test.ts`, `lib/flows/engine.ts`

**Interfaces:**
- `ai.ts`:
  ```ts
  export type AiRequest = { runId: string; blockId: string; mode: "decide" | "write"; instructions: string; branches: string[]; campaign: { name: string; goal: string | null; postUrl: string | null; keyword: string | null }; lead: { username: string | null; fields: Record<string, string> }; conversation: { from: "lead" | "bot"; text: string; at: string }[] };
  export type AiDecision = { kind: "branch"; branch: string; fields: Record<string, string>; message: string | null; costUsd: number } | { kind: "resourceRequest"; fields: Record<string, string>; costUsd: number } | { kind: "error"; reason: string; costUsd: number };
  export function checkAiResponse(json: unknown, block: { mode: "decide" | "write"; branches: string[]; maxChars: number }): AiDecision; // puro
  export async function callN8n(url: string, secret: string, req: AiRequest, fetchImpl?: typeof fetch): Promise<AiDecision>;
  export function signBody(secret: string, body: string): string;
  ```
- `engine.ts`: `EngineEffects.callAi(nodeId, req): Promise<AiDecision>`; comportamiento del bloque según Architecture y Global Constraints; en `write`, cada turno espera `reply` con temporizador; `fields` se pasan a `setLeadFields`; si la rama es `viable`/`no_viable` se fija también `result`.

- [ ] **Tests que fallan** (`flow-ai.test.ts` para `checkAiResponse` y `signBody`; `flow-engine.test.ts` para el bloque): rama inexistente → error; decide ignora `message`; write con URL → error; write con «149 €» → error; write demasiado largo → error; `pide_recurso` → resourceRequest y sigue esperando; write: envía, espera, segunda llamada con la respuesta en la conversación y sale por la rama; turnos agotados → noReply; firma HMAC conocida (vector fijo).
- [ ] FAIL → implementar → PASS. Commit `Flujos 3b: bloque de IA con reglas que no se pueden saltar`.

### Task 3: Tope de gasto

**Files:** `lib/flows/ai-usage.ts`, `lib/flows/runtime.ts`, `__tests__/flow-ai.test.ts`

- `ai-usage.ts`: `reserveAiCall(workspaceId): Promise<{ allowed: boolean; reason?: "cap" | "calls" }>` (lee el mes actual, compara con el tope; no reserva coste, solo comprueba); `recordAiCall(workspaceId, costUsd)` (upsert con incremento atómico; tras sumar, si pasa el 80 % o el tope y no se avisó, avisa una vez por el webhook de avisos y marca `warned80`/`warnedCap`).
- `runtime.ts`: `callAi` = `reserveAiCall` → si no se permite, `{ kind: "error", reason: "cap" }` sin llamar; si se permite, `callN8n` y `recordAiCall` con el coste devuelto (0 si no viene).
- [ ] **Tests que fallan:** con el tope alcanzado no se llama a `fetch`; sin `usage` cuenta la llamada con coste 0; el aviso del 80 % se manda una sola vez.
- [ ] FAIL → implementar → PASS. Commit `Flujos 3b: tope de gasto mensual de la IA`.

### Task 4: Lienzo, ajustes y plantilla de n8n

**Files:** `components/flow/panels/ai-panel.tsx`, paleta del lienzo, ajustes (tope, llamadas, secreto, gasto del mes), `docs/n8n/openreply-ai-template.json`, `docs/n8n/README.md`

- Panel del bloque: URL de n8n, modo (Decide / Write), instrucciones (textarea grande), ramas (lista editable), máximo de caracteres y de turnos (avanzado).
- Ajustes: «AI monthly cap (USD)», «AI max calls / month», «AI signing secret» (generar/rotar), gasto y llamadas del mes actual.
- Plantilla n8n importable: Webhook → comprobar firma (Code) → OpenAI Chat (`gpt-6-luna` si `mode = decide`, `gpt-6.1-terra` si `write`) con un prompt de sistema que incluye las `instructions` del bloque, las reglas fijas («no inventes datos, no prometas nada, no des precios ni enlaces; si no sabes algo, di que lo verá Manuel») y la salida en JSON con `branch`, `fields`, `message` → Code que calcula `costUsd` con la tabla de precios del flujo (luna 0,10/0,50 $; terra 1/5 $ por millón; cacheado luna 0,01, terra 0,05) → Respond to Webhook.
- Las plantillas de 3a ganan un bloque IA en el lugar de la cualificación abierta (con instrucciones de ejemplo en español, que Manuel edita).
- [ ] typecheck, lint, `npx vitest run`, `npm run build`. Commit `Flujos 3b: bloque de IA en el lienzo, ajustes y plantilla de n8n`.

### Task 5: Despliegue y prueba real

- [ ] Pedir permiso a Manuel; desplegar con migración; importar la plantilla en el n8n de opsmind-big (pedir a Manuel que ponga su credencial de OpenAI en el nodo; Claude no maneja la clave); prueba completa desde otra cuenta de Instagram; comprobar en ajustes el gasto registrado.
