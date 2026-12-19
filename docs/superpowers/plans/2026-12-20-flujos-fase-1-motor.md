# Flujos, fase 1: motor y conversión de campañas. Plan de implementación

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Cada campaña pasa a tener un flujo versionado (JSON) del que el worker saca qué enviar, con exactamente los mismos envíos que hoy, y cada persona deja una ejecución (`FlowRun`) fijada a su versión.

**Architecture:** El formulario sigue siendo el editor y guarda en las columnas de `Automation`. El worker convierte la campaña a un grafo de forma perezosa (una versión nueva cuando `Automation.updatedAt` cambia) y pide a un recorredor puro del grafo qué mensaje toca en cada momento (comentario, DM, toque de botón, seguimiento). Todo el «armazón» de envío actual (deduplicado, `DmLog`, ritmo, pausas por 613, límites, respuesta pública, fallback de plantilla) no se toca: solo cambia de dónde sale el contenido.

**Tech Stack:** Next.js 16, Prisma 7 (cliente generado en `app/generated/prisma`, no versionado), BullMQ, Vitest, TypeScript.

**Spec:** `docs/superpowers/specs/2026-12-20-flujos-lienzo-design.md` (secciones «Motor», «Conversión de las campañas actuales», «Fases»).

## Global Constraints

- Criterio de la fase: **en producción, mismos envíos que antes**. Los 1.384 líneas de `__tests__/dm-worker.test.ts` deben pasar sin cambiar ninguna aserción; solo se permite añadir mocks de los módulos nuevos.
- Los `payload` de los botones no cambian: `reveal:<automationId>` y `followcheck:<automationId>` (hay botones ya enviados esperando un toque).
- Las columnas de `Automation`, `DmLog`, `TrackedLink` y `LinkClick` no cambian (las lee opsmind-office con un usuario de solo lectura).
- El deduplicado sigue siendo por comentario (`@@unique([automationId, commentId])` en `DmLog`), como hoy.
- Registrar la ejecución (`FlowRun`) nunca puede impedir ni retrasar un envío: es «best effort» (errores capturados y registrados en consola).
- Next.js 16 trae cambios: leer `node_modules/next/dist/docs/` antes de tocar cualquier ruta de `app/` (no se toca ninguna en este plan).
- Pruebas solo de lo crítico (regla de OPSMIND): equivalencia de envíos, versiones sin duplicados, fijación de versión.

## Review Focus

1. **Campañas con campos `undefined`** (filas antiguas o mocks sin `requireFollow`, `followUpEnabled`…): el conversor los trata como `false`/`null`, igual que el código actual. Test en Task 2.
2. **Mensajes por defecto distintos por camino:** el aviso de «sígueme» usa un texto y botón por defecto en comentario y toque de botón, y otro en el disparo por DM. Deben conservarse tal cual. Test en Task 3.
3. **Toque de botón tras editar la campaña:** quien empezó con la versión N recibe el contenido de la versión N, no el de la N+1. Test en Task 5.
4. **Dos workers convirtiendo la misma campaña a la vez:** no deben crearse dos versiones para el mismo `updatedAt`. Test en Task 4.
5. **Trabajo de seguimiento encolado antes del despliegue** (sin `flowVersionId`): usa la versión activa y sale igual que hoy. Test en Task 5.

---

## Estructura de archivos

- Create `lib/flows/graph.ts`: tipos del grafo y validación con zod.
- Create `lib/flows/convert.ts`: `automationToGraph`.
- Create `lib/flows/walk.ts`: recorredor puro (qué enviar en cada evento) y textos por defecto.
- Create `lib/flows/store.ts`: versiones perezosas y registro de ejecuciones (Prisma).
- Modify `prisma/schema.prisma` + Create `prisma/migrations/20261220120000_add_flows/migration.sql`.
- Modify `lib/queue/dm-worker.ts`: los cuatro manejadores piden el contenido al recorredor.
- Modify `lib/queue/client.ts`: `ProcessFollowUpJob.flowVersionId?: string`.
- Tests: `__tests__/flow-convert.test.ts` (Tasks 2–3), `__tests__/flow-store.test.ts` (Task 4), `__tests__/dm-worker.test.ts` (Task 5, solo mocks y dos tests nuevos).

---

### Task 1: Tipos del grafo

**Files:**
- Create: `lib/flows/graph.ts`

