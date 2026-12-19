# Flujos, fase 2: el lienzo sustituye al formulario. Plan de implementación

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** El editor de campañas pasa a ser un lienzo de bloques (React Flow) con los bloques que ya existen; los envíos no cambian.

**Architecture:** En esta fase el lienzo es una vista visual de los mismos datos que el formulario. `CampaignBuilder` conserva su estado y su guardado (mismo `POST`/`PATCH /api/automations`, misma gestión de enlaces con seguimiento); de ese estado se deriva el grafo con el conversor de la fase 1 (`automationToGraph`) y el lienzo lo dibuja. Añadir o quitar un bloque en el lienzo es encender o apagar la opción correspondiente; al pulsar un bloque, su panel muestra los mismos campos que hoy. El worker no se toca: sigue convirtiendo la campaña guardada en su versión de flujo. Los bloques nuevos (pregunta, IA…) y el grafo como fuente de verdad llegan en la fase 3.

**Tech Stack:** Next.js 16 (leer `node_modules/next/dist/docs/` antes de tocar `app/`), React 19, Tailwind 4, `@xyflow/react` (nueva dependencia).

**Spec:** `docs/superpowers/specs/2026-12-20-flujos-lienzo-design.md` (sección «Lienzo» y fase 2).

## Global Constraints

- Sin cambios en `lib/queue/`, `lib/flows/convert.ts`, `lib/flows/walk.ts`, `lib/flows/store.ts`, `app/api/` ni `prisma/`.
- El cuerpo que se envía al guardar (`payload` en `components/campaign-builder.tsx`, ~líneas 400–432) no cambia ni en forma ni en valores.
- Red de seguridad de esta fase: el formulario antiguo sigue disponible en la misma página con `?vista=formulario` (sin enlace visible salvo un texto pequeño «Ver como formulario» en la barra del lienzo).
- Idioma de la interfaz: el panel sigue en inglés como el resto de OpenReply; los textos nuevos del lienzo también en inglés.
- Sin tests nuevos (regla de OPSMIND: la interfaz se comprueba con `npm run typecheck`, `npm run lint`, `npm run build` y mirándola en el navegador). La suite actual (`npx vitest run`) debe seguir pasando.
- Bloques permitidos y su orden fijo (el mismo que el conversor): Disparador → [Apertura] → [Seguir la cuenta] → Enlace → [Espera] → [Seguimiento] → Fin. Espera y Seguimiento van juntos: «Seguimiento» se añade con su retraso; si el retraso es 0 no se dibuja la Espera.

## Review Focus

1. **Guardar desde el lienzo produce exactamente el mismo `payload` que desde el formulario** con el mismo estado (no se toca `handleSubmit`; el lienzo solo llama a los mismos `set…`).
2. **Quitar un bloque y volver a añadirlo** recupera los textos que había (apagar la opción no borra el texto, igual que hoy el formulario).
3. **Campaña con dos enlaces:** el bloque Enlace muestra ambos y su panel permite editar el segundo.
4. **Pantalla estrecha (móvil):** el lienzo no rompe la página; el panel pasa debajo del lienzo.
5. **Importación en cola** (`importQueue`): sigue avanzando fila a fila desde el lienzo.

---

## Estructura de archivos

- Create `lib/flows/canvas.ts`: grafo → nodos y aristas de React Flow (posiciones), y huecos donde se puede añadir cada bloque opcional.
- Create `components/flow/panels/trigger-panel.tsx`, `opening-panel.tsx`, `follow-panel.tsx`, `links-panel.tsx`, `followup-panel.tsx`: el JSX de cada sección del formulario actual, movido sin cambios de comportamiento.
- Create `components/flow/block-node.tsx`: el nodo visual de un bloque.
- Create `components/flow/flow-canvas.tsx`: el lienzo.
- Modify `components/campaign-builder.tsx`: usa los paneles en ambas vistas y muestra el lienzo por defecto.
- Modify `package.json` / `package-lock.json`: `@xyflow/react`.

### Task 1: Paneles por bloque (refactor sin cambio visible)

**Files:**
- Create: `components/flow/panels/*.tsx` (los cinco de arriba)
- Modify: `components/campaign-builder.tsx`

**Interfaces:**
- Produces: cada panel es un componente cliente que recibe por props los valores y los `set…` que hoy usa su sección, p. ej.
  ```ts
  export type OpeningPanelProps = { enabled: boolean; onEnabledChange(v: boolean): void; message: string; onMessageChange(v: string): void; buttonLabel: string; onButtonLabelChange(v: string): void };
  export default function OpeningPanel(p: OpeningPanelProps): JSX.Element;
  ```
  `TriggerPanel` agrupa nombre de campaña, cuenta, alcance del disparador (post concreto / cualquiera / siguiente), modo de coincidencia y palabras clave, disparo por DM y respuestas públicas. `LinksPanel` agrupa `dmMessage`, primer y segundo enlace y sus etiquetas. `FollowUpPanel` agrupa activar, texto y retraso.
  Los helpers `Section`, `Radio`, `Toggle` pasan a `components/flow/panels/ui.tsx` y se importan desde ahí.

- [ ] **Step 1:** Mover cada sección del formulario a su panel, sin cambiar textos, clases ni lógica.
- [ ] **Step 2:** `CampaignBuilder` renderiza los cinco paneles en el mismo orden que hoy.
- [ ] **Step 3:** `npm run typecheck && npm run lint && npx vitest run` → OK. `git diff --stat` muestra solo estos archivos.
- [ ] **Step 4:** Commit `Lienzo: cada sección del formulario en su propio panel`.

### Task 2: Del grafo al lienzo

