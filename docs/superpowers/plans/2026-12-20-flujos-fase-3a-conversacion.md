# Flujos, fase 3a: conversación, bloques nuevos y fichas de lead. Plan de implementación

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Que un flujo pueda conversar: preguntar y esperar respuesta, separar por condiciones, mandar recurso y reserva, avisar a Manuel, guardar la ficha del lead, callarse si Manuel escribe a mano y garantizar el recurso prometido. El bloque de IA (n8n) es la fase 3b y el audio la 3c.

**Architecture:** El grafo pasa a ser la fuente de verdad de las campañas que lo usen: `Automation.activeFlowVersionId` apunta a una `FlowVersion` guardada desde el lienzo; si es `null`, todo sigue como en la fase 1 (conversión perezosa desde las columnas). Un motor nuevo (`lib/flows/engine.ts`) avanza una `FlowRun` bloque a bloque hasta que un bloque espera (respuesta, toque, temporizador) o termina; cada avance es un trabajo BullMQ `flow-step` con id determinista. El primer mensaje (la respuesta privada al comentario) sigue saliendo por el armazón actual de `processComment` (ritmo, pausas, límites, respuesta pública); a partir de ahí, los DMs los envía el motor. Todo lo enviado y recibido queda en `FlowMessage`, que es la conversación de la ficha y lo que en 3b recibirá n8n.

**Tech Stack:** Next.js 16, Prisma 7, BullMQ, Vitest, `@xyflow/react`.

**Spec:** `docs/superpowers/specs/2026-12-20-flujos-lienzo-design.md` (Bloques, Motor, El recurso prometido, Cuando entra Manuel, Fichas de lead, Avisos).

## Global Constraints

- Las campañas sin `activeFlowVersionId` (todas las actuales) se comportan exactamente como en la fase 1: la suite de `__tests__/dm-worker.test.ts` sigue pasando sin cambiar aserciones.
- Nunca se envía un DM fuera de la ventana de 24 h: antes de cada envío directo del motor, `now - run.lastInboundAt <= 24 h`; si no, el bloque sale por `windowClosed` (o termina la ejecución si no hay esa salida).
- Una ejecución `PAUSED` no envía nada, tampoco el recurso de rescate.
- El recurso prometido se envía como mucho una vez por ejecución (`FlowRun.resourceSentAt`).
- Un paso reintentado no envía dos veces: cada envío del motor comprueba y marca `FlowMessage` con clave única `(runId, nodeId, attempt)` antes de llamar a Meta.
- Payloads nuevos de botón: `flow:<runId>:<nodeId>:<choiceIndex>`. Los de fase 1 (`reveal:`, `followcheck:`) siguen funcionando para campañas sin grafo propio.
- Límite de Meta: respuestas rápidas (`quick_replies`) hasta 13, título hasta 20 caracteres; plantilla de botones hasta 3 botones, texto hasta 640 caracteres.
- Tests solo de lo crítico (lista abajo). La interfaz se comprueba con typecheck, lint, build y en el navegador.

## Review Focus

1. **Persona con una ejecución esperando que escribe la palabra clave de otra campaña:** su mensaje va a la ejecución en espera, no dispara la otra (diseño: «Respuestas de la persona»). Test en Task 4.
2. **Respuesta que llega dos veces** (Meta reintenta el webhook): el mismo `mid` no avanza la ejecución dos veces. Test en Task 4.
3. **Manuel escribe a mano mientras el motor tiene un paso encolado:** el paso encolado no envía. Test en Task 6.
4. **Pregunta sin respuesta:** a su tiempo máximo sale por `noReply`; si cae fuera de la ventana, no envía nada y ejecuta el rescate del recurso. Test en Task 5.
5. **Comentario repetido mientras la ejecución está activa:** no reinicia la ejecución ni reenvía la respuesta privada (diseño: «Repetir comentario»). Test en Task 4.

---

## Estructura de archivos