**Interfaces:**
- Produces:
  ```ts
  export const FLOW_SCHEMA = 1;
  export type NodeId = string;
  export type TriggerData = {
    keywords: string[]; wholeWordMatch: boolean; matchAnyWord: boolean;
    postId: string | null; matchAnyPost: boolean; pendingNextReel: boolean;
    dmTriggerEnabled: boolean;
    publicReply: { enabled: boolean; messages: string[] }; // ya resuelto: publicReplyMessages, o [publicReplyMessage] si la lista está vacía
  };
  export type FlowNode =
    | { type: "trigger"; data: TriggerData; out: { next: NodeId } }
    | { type: "opening"; data: { text: string; buttonLabel: string }; out: { next: NodeId } }
    | { type: "followGate"; data: { prompt: string | null; buttonLabel: string | null }; out: { next: NodeId } }
    | { type: "links"; data: { text: string; linkButtonLabel: string | null }; out: { next: NodeId } }
    | { type: "wait"; data: { minutes: number }; out: { next: NodeId } }
    | { type: "text"; data: { text: string }; out: { next: NodeId } }
    | { type: "end"; data: Record<string, never>; out: Record<string, never> };
  export type FlowGraph = { schema: typeof FLOW_SCHEMA; start: NodeId; nodes: Record<NodeId, FlowNode> };
  export function parseFlowGraph(json: unknown): FlowGraph; // zod; lanza si no valida o si algún out apunta a un nodo que no existe
  ```
- Decisión: las aristas viven en `out` de cada nodo (nombre de salida → id). La fase 3 añade salidas con nombre (ramas); el lienzo (fase 2) deriva las flechas de `out`.

- [ ] **Step 1:** Implementar los tipos y `parseFlowGraph` con zod 4 (`z.discriminatedUnion("type", …)`), más la comprobación de que todo `out` apunta a un nodo existente y que `start` existe.
- [ ] **Step 2:** `npm run typecheck` → sin errores.
- [ ] **Step 3:** Commit `Flujos: tipos del grafo`.

### Task 2: Conversor de campaña a grafo

**Files:**
- Create: `lib/flows/convert.ts`
- Test: `__tests__/flow-convert.test.ts`

**Interfaces:**
- Consumes: `FlowGraph`, `parseFlowGraph` (Task 1).
- Produces:
  ```ts
  export type ConvertibleAutomation = Pick<Automation, "keywords" | "wholeWordMatch" | "matchAnyWord" | "postId" | "matchAnyPost" | "pendingNextReel" | "dmTriggerEnabled" | "dmMessage" | "openingDmEnabled" | "openingDmMessage" | "openingDmButtonLabel" | "linkButtonLabel" | "requireFollow" | "followPromptMessage" | "followPromptButtonLabel" | "followUpEnabled" | "followUpMessage" | "followUpDelayMinutes" | "publicReplyEnabled" | "publicReplyMessage" | "publicReplyMessages">; // cada campo opcional en el tipo (filas/mocks antiguos)
  export function automationToGraph(a: Partial<ConvertibleAutomation>): FlowGraph;
  ```
- Ids fijos: `trigger`, `opening`, `follow`, `links`, `wait`, `followup`, `end`. Cadena:
  `trigger → [opening si openingDmEnabled && openingDmMessage && openingDmButtonLabel] → [follow si requireFollow] → links → [wait si followUpEnabled && followUpMessage.trim() && followUpDelayMinutes > 0] → [followup si followUpEnabled && followUpMessage.trim()] → end`.
  `wait.minutes = max(0, followUpDelayMinutes ?? 0)`. Textos sin renderizar (con `{username}`): se renderizan al enviar, como hoy.

- [ ] **Step 1: Tests que fallan**

