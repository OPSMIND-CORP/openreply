# Flujos, fase 3c: audios de Manuel. Plan de implementación

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Biblioteca de audios por espacio de trabajo y bloque «Audio» que envía uno de ellos dentro de la conversación.

**Architecture:** Los audios se suben desde el panel, se **convierten a m4a con ffmpeg** (AAC, mono, ~80 kbps, sin metadatos, `+faststart`) y se guardan **en Postgres** (`AudioAsset.data`, `Bytes`): sin volumen, dentro de los `pg_dump` existentes y visibles para web y worker. Se sirven por una ruta pública con firma y caducidad (`/api/audio/<id>.m4a?exp=&sig=`) para que Meta los descargue al enviarlos como adjunto (`attachment.type = "audio"`, `payload.url`). El bloque `audio` del motor envía el adjunto y deja en la conversación `[audio: <transcripción o nombre>]`, que n8n recibe en 3b.

**Spec:** `docs/superpowers/specs/2026-12-20-flujos-lienzo-design.md` (Audios).

## Enmiendas (mandan sobre lo que haya más abajo)

1. **Meta solo documenta aac, m4a, wav y mp4 (25 MB) para audio; mp3 no.** Toda subida se convierte a m4a con ffmpeg, instalado en la etapa `runner` del `Dockerfile` (`apt-get install --no-install-recommends ffmpeg`; la base es `node:20-slim`, Debian 12; trae también `ffprobe`).
2. **Se aceptan** mp3, m4a/mp4, aac, wav, ogg/opus (notas de voz de WhatsApp) y webm (grabación del navegador). El tipo se saca **de los bytes** y se fuerza como demuxer de entrada de ffmpeg (`-f`), así nunca se leen listas HLS ni `concat`; `-protocol_whitelist file`; argumentos en array (sin shell); directorio temporal con nombres generados que siempre se borra; tiempo máximo; como mucho 2 conversiones a la vez; sin pista de audio se rechaza; el vídeo se descarta. Límites: 25 MB subidos, 5 minutos. Mensajes de error en inglés, como el resto de la API.
3. **Se guardan los bytes convertidos en Postgres**, no en disco. Tabla `AudioAsset` (`id`, `workspaceId` con cascade, `name`, `transcript?`, `mime`, `size`, `durationSec`, `data`, `createdAt`), migración `20261224120000_audio_assets`, solo aditiva. Las consultas de lista nunca seleccionan `data`.
4. **Sin variable de entorno nueva** (se descarta `AUDIO_URL_SECRET` y `AUDIO_DIR`): la clave de firma sale de `ENCRYPTION_KEY` con separación de dominio (HMAC con la etiqueta fija `openreply:audio-url:v1`). Ruta pública `GET /api/audio/<id>.m4a?exp=&sig=` (también sin `.m4a`): comparación en tiempo constante, caduca a 1 h, 404 vacío para cualquier fallo, `Content-Type`/`Content-Length` correctos, `nosniff`, `Range` y `HEAD`. `proxy.ts` solo protege las páginas del panel, así que la ruta ya es pública. La URL absoluta usa la misma base pública que los enlaces con seguimiento (`NEXTAUTH_URL`).
5. **API autenticada:** `GET/POST/PATCH/DELETE /api/audios`. Listar, cualquier miembro; escribir, el mismo rol que las campañas (propietario o administrador). Todo por espacio de trabajo. Borrar devuelve 409 con los nombres de las campañas si una versión activa, un borrador o la versión de una conversación aún abierta usa el audio. La subida exige `Content-Length` y lo comprueba antes de leer el cuerpo.
6. **Bloque `audio`** `{ type: "audio"; data: { audioId: string }; out: { next; error? } }` en los esquemas estricto y de borrador. El motor lo envía con `fx.send({ kind: "audio", audioId }, …)` (la reclamación `(run, nodo, intento)` evita el doble envío en un reintento; ventana de 24 h y pausa como en todo envío). Un fallo PERMANENTE (audio que falta, Meta lo rechaza) no mata la conversación: sale por `error` si está conectado y si no por `next`; `windowClosed` se comporta como en los demás bloques (ABANDONED). En `FlowMessage` se guarda `[audio: <transcripción o nombre>]`. `sendDirectAudio` pasa por `handleResponse`, que apunta el id del mensaje (`sentmid:`), así su eco no se confunde con Manuel escribiendo.
7. **Validación:** `audioId` obligatorio; el audio nunca puede ser el primer bloque tras el disparador (ya lo impide `FIRST_BLOCKS`); no cuenta como espera en la comprobación de bucles. La ruta de publicar comprueba que cada audio existe en el espacio de trabajo y responde 422 con `nodeId` y mensaje.
8. Lo que piden los `switch` exhaustivos (`canvas.ts`, valores por defecto de `edit.ts`, icono de `block-meta`) va en la Task 2; el panel, la paleta y la página de la biblioteca son de la Task 3.
9. Las campañas sin bloques de audio se comportan exactamente igual que antes.

