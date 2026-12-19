# Flujos, fase 3c: audios de Manuel. Plan de implementación

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Biblioteca de audios por espacio de trabajo y bloque «Audio» que envía uno de ellos dentro de la conversación.

**Architecture:** Los audios se suben desde el panel, se guardan en disco en un volumen del contenedor web (`/data/audios/<workspaceId>/<id>.<ext>`) y se sirven por una ruta pública con firma y caducidad para que Meta los descargue al enviarlos como adjunto (`attachment.type = "audio"`, `payload.url`). El bloque `audio` del motor envía el adjunto y deja en la conversación `[audio: <transcripción o nombre>]`, que n8n recibe en 3b.

**Spec:** `docs/superpowers/specs/2026-12-20-flujos-lienzo-design.md` (Audios).

## Global Constraints

- Formatos: mp3, m4a, aac, wav; hasta 25 MB; se comprueba el tipo por los primeros bytes, no solo por la extensión.
- Ruta de descarga `GET /api/audio/<id>?exp=<epoch>&sig=<hmac>`: firma HMAC con `AUDIO_URL_SECRET` (nueva variable de entorno), caducidad 1 h; sin firma válida, 404. Nunca lista ni sirve rutas fuera de `/data/audios` (id = cuid validado, sin `/` ni `..`).
- Solo miembros del espacio suben o borran audios (misma comprobación de acceso que las rutas de campañas).
- Un audio usado por un flujo publicado no se puede borrar (409 con el nombre de las campañas).
- El primer mensaje de un flujo no puede ser audio (ya lo impide `validateForPublish`: el primer bloque debe ser mensaje).
- Tests solo de lo crítico: firma/caducidad de la URL y rechazo de rutas fuera de la carpeta; tipo de archivo por bytes.

## Review Focus

1. **URL caducada o firma de otro audio** → 404. Test en Task 1.
2. **Id con `../`** → 404 sin tocar el disco. Test en Task 1.
3. **Archivo .mp3 que en realidad es otra cosa** → rechazado. Test en Task 1.
4. **Meta tarda en descargar el audio** → la URL dura 1 h, de sobra.
5. **Volumen no montado tras un despliegue** → el envío falla con error claro en la ficha («audio file missing») y el bloque sale por `error` si la tiene, o sigue.

---

### Task 1: Almacenamiento, subida y descarga firmada

**Files:** `prisma/schema.prisma` + migración `20261223120000_audio_assets`, `lib/audio/storage.ts`, `app/api/audios/route.ts` (GET lista, POST subida multipart, DELETE), `app/api/audio/[id]/route.ts`, `__tests__/audio-storage.test.ts`, `docker-compose.prod.yml` (volumen `openreply_audios:/data/audios` en `web`), `.env.example` (`AUDIO_URL_SECRET`, `AUDIO_DIR=/data/audios`)

- `AudioAsset`: `id`, `workspaceId`, `name`, `transcript String?`, `mime`, `bytes Int`, `durationSec Int?`, `createdAt`.
- `storage.ts`: `sniffAudioMime(buf: Buffer): "audio/mpeg" | "audio/mp4" | "audio/aac" | "audio/wav" | null`; `audioPath(workspaceId, id, ext): string` (lanza si sale de `AUDIO_DIR`); `signedAudioUrl(id, now?): string`; `verifyAudioSignature(id, exp, sig, now?): boolean`.
- [ ] Tests que fallan (los tres primeros puntos de Review Focus) → implementar → PASS; typecheck/lint. Commit `Audios: biblioteca con descarga firmada`.

### Task 2: Bloque de audio en el motor

**Files:** `lib/flows/graph.ts` (`{ type: "audio"; data: { audioId: string }; out: { next: NodeId; error?: NodeId } }`), `lib/flows/engine.ts`, `lib/flows/runtime.ts`, `lib/meta/client.ts` (`sendDirectAudio(accessToken, igAccountId, userId, url)`), `lib/flows/validate.ts` (el audio existe y es del espacio), `__tests__/flow-engine.test.ts`

- [ ] Test que falla: «el bloque de audio envía el adjunto y deja [audio: …] en la conversación». Implementar; `OutboundMessage` gana `{ kind: "audio"; url: string; label: string }`. PASS. Commit `Audios: bloque de audio en el flujo`.

### Task 3: Interfaz

**Files:** `app/(dashboard)/settings/page.tsx` (o página «Audios» propia enlazada en la barra lateral), `components/flow/panels/audio-panel.tsx`, paleta del lienzo

- Biblioteca: subir (arrastrar), nombre, transcripción opcional, reproducir, borrar. Panel del bloque: elegir audio de la lista con reproductor.
- [ ] typecheck, lint, `npx vitest run`, `npm run build`. Commit `Audios: biblioteca y bloque en el lienzo`.

### Task 4: Despliegue

- [ ] Pedir permiso a Manuel; añadir `AUDIO_URL_SECRET` al `.env` del servidor (generado con `openssl rand -hex 32`), crear el volumen, desplegar con migración; subir un audio de prueba y enviarlo a una cuenta de prueba.