```ts
it("convierte la campaña mínima en trigger → links → end", () => {
  const g = automationToGraph({ keywords: ["LINK"], dmMessage: "Hola {username}" });
  expect(Object.keys(g.nodes).sort()).toEqual(["end", "links", "trigger"]);
  expect(g.nodes.trigger.out.next).toBe("links");
});
it("pone apertura, follow gate, espera y seguimiento en ese orden", () => {
  const g = automationToGraph({ dmMessage: "x", openingDmEnabled: true, openingDmMessage: "a", openingDmButtonLabel: "b",
    requireFollow: true, followUpEnabled: true, followUpMessage: "gracias", followUpDelayMinutes: 30 });
  expect(chain(g)).toEqual(["trigger", "opening", "follow", "links", "wait", "followup", "end"]); // chain: helper del test que sigue out.next
  expect(g.nodes.wait.data).toEqual({ minutes: 30 });
});
it("ignora una apertura sin texto o sin botón, como hoy", () => { /* openingDmEnabled true, openingDmButtonLabel null → sin nodo opening */ });
it("sin retraso de seguimiento no hay nodo de espera", () => { /* followUpDelayMinutes 0 → chain sin "wait" pero con "followup" */ });
it("resuelve las respuestas públicas: la lista manda; si está vacía, el texto suelto", () => {
  expect(automationToGraph({ dmMessage: "x", publicReplyEnabled: true, publicReplyMessage: "uno", publicReplyMessages: [] })
    .nodes.trigger.data.publicReply).toEqual({ enabled: true, messages: ["uno"] });
});
it("trata los campos ausentes como desactivados (filas antiguas)", () => {
  expect(chain(automationToGraph({ dmMessage: "x" }))).toEqual(["trigger", "links", "end"]);
});
```

- [ ] **Step 2:** `npx vitest run __tests__/flow-convert.test.ts` → FAIL (módulo no existe).
- [ ] **Step 3:** Implementar `automationToGraph`; devolver `parseFlowGraph(result)` para que todo grafo convertido pase la validación.
- [ ] **Step 4:** Mismo comando → PASS.
- [ ] **Step 5:** Commit `Flujos: convertir una campaña en su grafo`.

### Task 3: Recorredor (qué se envía en cada evento)

**Files:**
- Create: `lib/flows/walk.ts`
- Test: `__tests__/flow-convert.test.ts` (mismo archivo: es la prueba de equivalencia)

**Interfaces:**
- Consumes: `FlowGraph` (Task 1), `automationToGraph` (Task 2, en tests).
- Produces:
  ```ts
  export type EntryPath = "comment" | "message";
  export type SendPlan =
    | { kind: "opening"; nodeId: "opening" | string; text: string; buttonLabel: string; payload: string }
    | { kind: "followPrompt"; nodeId: string; text: string; buttonLabel: string; payload: string }
    | { kind: "links"; nodeId: string; text: string; linkButtonLabel: string | null };
  export type FollowUpPlan = { nodeId: string; delayMinutes: number; text: string } | null;

  export function needsFollowCheck(g: FlowGraph, path: EntryPath): boolean;
  export function entryPlan(g: FlowGraph, automationId: string, path: EntryPath, follows: boolean | null): SendPlan;
  export function postbackPlan(g: FlowGraph, automationId: string, tap: "reveal" | "followcheck", fallback: boolean, follows: boolean | null): SendPlan | "skip";
  export function followUpPlan(g: FlowGraph): FollowUpPlan;
  export function publicReplyPool(g: FlowGraph): string[]; // [] si está desactivada
  export const DEFAULT_FOLLOW_PROMPT: Record<EntryPath, { text: string; buttonLabel: string }>;
  ```
- Reglas (copiadas del worker actual, ver `lib/queue/dm-worker.ts` 760–790, 956–985, 1281–1290):
  - `needsFollowCheck`: comentario → hay `followGate` y no hay `opening`; DM → hay `followGate` (el DM se salta la apertura).
  - `entryPlan` comentario: si hay `opening` → `{kind:"opening", payload: hay followGate ? "followcheck:<id>" : "reveal:<id>"}`. Si no, y hay `followGate` y `follows !== true` → `followPrompt` con payload `followcheck:<id>`. Si no → `links`.
  - `entryPlan` DM: igual pero sin `opening`.
  - `postbackPlan`: si hay `followGate`, `(tap === "followcheck" || fallback)` y `follows === false` → `fallback ? "skip" : followPrompt`. Si no → `links` (en el toque, `null` deja pasar: fail-open).
  - Textos por defecto, literales (copiar exactos del worker):
    - `comment`: `"quick favor before i send your link. i don't make any money from this, it's free. if you want to support me, just don't unfollow after, and star the repo on github if it helps you. tap the button once you're following and i'll send it over"` / `"i'm following"`.
    - `message`: `"Almost there! Follow me and tap the button below to grab your link 💛"` / `"I'm following ✅"`.
    - `postbackPlan` usa los de `comment`.
  - `followUpPlan`: el nodo `text` tras `links` (saltando `wait`) con `delayMinutes` del `wait` o 0; `null` si no hay.