## Global Constraints

- Formatos de subida: mp3, m4a/mp4, aac, wav, ogg/opus, webm; hasta 25 MB y 5 minutos; se comprueba el tipo por los primeros bytes, no por la extensión; siempre se guarda m4a.
- Ruta de descarga firmada, caducidad 1 h; sin firma válida, 404. El id es un cuid validado (`[a-z0-9]{20,40}`): nunca toca rutas ni disco.
- Un audio usado por un flujo (versión activa, borrador o conversación abierta) no se puede borrar (409 con el nombre de las campañas).
- Tests solo de lo crítico: firma/caducidad/firma de otro audio/id malo → 404; tipo por bytes (un .mp3 falso y una lista de reproducción se rechazan); aislamiento por espacio de trabajo al listar y borrar; el bloque no se envía dos veces en un reintento y un fallo permanente continúa el flujo; el id del eco se apunta. ffmpeg va simulado en los tests; la conversión real se probó a mano con mp3, m4a, wav, ogg/opus, webm y una lista HLS/concat disfrazada.

## Review Focus

1. **URL caducada o firma de otro audio** → 404. Test en Task 1.
2. **Id con `../`** → 404 sin tocar la base de datos. Test en Task 1.
3. **Archivo .mp3 que en realidad es otra cosa (texto, lista HLS, concat)** → rechazado antes de llamar a ffmpeg. Test en Task 1.
4. **Meta tarda en descargar el audio** → la URL dura 1 h, de sobra.
5. **El audio se borró entre publicar y enviar** → el envío falla de forma permanente y el bloque sale por `error` si lo tiene, o sigue por `next`.

---

### Task 1: Biblioteca, conversión y descarga firmada

**Files:** `prisma/schema.prisma` + migración `20261224120000_audio_assets`, `lib/audio/{sniff,convert,sign,usage}.ts`, `app/api/audios/route.ts` (GET lista, POST subida multipart, PATCH, DELETE), `app/api/audio/[id]/route.ts` (GET/HEAD públicos), `Dockerfile` (ffmpeg), `__tests__/audio-{url,convert,library}.test.ts`

- [x] Tests que fallan → implementar → PASS; typecheck/lint/build. Commit `Audios: biblioteca con conversión a m4a y descarga firmada`.

### Task 2: Bloque de audio en el motor

**Files:** `lib/flows/graph.ts`, `lib/flows/engine.ts` (`OutboundMessage` gana `{ kind: "audio"; audioId: string }`), `lib/flows/runtime.ts`, `lib/meta/client.ts` (`sendDirectAudio(accessToken, igAccountId, userId, url)`), `lib/flows/validate.ts`, `lib/flows/canvas.ts`, `lib/flows/edit.ts`, `components/flow/block-meta.tsx`, `app/api/automations/flow/route.ts` (422 si el audio no existe), `__tests__/flow-engine.test.ts`, `__tests__/flow-audio-runtime.test.ts`, `__tests__/flow-validate.test.ts`

- [x] Tests que fallan → implementar → PASS. Commit `Audios: bloque de audio en el flujo`.

### Task 3: Interfaz

**Files:** `app/(dashboard)/settings/page.tsx` (o página «Audios» propia enlazada en la barra lateral), `components/flow/panels/audio-panel.tsx`, paleta del lienzo

- Biblioteca: subir (arrastrar), nombre, transcripción opcional, reproducir, borrar. Panel del bloque: elegir audio de la lista con reproductor.
- [ ] typecheck, lint, `npx vitest run`, `npm run build`. Commit `Audios: biblioteca y bloque en el lienzo`.

### Task 4: Despliegue

- [ ] Pedir permiso a Manuel; desplegar con migración (la imagen nueva trae ffmpeg; no hay volumen ni variable nueva); subir un audio de prueba, comprobar que Meta lo descarga y enviarlo a una cuenta de prueba.