- Modify `lib/flows/graph.ts`: tipos de bloque nuevos, posición de cada nodo, `promisedResourceNodeId`.
- Create `lib/flows/validate.ts`: reglas de publicación de un flujo.
- Create `lib/flows/engine.ts`: avance de una ejecución (puro sobre un contexto inyectado).
- Create `lib/flows/runtime.ts`: el contexto real del motor (Prisma, Meta, cola) y los manejadores de trabajos `flow-step`.
- Create `lib/flows/leads.ts`: ficha del lead.
- Modify `lib/meta/client.ts`: `sendDirectMessageWithQuickReplies`.
- Modify `lib/meta/webhook.ts`: respuestas rápidas, ecos con `mid`.
- Modify `app/api/webhook/route.ts`: encola ecos.
- Modify `lib/queue/client.ts`, `lib/queue/dm-worker.ts`: enrutado a ejecuciones en espera, entrada de campañas con grafo propio.
- Modify `prisma/schema.prisma` + migración `20261221120000_flow_conversation`.
- Create `app/api/automations/flow/route.ts`: guardar y publicar un flujo.
- Create `app/api/leads/route.ts`, `app/(dashboard)/leads/page.tsx`, enlace en `components/sidebar.tsx`.
- Modify `components/flow/*`, `lib/flows/canvas.ts`, `components/campaign-builder.tsx`: lienzo libre con paleta de bloques.
- Modify `app/(dashboard)/settings/page.tsx` + su API: URL de avisos.
- Tests: `__tests__/flow-engine.test.ts`, `__tests__/flow-routing.test.ts`, `__tests__/flow-validate.test.ts`.

### Task 1: Esquema y tipos

**Files:** `prisma/schema.prisma`, `prisma/migrations/20261221120000_flow_conversation/migration.sql`, `lib/flows/graph.ts`

**Interfaces:**
- Esquema (aditivo):
  - `Automation.activeFlowVersionId String?` (FK a `FlowVersion`, `onDelete: SetNull`).
  - `FlowVersion.sourceUpdatedAt` pasa a opcional (las versiones del lienzo no tienen columnas de origen); la única `(automationId, sourceUpdatedAt)` se mantiene (Postgres admite varios `NULL`).
  - `FlowRunStatus` añade `PAUSED` y `ABANDONED`. `FlowRun` añade `waitingFor String?` (`"reply" | "tap" | "timer" | null`), `waitingNodeId String?`, `waitUntil DateTime?`, `resourceSentAt DateTime?`, `pausedReason String?`, `stepCount Int @default(0)`, `vars Json @default("{}")` (respuestas de esta ejecución), `result String?` (`"viable" | "no_viable" | null`).
  - `FlowMessage`: `id`, `runId` (FK cascade), `direction` (`IN`/`OUT`), `nodeId String?`, `attempt Int @default(0)`, `kind String` (`text|buttons|quick|link|reply|tap`), `text String`, `mid String?`, `createdAt`. `@@unique([runId, nodeId, attempt, direction])`, `@@index([mid])`.
  - `Lead`: `id`, `workspaceId`, `instagramAccountId` (fila), `igUserId`, `username String?`, `fields Json @default("{}")`, `lastResult String?`, `needsManuel Boolean @default(false)`, `lastRunId String?`, `createdAt`, `updatedAt`. `@@unique([instagramAccountId, igUserId])`.
  - `Workspace.notifyWebhookUrl String?`, `Workspace.notifySecret String?`.