- [ ] **Step 1: Tests de equivalencia que fallan.** Tabla sobre todas las combinaciones de `openingDmEnabled × requireFollow × follows ∈ {true,false,null}` y ambos caminos; para cada una, el `kind` y el `payload` esperados según las reglas de arriba. Además:

```ts
it("usa el aviso por defecto de cada camino", () => {
  const g = automationToGraph({ dmMessage: "x", requireFollow: true });
  expect(entryPlan(g, "a1", "comment", false)).toMatchObject({ kind: "followPrompt", buttonLabel: "i'm following", payload: "followcheck:a1" });
  expect(entryPlan(g, "a1", "message", null)).toMatchObject({ kind: "followPrompt", buttonLabel: "I'm following ✅" });
});
it("en un toque de botón, si no se puede comprobar el seguimiento, entrega el enlace", () => {
  const g = automationToGraph({ dmMessage: "x", requireFollow: true });
  expect(postbackPlan(g, "a1", "followcheck", false, null)).toMatchObject({ kind: "links" });
  expect(postbackPlan(g, "a1", "reveal", true, false)).toBe("skip");
});
it("el seguimiento lleva el retraso de la espera", () => {
  const g = automationToGraph({ dmMessage: "x", followUpEnabled: true, followUpMessage: "gracias", followUpDelayMinutes: 15 });
  expect(followUpPlan(g)).toEqual({ nodeId: "followup", delayMinutes: 15, text: "gracias" });
});
```

- [ ] **Step 2:** `npx vitest run __tests__/flow-convert.test.ts` → FAIL.
- [ ] **Step 3:** Implementar `walk.ts` recorriendo `out.next` desde `start` (no por id fijo, para que la fase 2 pueda reordenar).
- [ ] **Step 4:** Mismo comando → PASS.
- [ ] **Step 5:** Commit `Flujos: recorredor con las mismas decisiones que el worker`.

### Task 4: Versiones y ejecuciones en la base de datos

**Files:**
- Modify: `prisma/schema.prisma`
- Create: `prisma/migrations/20261220120000_add_flows/migration.sql`
- Create: `lib/flows/store.ts`
- Test: `__tests__/flow-store.test.ts`

**Interfaces:**
- Consumes: `automationToGraph` (Task 2), `parseFlowGraph` (Task 1).
- Esquema:
  ```prisma
  model FlowVersion {
    id              String   @id @default(cuid())
    automationId    String
    version         Int
    graph           Json
    sourceUpdatedAt DateTime   // Automation.updatedAt del que salió
    createdAt       DateTime @default(now())
    automation Automation @relation(fields: [automationId], references: [id], onDelete: Cascade)
    runs       FlowRun[]
    @@unique([automationId, sourceUpdatedAt])
    @@unique([automationId, version])
  }
  enum FlowRunStatus { ACTIVE WAITING DONE FAILED }
  model FlowRun {
    id                 String        @id @default(cuid())
    workspaceId        String
    automationId       String
    flowVersionId      String
    instagramAccountId String        // id de fila de InstagramAccount
    igUserId           String        // IGSID de la persona
    currentNodeId      String
    status             FlowRunStatus @default(ACTIVE)
    lastInboundAt      DateTime?
    createdAt          DateTime @default(now())
    updatedAt          DateTime @updatedAt
    automation  Automation  @relation(fields: [automationId], references: [id], onDelete: Cascade)
    flowVersion FlowVersion @relation(fields: [flowVersionId], references: [id], onDelete: Cascade)
    @@index([automationId, igUserId])
    @@index([instagramAccountId, igUserId, status])
  }
  ```
  Más `flowVersions FlowVersion[]` y `flowRuns FlowRun[]` en `Automation`. El SQL de la migración se escribe a mano siguiendo el estilo de las existentes (`CREATE TYPE`, `CREATE TABLE`, índices, claves foráneas `ON DELETE CASCADE`).
- Produces:
  ```ts
  export type LoadedFlow = { versionId: string; graph: FlowGraph };
  export async function loadActiveFlow(a: Partial<ConvertibleAutomation> & { id: string; updatedAt?: Date }): Promise<LoadedFlow>;
  export async function loadFlowVersion(versionId: string): Promise<LoadedFlow | null>;
  export async function findOpenRun(automationId: string, igUserId: string): Promise<{ id: string; flowVersionId: string } | null>; // último no DONE/FAILED
  export async function recordRunStep(input: { workspaceId: string; automationId: string; instagramAccountId: string; igUserId: string; flowVersionId: string; nodeId: string; status: "ACTIVE" | "WAITING" | "DONE" }): Promise<void>; // best effort: nunca lanza
  ```