**Files:**
- Create: `lib/flows/canvas.ts`
- Modify: `package.json`, `package-lock.json`

**Interfaces:**
- Consumes: `FlowGraph`, `FlowNode` (`lib/flows/graph.ts`).
- Produces:
  ```ts
  export type BlockKind = "trigger" | "opening" | "followGate" | "links" | "wait" | "text" | "end";
  export type OptionalBlock = "opening" | "followGate" | "followUp"; // followUp = wait (si retraso > 0) + text
  export type CanvasNodeData = { kind: BlockKind; nodeId: string; title: string; summary: string; removable: boolean };
  export type CanvasEdgeData = { insertable: OptionalBlock[] }; // bloques que se pueden añadir en esta flecha
  export function graphToCanvas(g: FlowGraph): { nodes: Node<CanvasNodeData>[]; edges: Edge<CanvasEdgeData>[] }; // tipos Node/Edge de @xyflow/react
  ```
- Reglas: posición vertical `x = 0`, `y = índice * 140`, recorriendo `out.next` desde `start`. Títulos: Trigger «When someone comments», Opening «Opening DM», Follow gate «Follow to unlock», Links «Send link», Wait «Wait N min», Text «Follow-up», End «End». `summary`: las primeras 80 letras del texto del bloque (palabras clave para el disparador). `removable`: opening, followGate, wait y text. `insertable` en cada flecha según el orden fijo de Global Constraints (p. ej. la flecha trigger→links admite `opening` y `followGate`; links→end admite `followUp`), sin ofrecer un bloque que ya existe.

- [ ] **Step 1:** `npm install @xyflow/react` (versión actual estable, compatible con React 19).
- [ ] **Step 2:** Implementar `graphToCanvas`.
- [ ] **Step 3:** `npm run typecheck && npm run lint` → OK.
- [ ] **Step 4:** Commit `Lienzo: del grafo a nodos y flechas`.

### Task 3: El lienzo en el editor

**Files:**
- Create: `components/flow/block-node.tsx`, `components/flow/flow-canvas.tsx`
- Modify: `components/campaign-builder.tsx`

**Interfaces:**
- Consumes: `graphToCanvas`, `OptionalBlock` (Task 2); los paneles (Task 1); `automationToGraph` (`lib/flows/convert.ts`).
- Produces:
  ```ts
  export type FlowCanvasProps = {
    graph: FlowGraph;
    selectedNodeId: string | null;
    onSelect(nodeId: string): void;
    onAdd(block: OptionalBlock): void;
    onRemove(nodeId: string): void;
  };
  export default function FlowCanvas(p: FlowCanvasProps): JSX.Element;
  ```
- En `CampaignBuilder`:
  - `const graph = useMemo(() => automationToGraph(builderStateAsAutomation), [...])`, donde el objeto se arma con el estado actual igual que el `payload` (alcance, palabras clave, apertura, follow gate, `dmMessage`, seguimiento, respuestas públicas).
  - `onAdd("opening")` → `setOpeningDmEnabled(true)` y, si están vacíos, rellena texto y botón de ejemplo («Want the link? Tap below 👇» / «Send it»); `onAdd("followGate")` → `setRequireFollow(true)`; `onAdd("followUp")` → `setFollowUpEnabled(true)` (texto de ejemplo «Hope it helps, {username}!» si está vacío). `onRemove` apaga la opción correspondiente (no borra textos). Tras añadir, selecciona el bloque nuevo.
  - Vista por defecto: columna izquierda el lienzo (alto 640 px, `fitView`, zoom y arrastre del lienzo; nodos no arrastrables en esta fase), columna derecha con dos pestañas «Block» (panel del bloque seleccionado; el disparador seleccionado al abrir) y «Preview» (el `CampaignPreview` actual). En pantallas estrechas, una columna.
  - Para que el `{username}` del ejemplo y los textos de apertura pasen el conversor, Apertura solo aparece en el grafo con texto y botón no vacíos (regla del conversor); si el usuario los vacía, el panel avisa «Add a message and a button label or this block is skipped».
  - `?vista=formulario` (leer con `useSearchParams`) muestra la vista antigua con los paneles en columna. Enlace discreto «View as form» / «View as canvas» en la barra superior.
  - Estilo del nodo: tarjeta con el borde y los colores del panel (`border-border`, `bg-surface`, acento al seleccionar), icono por tipo, título y resumen; botón «×» en bloques quitables; en cada flecha con `insertable` no vacío, un botón «+» que abre un menú con esos bloques.

- [ ] **Step 1:** Implementar `BlockNode` y `FlowCanvas` (importar `@xyflow/react/dist/style.css` donde lo pida su documentación).
- [ ] **Step 2:** Integrar en `CampaignBuilder` como se describe.
- [ ] **Step 3:** `npm run typecheck && npm run lint && npx vitest run` → OK.
- [ ] **Step 4:** `npm run build` con variables de entorno de relleno si las pide (`DATABASE_URL=postgresql://x:x@localhost:5432/x` y las que exija `lib/env.ts` en build) → compila. Si el build necesita servicios reales, informarlo y no forzarlo.
- [ ] **Step 5:** Commit `Lienzo: el editor de campañas es un lienzo de bloques`.

### Task 4: Despliegue y revisión en el navegador

- [ ] **Step 1:** Pedir permiso a Manuel para desplegar (mismo procedimiento que la fase 1, sin migración).
- [ ] **Step 2:** Tras desplegar, abrir una campaña existente en dm.opsmind.es y comprobar: el lienzo dibuja sus bloques reales; añadir y quitar el seguimiento y la apertura; guardar sin cambios y verificar que la nueva `FlowVersion` tiene el mismo grafo que la anterior; `?vista=formulario` funciona.