- Tipos de bloque nuevos en `FlowNode` (además de los de la fase 1), todos con `position: { x: number; y: number }` opcional en el nodo:
  ```ts
  | { type: "message"; data: { text: string; links: { label: string; url: string; trackedLinkId?: string }[]; choices: { label: string }[] }; out: Record<"next" | `choice${number}`, NodeId> }
  | { type: "question"; data: { text: string; field: string; choices: { label: string }[]; timeoutMinutes: number }; out: Record<"answer" | "other" | "noReply" | `choice${number}`, NodeId> }
  | { type: "condition"; data: { rules: { field: string; op: "equals" | "contains" | "isSet" | "follows"; value?: string }[] }; out: Record<`rule${number}` | "else", NodeId> }
  | { type: "resource"; data: { text: string; label: string; url: string; trackedLinkId?: string }; out: { next: NodeId } }
  | { type: "booking"; data: { text: string; label: string; url: string; trackedLinkId?: string; setResult?: "viable" }; out: { next: NodeId } }
  | { type: "notify"; data: { note: string }; out: Record<string, never> }
  | { type: "setResult"; data: { result: "viable" | "no_viable" }; out: { next: NodeId } }
  ```
  `FlowGraph` añade `promisedResourceNodeId?: NodeId`. `wait` añade la salida opcional `windowClosed`. `parseFlowGraph` sigue validando que cada salida apunta a un nodo existente.

- [ ] **Step 1:** Esquema + migración generada con `prisma migrate diff` (como en la fase 1); `npx prisma validate && npx prisma generate`.
- [ ] **Step 2:** Tipos y zod en `graph.ts`; los grafos de la fase 1 siguen validando (`npx vitest run __tests__/flow-convert.test.ts` pasa).
- [ ] **Step 3:** `npm run typecheck` → OK. Commit `Flujos 3a: esquema de conversación, leads y bloques nuevos`.

### Task 2: Validación al publicar

**Files:** `lib/flows/validate.ts`, `__tests__/flow-validate.test.ts`