- `loadActiveFlow`: busca la versión con `sourceUpdatedAt = a.updatedAt`; si no existe, crea `version = max+1` con `automationToGraph(a)`. Si la creación choca con la única (otro worker la creó), relee y devuelve esa. Sin `updatedAt` (mocks), devuelve `{ versionId: "unsaved", graph: automationToGraph(a) }` sin tocar la base.
- `recordRunStep`: actualiza el run abierto de `(automationId, igUserId)` o crea uno; captura cualquier error con `console.error("[Flows] …")`.

- [ ] **Step 1: Tests que fallan** (prisma mockeado como en `dm-worker.test.ts`):

```ts
it("crea una sola versión por cada updatedAt aunque dos workers lleguen a la vez", async () => {
  // findUnique → null, create → lanza P2002, segunda findUnique → { id: "v1", graph }
  await expect(loadActiveFlow(auto)).resolves.toMatchObject({ versionId: "v1" });
  expect(mockPrisma.flowVersion.create).toHaveBeenCalledTimes(1);
});
it("reutiliza la versión existente si la campaña no ha cambiado", async () => { /* findUnique → existente; create no se llama */ });
it("numera la versión nueva tras la última", async () => { /* aggregate _max.version 3 → create con version 4 */ });
it("registrar una ejecución nunca lanza", async () => {
  mockPrisma.flowRun.findFirst.mockRejectedValue(new Error("db caída"));
  await expect(recordRunStep(input)).resolves.toBeUndefined();
});
```

- [ ] **Step 2:** `npx vitest run __tests__/flow-store.test.ts` → FAIL.
- [ ] **Step 3:** Esquema + migración; `npx prisma validate` y `npx prisma generate` → OK.
- [ ] **Step 4:** Implementar `store.ts`.
- [ ] **Step 5:** Test → PASS; `npm run typecheck` → OK.
- [ ] **Step 6:** Commit `Flujos: versiones perezosas y ejecuciones por persona`.

### Task 5: El worker envía lo que dice el flujo

**Files:**
- Modify: `lib/queue/dm-worker.ts` (manejadores `processComment`, `processPostback`, `processFollowUp`, `processMessage`, y `sendRevealDirectMessage`)
- Modify: `lib/queue/client.ts` (`ProcessFollowUpJob.flowVersionId?: string`)
- Test: `__tests__/dm-worker.test.ts`

**Interfaces:**
- Consumes: `entryPlan`, `postbackPlan`, `followUpPlan`, `needsFollowCheck`, `publicReplyPool` (Task 3); `loadActiveFlow`, `loadFlowVersion`, `findOpenRun`, `recordRunStep` (Task 4).
- Cambios, sin tocar el resto del armazón:
  - `processComment`: tras el match, `const flow = await loadActiveFlow(automation)`. `replyPool = publicReplyPool(flow.graph)`. La consulta de seguimiento se hace solo si `needsFollowCheck(graph, "comment")`. El bloque de envío de `try { … }` (líneas ~760–860) se guía por `entryPlan(...)`: `opening`/`followPrompt` → `sendPrivateReplyWithButton(…, plan.text renderizado, plan.buttonLabel, plan.payload)`; `links` → las ramas actuales de enlace (botones + fallback inline, o texto plano si no hay enlaces), usando `plan.text` y `plan.linkButtonLabel` en lugar de `automation.dmMessage` / `automation.linkButtonLabel`. Tras `SENT`: `recordRunStep({…, nodeId: plan.nodeId, status: plan.kind === "links" ? (followUpPlan ? "WAITING" : "DONE") : "WAITING"})`.
  - `processPostback`: versión = `findOpenRun(automation.id, userId)?.flowVersionId` → `loadFlowVersion`, si no `loadActiveFlow`. `postbackPlan(graph, id, isFollowCheck ? "followcheck" : "reveal", !!fallback, follows)`; `"skip"` → return; `followPrompt` → el reenvío actual; `links` → `sendRevealDirectMessage` con el texto del plan. El seguimiento se encola con `followUpPlan(graph)` y `flowVersionId` en los datos del trabajo (mismo `jobId` `followup_<automationId>_<userId>`).
  - `processFollowUp`: grafo de `job.data.flowVersionId` si viene, si no `loadActiveFlow`; texto de `followUpPlan(graph)`; si es `null`, no envía (como hoy cuando se desactiva). Tras enviar: `recordRunStep(… status: "DONE")`.
  - `processMessage`: como el comentario, camino `"message"`; la consulta de seguimiento solo si `needsFollowCheck(graph, "message")`.
  - `sendRevealDirectMessage` recibe `text` y `linkButtonLabel` en vez de leerlos de la campaña.
- En los tests, mock de `@/lib/flows/store` que usa el conversor real:
  ```ts
  vi.mock("@/lib/flows/store", async () => {
    const { automationToGraph } = await import("../lib/flows/convert");
    return {
      loadActiveFlow: vi.fn(async (a) => ({ versionId: "v_active", graph: automationToGraph(a) })),
      loadFlowVersion: mockLoadFlowVersion, findOpenRun: mockFindOpenRun, recordRunStep: vi.fn(),
    };
  });
  ```

- [ ] **Step 1: Dos tests nuevos que fallan**

```ts
it("un toque de botón usa la versión con la que empezó la persona, no la editada después", async () => {
  mockFindOpenRun.mockResolvedValue({ id: "run_1", flowVersionId: "v_old" });
  mockLoadFlowVersion.mockResolvedValue({ versionId: "v_old", graph: automationToGraph({ ...mockAutomation, dmMessage: "Texto viejo" }) });
  mockPrisma.automation.findFirst.mockResolvedValue({ ...mockAutomation, dmMessage: "Texto nuevo" });
  await getProcessor()(createMockPostbackJob());
  expect(mockSendDirectMessage).toHaveBeenCalledWith("decrypted_token", "ig_456", "commenter_999", expect.stringContaining("Texto viejo"));
});
it("un seguimiento encolado antes del despliegue (sin versión) sale con la versión activa", async () => {
  mockPrisma.automation.findFirst.mockResolvedValue({ ...mockAutomation, followUpEnabled: true, followUpMessage: "gracias {username}" });
  await getProcessor()({ name: "process-followup", id: "f1", attemptsMade: 0,
    data: { instagramAccountId: "ig_456", userId: "commenter_999", automationId: "auto_789", commenterName: "ana" } });
  expect(mockSendDirectMessage).toHaveBeenCalledWith("decrypted_token", "ig_456", "commenter_999", "gracias ana");
});
```

- [ ] **Step 2:** `npx vitest run __tests__/dm-worker.test.ts` → los dos nuevos FAIL, los existentes PASS.
- [ ] **Step 3:** Hacer los cambios del bloque Interfaces en `dm-worker.ts` y `client.ts`.
- [ ] **Step 4:** `npx vitest run` (todo) → PASS, **sin haber cambiado ninguna aserción existente**: `git diff __tests__/dm-worker.test.ts` solo muestra mocks y los dos tests nuevos.
- [ ] **Step 5:** `npm run typecheck && npm run lint` → OK.
- [ ] **Step 6:** Commit `Flujos: el worker envía lo que dice el flujo de la campaña`.

### Task 6: Despliegue y comprobación en producción

**Files:** ninguno.

- [ ] **Step 1:** Pedir a Manuel permiso para desplegar (rama `flujos-lienzo` → `main` en OPSMIND-CORP/openreply). No desplegar sin su sí.
- [ ] **Step 2:** En opsmind-big (`/opt/apps/openreply`): `git pull`, `docker compose -f docker-compose.prod.yml build web`, `docker compose -f docker-compose.prod.yml run --rm web npx prisma migrate deploy`, `docker compose -f docker-compose.prod.yml up -d web worker`. Antes, copia de seguridad: `docker exec openreply_postgres pg_dump …` a `/root/backups-openreply/`(comprobar el nombre real del contenedor de Postgres con `docker ps`).
- [ ] **Step 3:** Comprobar durante 24 h: `docker logs openreply_worker` sin `[Flows]` de error; en la base, `SELECT count(*) FROM "FlowVersion"` ≥ campañas activas con actividad, `FlowRun` creciendo; la proporción SENT/FAILED de `DmLog` de las últimas 24 h comparable a la de los 7 días anteriores.
- [ ] **Step 4:** Contar a Manuel el resultado. Las columnas viejas de contenido no se borran en esta fase.