**Interfaces:**
- Produces: `export function validateForPublish(g: FlowGraph): { ok: true } | { ok: false; errors: { nodeId?: string; message: string }[] }`.
- Reglas (mensajes en inglés, como el panel): el primer bloque tras el disparador es `message`, `opening` o `followGate` (Meta solo admite texto/plantilla en la respuesta privada) y, si es `message`, tiene al menos un `choice` o un enlace (para abrir la ventana hace falta un toque o una respuesta: si solo tiene enlaces, avisar «The conversation can't continue after this block until the person replies»); toda salida obligatoria conectada (`next`, `answer`, cada `choice`, cada `rule`, `else`, `noReply`); `question.timeoutMinutes` entre 1 y 1380 (23 h); `field` de pregunta no vacío y con `[a-z_]+`; `choices` ≤ 13 y títulos ≤ 20 caracteres; `message.links` ≤ 3 (con `choices` y enlaces juntos, máximo 3 en total, porque van en la misma plantilla); textos ≤ 640; `promisedResourceNodeId`, si existe, apunta a un `resource`; no hay ciclos sin un bloque que espere (pregunta, mensaje con opciones, espera).

- [ ] **Step 1: Tests que fallan:** uno por regla con un grafo mínimo que la incumple, y uno con la plantilla «Cualificar y luego llamada o recurso» (Task 8) que pasa.
- [ ] **Step 2:** `npx vitest run __tests__/flow-validate.test.ts` → FAIL. **Step 3:** implementar. **Step 4:** → PASS.
- [ ] **Step 5:** Commit `Flujos 3a: reglas para publicar un flujo`.

### Task 3: Motor

**Files:** `lib/flows/engine.ts`, `__tests__/flow-engine.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type RunState = { id: string; nodeId: string; status: "ACTIVE" | "WAITING" | "PAUSED" | "DONE" | "FAILED" | "ABANDONED"; waitingFor: "reply" | "tap" | "timer" | null; lastInboundAt: Date | null; resourceSentAt: Date | null; vars: Record<string, string>; stepCount: number; result: "viable" | "no_viable" | null };
  export type EngineEvent =
    | { kind: "start" }                                   // tras la respuesta privada, desde el nodo siguiente al primer mensaje
    | { kind: "reply"; text: string; quickReplyIndex?: number; at: Date }
    | { kind: "tap"; choiceIndex: number; at: Date }
    | { kind: "timer"; nodeId: string }
    | { kind: "resourceRequest"; at: Date };
  export type EngineEffects = {
    send(msg: OutboundMessage, nodeId: string): Promise<"sent" | "windowClosed" | "failed">;
    schedule(event: EngineEvent, delayMs: number): Promise<void>;
    setLeadFields(fields: Record<string, string>): Promise<void>;
    notifyManuel(note: string): Promise<void>;
    followsAccount(): Promise<boolean | null>;
    now(): Date;
  };
  export type OutboundMessage =
    | { kind: "text"; text: string }
    | { kind: "buttons"; text: string; links: { label: string; url: string }[]; choices: { label: string; payload: string }[] }
    | { kind: "quick"; text: string; choices: { label: string; payload: string }[] };
  export async function advance(g: FlowGraph, run: RunState, ev: EngineEvent, fx: EngineEffects): Promise<RunState>;
  export const MAX_STEPS_PER_ADVANCE = 25;
  ```
- Comportamiento por bloque: `message` envía y, si tiene `choices`, espera `tap` (las respuestas de texto libre salen por `choice` cuyo título coincide sin mayúsculas/acentos, si no se quedan esperando); `question` envía (con `quick` si tiene opciones) y espera `reply` con temporizador `timeoutMinutes` → `noReply`; al responder guarda `vars[field]` y `setLeadFields({[field]: texto})` y sale por `choiceN`, `answer` u `other` (texto libre en pregunta con opciones); `condition` evalúa reglas en orden (`follows` usa `followsAccount()`, `null` cuenta como sí, como el toque de botón de hoy); `resource` envía y marca `resourceSentAt` (si ya estaba marcado, no reenvía y sigue); `booking` envía y, si `setResult`, fija `result`; `setResult` fija `result`; `notify` llama a `notifyManuel` y deja la ejecución `PAUSED` con `pausedReason: "notify"`; `wait` programa `timer`; `end` → `DONE`. Los bloques de la fase 1 (`links`, `text`, `followGate`, `opening`) se ejecutan como `resource`/`message` equivalentes para grafos mixtos.
- `resourceRequest`: si hay recurso prometido y `resourceSentAt` es `null`, lo envía y la ejecución sigue donde estaba (mismo `nodeId`, misma espera).
- Si `send` devuelve `windowClosed`: sale por `windowClosed` si el bloque la tiene; si no, `ABANDONED`.
- `PAUSED`, `DONE`, `FAILED`, `ABANDONED` ignoran cualquier evento.

- [ ] **Step 1: Tests que fallan** (con `fx` falsos que registran llamadas):
  - «pregunta → respuesta con opción → sale por esa opción y guarda el campo»
  - «pregunta sin respuesta → noReply»
  - «el recurso prometido no se envía dos veces» (resource ya enviado + `resourceRequest`)
  - «pedir el recurso a mitad lo envía y sigue esperando la misma pregunta»
  - «una ejecución en pausa no envía nada»
  - «avisar a Manuel pausa la ejecución»
  - «un ciclo sin espera se corta a MAX_STEPS_PER_ADVANCE y marca FAILED»
  - «fuera de la ventana no envía y sale por windowClosed o queda ABANDONED»
  - «viable en la plantilla de llamada: recibe la reserva y después el recurso»
- [ ] **Step 2:** → FAIL. **Step 3:** implementar. **Step 4:** → PASS. **Step 5:** Commit `Flujos 3a: motor de conversación`.

### Task 4: Entrada y enrutado en el worker

**Files:** `lib/flows/runtime.ts`, `lib/queue/client.ts`, `lib/queue/dm-worker.ts`, `lib/meta/client.ts`, `lib/meta/webhook.ts`, `lib/flows/store.ts`, `__tests__/flow-routing.test.ts`

**Interfaces:**
- Consumes: `advance` (Task 3); `loadActiveFlow` (fase 1).
- Produces:
  - `loadActiveFlow` devuelve la versión `activeFlowVersionId` si existe (sin conversión).
  - `lib/queue/client.ts`: `FLOW_STEP_JOB_NAME = "flow-step"`, `interface FlowStepJob { runId: string; event: EngineEvent (fechas como ISO) }`; job id `flowstep_<runId>_<stepCount>_<kind>` (y `_<mid>` en respuestas).
  - `lib/meta/client.ts`: `sendDirectMessageWithQuickReplies(accessToken, igAccountId, userId, text, choices: { title: string; payload: string }[])`.
  - `lib/meta/webhook.ts`: `WebhookMessageEvent` añade `quickReplyPayload?: string`; nuevo `parseEchoEvents(payload): { instagramAccountId; recipientId; mid; text?: string }[]` (mensajes `is_echo`).
  - `runtime.ts`: `startRunFromComment(...)` crea la `FlowRun` (`ACTIVE`) y devuelve el `SendPlan` del primer bloque con payloads `flow:<runId>:<nodeId>:<i>`; `handleFlowStep(job)` carga run + grafo + token, construye `EngineEffects` reales (envíos con comprobación de ventana y registro previo en `FlowMessage`, `schedule` con la cola, ficha de lead, aviso) y guarda el estado devuelto; `routeInboundToRun(event)`: busca una ejecución `WAITING` (`waitingFor` `reply`/`tap`) de esa persona en esa cuenta (la más reciente); si existe, registra el `FlowMessage` IN (único por `mid`), actualiza `lastInboundAt` y encola `flow-step`; si el texto contiene la palabra clave de la campaña, el evento es `resourceRequest` además de la respuesta; devuelve `true` si lo enrutó.
- Cambios en `dm-worker.ts` (sin tocar el camino de las campañas sin grafo propio):
  - `processMessage` y `processPostback` llaman primero a `routeInboundToRun`; si devuelve `true`, terminan. Payloads `flow:` van directos a `flow-step` con `tap`.
  - Toda entrada actualiza `lastInboundAt` de las ejecuciones abiertas de esa persona en esa cuenta (aunque no estén esperando).
  - `processComment`: si la campaña tiene `activeFlowVersionId`, antes del armazón de envío comprueba si la persona tiene una ejecución abierta de esa campaña; si la tiene, solo hace la respuesta pública y termina. Si no, `startRunFromComment` y envía el primer bloque por el armazón actual; tras `SENT`, encola `flow-step` con `start`… salvo que el primer bloque espere un toque (lo normal), en cuyo caso la ejecución queda `WAITING`/`tap`.
  - Un comentario nuevo de otra campaña con grafo propio cierra la ejecución anterior de esa persona como `DONE` («sustituida»), según el diseño.

- [ ] **Step 1: Tests que fallan** (mocks como en `dm-worker.test.ts`):
  - «un DM de alguien con una ejecución esperando va a la ejecución y no dispara palabras clave»
  - «el mismo mid no avanza dos veces»
  - «un comentario repetido con la ejecución activa solo publica la respuesta pública»
  - «las campañas sin grafo propio no cambian» (un caso de humo por camino; la suite existente cubre el resto)
- [ ] **Step 2:** → FAIL. **Step 3:** implementar. **Step 4:** `npx vitest run` todo → PASS sin cambiar aserciones existentes.
- [ ] **Step 5:** Commit `Flujos 3a: las respuestas llegan a su conversación`.

### Task 5: Temporizadores y recurso de rescate

**Files:** `lib/flows/runtime.ts`, `__tests__/flow-engine.test.ts`

**Interfaces:**
- Cada entrada (`lastInboundAt` nuevo) reprograma un trabajo `flowrescue_<runId>` a `lastInboundAt + 23 h` (BullMQ: borrar el anterior por id y añadir). El manejador: si la ejecución no está `PAUSED`/`DONE`/`FAILED`/`ABANDONED`, hay recurso prometido y `resourceSentAt` es `null`, lo envía y marca `ABANDONED`.
- Los `noReply` de pregunta se programan con `timeoutMinutes` y, si al dispararse la ventana está cerrada, no envían y se ejecuta el rescate (si no se ejecutó ya).

- [ ] **Step 1: Tests que fallan:** «a las 23 h sin respuesta envía el recurso prometido y abandona»; «si ya lo tenía, no lo reenvía»; «en pausa no hay rescate».
- [ ] **Step 2–4:** FAIL → implementar → PASS. **Step 5:** Commit `Flujos 3a: el recurso prometido siempre llega`.

### Task 6: Cuando escribe Manuel

**Files:** `app/api/webhook/route.ts`, `lib/flows/runtime.ts`, `lib/queue/dm-worker.ts`, `__tests__/flow-routing.test.ts`

**Interfaces:**
- El webhook encola un trabajo `flow-echo` por cada eco. Para reconocer los mensajes propios, todo envío del motor guarda el `message_id` que devuelve Meta en `FlowMessage.mid`, y el armazón de `processComment` también lo guarda (`FlowMessage` OUT con el `nodeId` del primer bloque) cuando la campaña tiene grafo propio. El manejador: si el `mid` está en `FlowMessage`, no hace nada; si no, pausa (`PAUSED`, `pausedReason: "manual"`) las ejecuciones abiertas de ese destinatario en esa cuenta **cuya campaña tiene `activeFlowVersionId`** (las de la fase 1 no se tocan: sus ecos son las respuestas automáticas de siempre) y marca `Lead.needsManuel = false` (ya lo está atendiendo). Los DMs que Manuel envía desde la bandeja de OpenReply cuentan como escritos a mano.
- `handleFlowStep` vuelve a leer el estado al empezar y no envía si la ejecución está `PAUSED`.
- `POST /api/leads/resume { runId }` (miembro del espacio) pone la ejecución en `WAITING` donde estaba.

- [ ] **Step 1: Tests que fallan:** «un eco que no salió del motor pausa la ejecución»; «un eco de un mensaje del motor no pausa»; «un paso encolado de una ejecución pausada no envía».
- [ ] **Step 2–4:** FAIL → implementar → PASS. **Step 5:** Commit `Flujos 3a: si escribe Manuel, el bot se calla`.

### Task 7: Fichas de lead, avisos y página Leads

**Files:** `lib/flows/leads.ts`, `app/api/leads/route.ts`, `app/(dashboard)/leads/page.tsx`, `components/sidebar.tsx`, `app/(dashboard)/settings/page.tsx` y la ruta de ajustes que usa

**Interfaces:**
- `leads.ts`: `upsertLead({ workspaceId, instagramAccountId, igUserId, username?, fields?, result?, needsManuel?, runId })` fusiona `fields` (lo nuevo pisa).
- Aviso: `POST notifyWebhookUrl` con `{ lead, run: { id, campaign, result, nodeId }, note, conversation: FlowMessage[] }`, cabecera `X-OpenReply-Signature: sha256=<hmac(notifySecret, body)>`, tiempo máximo 5 s, sin reintentos (registrar fallo en `OperationalEvent`).
- `GET /api/leads?campaign=&result=&needsManuel=` (miembros del espacio: misma comprobación de acceso que `app/api/logs/route.ts`); CSV con `lib/utils/csv.ts` en `?format=csv`.
- Página Leads: tabla (usuario, campaña, campos, resultado, «needs you», última actividad), filtros, detalle con la conversación y botón «Resume bot» si está en pausa.
- Ajustes: campo «Notify webhook URL» y secreto generado.

- [ ] **Step 1:** Implementar. **Step 2:** typecheck, lint, `npx vitest run`. **Step 3:** Commit `Flujos 3a: fichas de lead, avisos y página Leads`.

### Task 8: Lienzo libre y publicar

**Files:** `lib/flows/canvas.ts`, `components/flow/*`, `components/campaign-builder.tsx`, `app/api/automations/flow/route.ts`, `lib/flows/templates.ts`

**Interfaces:**
- `PUT /api/automations/flow?id=<automationId>` con `{ graph, trigger: {...los campos del disparador del payload actual} }`: valida con `validateForPublish`; crea/actualiza `TrackedLink` por cada enlace de `message`/`resource`/`booking` (guarda `trackedLinkId` en el nodo; `label` = etiqueta del botón); crea `FlowVersion` (`version = max + 1`, `sourceUpdatedAt = null`); pone `activeFlowVersionId`; sincroniza las columnas del disparador y `dmMessage` (texto del primer bloque) para la oficina y los informes. Misma comprobación de acceso que el `PATCH` actual.
- Lienzo: nodos arrastrables con `position` guardada; conectar salidas arrastrando; paleta lateral con los bloques; panel por bloque nuevo (Message, Question, Condition, Resource, Booking, Set result, Notify me, Wait, End); marcar un Resource como «promised»; errores de `validateForPublish` señalados en sus nodos.
- Paso de una campaña de la fase 1 al lienzo libre: botón «Unlock all blocks» que publica `automationToGraph(estado)` como primera versión propia (desde ahí el formulario deja de estar disponible para esa campaña).
- `lib/flows/templates.ts`: «Resource, then qualify» y «Qualify, then call or resource» (diseño: «El recurso prometido»), en inglés en la interfaz y con textos de ejemplo editables.

- [ ] **Step 1:** Implementar. **Step 2:** typecheck, lint, `npx vitest run`, `npm run build`. **Step 3:** Commit `Flujos 3a: lienzo libre con todos los bloques`.

### Task 9: Despliegue

- [ ] Pedir permiso a Manuel; desplegar con migración como en la fase 1; crear una campaña de prueba con la plantilla «Qualify, then call or resource» en un reel de prueba y recorrerla desde otra cuenta de Instagram (pedir a Manuel que comente y conteste); comprobar ficha, aviso, pausa al escribir a mano y recurso de rescate (con `timeoutMinutes` corto).

---

## Ajustes tras la revisión de las tareas 1–3 (mandan sobre lo anterior)

- **Motor:** `send(msg, nodeId, attempt)` con `attempt = stepCount`; `tap` lleva `nodeId` y se ignora si no coincide; los temporizadores llevan `token = stepCount` y se ignoran si la ejecución avanzó; `RunState.waitUntil`; evento `resume` (desde `PAUSED`: tras `notify` sigue por su `next` opcional o termina; si no, vuelve a esperar y rearma o dispara el temporizador); `OutboundMessage` `legacyLinks` para el bloque `links` de la fase 1; efecto `markNeedsManuel(reason)` cuando llega texto libre a un bloque que espera un toque; `resourceRequest` también en `FAILED`/`ABANDONED`.
- **Runtime (Task 4):**
  - Concurrencia: cada avance guarda el estado con compare-and-set (`UPDATE … WHERE id = ? AND stepCount = <el leído>`); si no actualiza ninguna fila, vuelve a leer y reintenta el evento una vez, o lo descarta si ya no aplica.
  - Deduplicado de entradas: el `FlowMessage` IN se guarda con `nodeId = "in:" + mid` y `attempt = 0`, así la clave única impide procesar dos veces el mismo `mid`.
  - Envíos: `fx.send` lanza (BullMQ reintenta) en errores transitorios de Meta (`RateLimitError`, red, 5xx) y devuelve `"failed"` solo en los permanentes; antes de llamar a Meta inserta el `FlowMessage` OUT con `(runId, nodeId, attempt)` y, si ya existía con `mid`, no reenvía.
  - `legacyLinks` se resuelve con los `TrackedLink` de la campaña exactamente como `sendRevealDirectMessage` (botones y texto de respaldo).
  - `markNeedsManuel` pone `Lead.needsManuel = true`.
- **Rescate (Task 5):** también entrega el recurso prometido a ejecuciones `FAILED` o `ABANDONED` que no lo recibieron, siempre dentro de la ventana; nunca a `PAUSED` ni `DONE`.
- **Reanudar (Task 6):** `POST /api/leads/resume` encola el evento `resume`.
