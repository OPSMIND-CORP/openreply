# Flujos en lienzo con bloque de IA (n8n): diseño

Fecha: 2026-12-20 · Estado: aprobado por Manuel (2026-12-20) · Repo: OPSMIND-CORP/openreply (fork propio)

## Para qué

Hoy OpenReply hace una sola cosa fija por campaña: comentario con palabra clave → DM (con botón,
follow gate opcional y un seguimiento) → enlace. Manuel quiere que sea un ManyChat de verdad, y sobre
todo que **cualifique al lead antes o después de entregar nada**, según el vídeo:

- **Vídeo para llevar a llamada:** primero se cualifica. Viable → se le da la llamada (enlace de reserva
  de OpsMind). No viable → se le da el recurso.
- **Vídeo de recurso:** primero el recurso; luego se cualifica por si se le puede llevar a llamada.

La cualificación: entender de qué sector es, que cuente su situación y su negocio (preguntas según el
vídeo), con audios suyos ya grabados cuando haga falta. Una IA (vía n8n) lleva las partes abiertas,
**siguiendo reglas: no inventa, no promete, no da precios**.

Manuel quiere que sea «muy funcional» y lo prefiere visual y pensado para el largo plazo: un lienzo de
bloques tipo ManyChat.

## Objetivos

1. Cada campaña es un **flujo** dibujado en un **lienzo** (cajas y flechas), que sustituye al formulario
   actual.
2. Un **motor de flujos** en el worker que recorre el flujo de cada persona, espera sus respuestas y
   envía por la cola y el ritmo adaptativo que ya existen.
3. Un **bloque de IA** que llama a un flujo de n8n. Cada bloque elige su modo: **decidir** (solo elige
   rama y rellena datos) o **redactar** (además escribe un mensaje, con reglas).
4. **Biblioteca de audios** de Manuel para enviarlos como bloque.
5. **Fichas de lead**: lo que se sabe de cada persona que entra en un flujo.

## No objetivos (de este proyecto)

- El enlace de reserva con marca por vídeo que alimenta el embudo de opsmind.es (`utm_content`):
  proyecto 2. Aquí el bloque Reserva solo admite una URL con parámetros; no se toca la web.
- Que la oficina cree la campaña sola al publicar el reel: proyecto 3. Aquí solo se deja el formato de
  flujo en JSON estable para que se pueda crear desde fuera más adelante.
- Difusiones masivas, secuencias de días, etiquetas/CRM completo, otros canales (WhatsApp, Messenger).

## Antiobjetivos (sería un fracaso aunque funcione)

- Que la IA diga algo en nombre de Manuel que él no aprobaría: un precio, una promesa, un dato inventado.
- Perder o duplicar DMs que hoy salen bien: la conversión de las campañas actuales tiene que comportarse
  **igual** que el formulario (mismo texto, botones, follow gate, seguimiento, respuesta pública).
- Romper lo arreglado en diciembre: ritmo adaptativo, pausa ante el error 613, comentarios frescos
  primero, respuesta pública junto al DM.
- Que alguien a quien el vídeo le prometió un recurso se quede sin él por abandonar a mitad (ver «El recurso
  prometido»).
- Romper la lectura que hace la oficina (`server/src/integrations/openreply.ts` en opsmind-office lee
  `Automation`, `DmLog`, `LinkClick`, `TrackedLink` con un usuario de solo lectura).

## Restricciones

- **Meta:** al comentario se le responde con **una sola** respuesta privada; para seguir hablando la
  persona tiene que contestar o pulsar un botón, y eso abre la **ventana de 24 h**. Cualquier envío fuera
  de esa ventana falla. El audio va como adjunto (`attachment.type = "audio"`) y solo dentro de la
  ventana, nunca como primer mensaje.
- Límite de ~750 respuestas privadas/hora por cuenta y el ritmo adaptativo existente: todo envío del
  motor pasa por la misma cola BullMQ y el mismo control de ritmo.
- Stack actual: Next.js 16 (versión con cambios: leer `node_modules/next/dist/docs/` antes de tocar
  código, según `AGENTS.md`), Prisma 7, BullMQ + Redis, worker aparte. Desplegado en opsmind-big
  (`/opt/apps/openreply`, dm.opsmind.es).
- n8n vive en el mismo servidor (opsmind-big).
- El fork ya diverge de upstream; seguir divergiendo es aceptable.

## Enfoques considerados

1. **El lienzo sustituye al formulario (elegido).** Toda campaña pasa a ser un flujo; las existentes se
   convierten solas a su flujo equivalente. Un solo motor; el código de envío real (cola, ritmo,
   reintentos, fallback de plantilla) se reutiliza. Mejor a largo plazo; el riesgo es tocar lo que hoy
   funciona, y se controla por fases.
2. **El lienzo convive con el formulario.** Cero riesgo inmediato, pero dos sistemas para siempre y
   cada mejora por duplicado. Descartado por ir contra el largo plazo.
3. **Motor sobre una librería de máquinas de estado (XState).** Ahorra recorrer el grafo, pero lo
   difícil (esperas largas, ventana de 24 h, límites de Meta) hay que hacerlo igual. Descartado.

Además se descartó que **n8n lleve el flujo entero** (OpenReply solo enviaría): duplicaría el dibujo en
dos sitios y dejaría las reglas fuera del lugar donde Manuel las ve. Decisión de Manuel: **la lógica en el
lienzo; n8n es un tipo de bloque**.

## Decisiones de Manuel

- Lienzo tipo ManyChat (A), con la lógica en el lienzo de OpenReply y n8n como bloque de IA.
- El lienzo sustituye al formulario, por fases.
- Cada bloque de IA elige entre **decidir** y **redactar**.
- El orden recurso/cualificación depende del vídeo (ver «Para qué»); ambos patrones se construyen con
  los mismos bloques.
- Al final, la llamada se ofrece con el enlace de reserva de OpsMind; el viable recibe después el recurso.
- Quien abandona o pide el recurso lo recibe; si Manuel escribe a mano, el bot se calla con esa persona.

## Diseño

### Bloques

| Bloque | Qué hace | Salidas |
|---|---|---|
| **Disparador** | Comentario con palabra clave en un post/reel (o cualquier post, o el siguiente reel), y/o DM o respuesta a historia con la palabra. Respuesta pública opcional (variaciones). | una |
| **Mensaje** | Texto (con `{username}` y campos de la ficha), hasta 2 botones de enlace con seguimiento de clics o botones de respuesta. | una, o una por botón de respuesta |
| **Pregunta** | Texto + respuestas rápidas (botones) o texto libre. Guarda la respuesta en un campo de la ficha. Tiempo máximo de espera configurable. | una por opción + «otra respuesta» + «sin respuesta» |
| **Audio** | Envía un audio de la biblioteca. | una |
| **Esperar** | Pausa X minutos/horas. Si al despertar la ventana de 24 h está cerrada, sale por «ventana cerrada». | «sigue» + «ventana cerrada» |
| **Condición** | Según un campo de la ficha, si sigue la cuenta, o la palabra que disparó. | una por regla + «si no» |
| **Seguir la cuenta** | El follow gate actual (botón + comprobación `is_user_follow_business`, abierto si Meta no responde). | «sigue» |
| **IA (n8n)** | Llama a un webhook de n8n con la conversación y el contexto. Modo **decidir** o **redactar**. | las ramas que se definan en el bloque + «error» |
| **Recurso** | Envía el enlace del recurso (botón con seguimiento). | una |
| **Reserva** | Envía el enlace de reserva (botón con seguimiento). URL libre con parámetros. | una |
| **Avisar a Manuel** | Marca la ficha como «necesita a Manuel», avisa (ver «Avisos») y pausa la ejecución. | ninguna (se reanuda desde la ficha) |
| **Fin** | Cierra la ejecución. | — |

El bloque Mensaje con botón de respuesta es el que abre la ventana de 24 h tras el comentario; el
primer bloque después del disparador debe ser un Mensaje (Meta solo admite texto/plantilla en la
respuesta privada). El editor lo exige.

### El bloque de IA

OpenReply hace `POST` a la URL de webhook de n8n configurada en el bloque, firmada con HMAC
(secreto por espacio de trabajo), y espera respuesta síncrona (tiempo máximo: 20 s).

Petición:
```json
{
  "runId": "…", "blockId": "…", "mode": "decide" | "write",
  "instructions": "las reglas de este bloque, escritas por Manuel",
  "branches": ["viable", "no_viable", "otra_pregunta"],
  "campaign": { "name": "…", "goal": "…", "postUrl": "…", "keyword": "…" },
  "lead": { "username": "…", "fields": { "sector": "reformas", … } },
  "conversation": [ { "from": "lead" | "bot", "text": "…", "at": "…" } ]
}
```
Respuesta:
```json
{ "branch": "viable", "fields": { "sector": "…", "situacion": "…" }, "message": "solo en modo redactar" }
```

Reglas que hace cumplir OpenReply (no n8n, para que no dependa de cómo esté montado el flujo de n8n):
- `branch` debe ser una de las ramas del bloque; si no, sale por «error».
- En modo **decidir**, `message` se ignora siempre.
- En modo **redactar**, `message` tiene un máximo de longitud (configurable, por defecto 400
  caracteres), no puede contener URLs ni importes de dinero (filtro de cifras con €/euros/$) y se envía
  como texto sin botones. Si no pasa el filtro, no se envía y sale por «error».
- Cualquier error, tiempo agotado o respuesta inválida → rama «error» (en el lienzo, normalmente a
  «Avisar a Manuel» o al recurso).
- Todo lo enviado y recibido queda en la conversación de la ficha.

**Espera tras redactar** (decisión del diseñador): en modo redactar, tras enviar su mensaje el bloque
espera la respuesta de la persona (tiempo máximo configurable, < 24 h) y entonces vuelve a llamar a n8n
con la conversación ampliada, hasta que n8n devuelva una rama de salida. Límite de turnos por bloque
(por defecto 4); al agotarlo sale por «sin respuesta». Salidas fijas además de las ramas: «sin respuesta»
y «error». Así la cualificación abierta es un solo bloque en el lienzo, sin bucles dibujados.

La plantilla de flujo de n8n (prompt base con las reglas «no inventes, no prometas, no des precios; si no
sabes, di que lo verá Manuel») se entrega como JSON importable junto al código.

### Motor

- **Versiones:** el flujo se guarda como JSON (nodos + aristas) en `FlowVersion`, inmutable. Publicar
  cambios crea una versión nueva; la campaña apunta a la versión activa. Cada ejecución queda fijada a
  la versión con la que empezó.
- **Ejecución (`FlowRun`)**: una por persona y campaña. Estado: bloque actual, esperando (respuesta /
  temporizador / nada), última vez que la persona escribió (para la ventana de 24 h), estado
  (`ACTIVE`, `WAITING`, `DONE`, `FAILED`).
- **Pasos:** cada avance es un trabajo BullMQ con id determinista (`run:<id>:step:<n>`) para que un
  reintento no envíe dos veces. Los envíos pasan por el mismo control de ritmo y cola de diferidos.
- **Respuestas de la persona** (decisiones del diseñador): al llegar un DM o un toque de botón, si la
  persona tiene una ejecución **esperando respuesta** (Pregunta, IA redactando, Mensaje con botones de
  respuesta) en esa cuenta, el mensaje va a esa ejecución y **no** se comprueban palabras clave. Las
  ejecuciones en un temporizador (Esperar) no capturan mensajes: el DM sigue el camino normal y solo
  actualiza la última actividad (ventana de 24 h). Texto libre mientras se espera un toque de botón →
  salida «otra respuesta» del bloque si está conectada; si no, se guarda en la conversación y se sigue
  esperando. Si no tiene ninguna, sigue el disparo por palabra clave de siempre.
- **Una ejecución activa por persona y cuenta:** si alguien con una ejecución activa dispara otra
  campaña (comenta en otro reel), la nueva empieza y la anterior se cierra como «sustituida».
- **Esperas:** trabajos retrasados de BullMQ. Antes de cada envío se comprueba la ventana de 24 h.
- **Repetir comentario** (decisión del diseñador): mientras la ejecución de esa campaña está activa,
  un comentario nuevo de la misma persona no la reinicia (sí lleva su respuesta pública). Cuando ya
  terminó, un comentario nuevo empieza una ejecución nueva, como hoy un comentario nuevo vuelve a recibir
  el DM. En la fase 1 (conversión) el comportamiento es exactamente el de hoy, deduplicado por comentario.
- **Registro:** cada envío sigue escribiendo `DmLog` (con `automationId`, estado y error), para que la
  pantalla de registros, los informes y la lectura de la oficina sigan funcionando.

### Tope de gasto de IA (decisión de Manuel)

- Proveedor: **OpenAI, desde n8n**. La plantilla de n8n usa `gpt-6-luna` para el modo decidir y
  `gpt-6.1-terra` para el modo redactar (se cambia en n8n sin tocar OpenReply). Estimación con 5.000
  comentarios/mes: ~20 $/mes realista, ~45 $/mes en el peor caso.
- La respuesta de n8n incluye `usage: { "costUsd": 0.0012 }` (la plantilla lo calcula con los tokens que
  devuelve OpenAI y una tabla de precios en el propio flujo). OpenReply suma el coste por espacio de
  trabajo y mes natural (`AiUsage`: mes, llamadas, coste).
- **Tope mensual** en dólares por espacio de trabajo (ajustes; por defecto 50 $) y, como red por si n8n
  no informa del coste, un **máximo de llamadas al mes** (por defecto 30.000).
- Con el tope alcanzado, OpenReply **no llama a n8n**: el bloque de IA sale por «error» (en las
  plantillas, recurso prometido o Avisar a Manuel) y se avisa una vez por el webhook de avisos.
  Al 80 % del tope, un aviso previo.
- Segunda capa, fuera del código: límite de gasto del proyecto en el panel de OpenAI.

### El recurso prometido (decisión de Manuel)

Cada flujo puede marcar un **recurso prometido** (el enlace que el vídeo promete). El motor, no el
dibujo, garantiza que quien lo pidió lo recibe:

- **Viable en un vídeo de llamada:** recibe primero el enlace de la llamada y **después** el recurso.
  La plantilla «Cualificar y luego llamada o recurso» lo dibuja así.
- **Deja de contestar:** si la ejecución está esperando y el recurso prometido no se ha enviado, el
  motor lo envía solo antes de que cierre la ventana de 24 h (a las 23 h de su último mensaje) y la
  ejecución termina como «abandonada».
- **Pide el recurso** («pásame la guía», o vuelve a escribir la palabra clave) en mitad de la
  cualificación: se le envía en ese momento y el flujo sigue donde estaba. Detección: la palabra clave
  de la campaña la comprueba el motor; la petición con otras palabras la detecta el bloque de IA, que
  siempre tiene una salida implícita «pide el recurso» que el motor gestiona así.
- El recurso prometido no se envía dos veces en la misma ejecución.

### Cuando entra Manuel (decisión de Manuel)

- Si Manuel escribe a mano a alguien con una ejecución activa (mensaje eco del webhook que no salió de
  OpenReply: se distingue por los `mid` que guarda el motor), la ejecución se **pausa** y no envía nada
  más, tampoco el recurso de rescate. Se reactiva desde la ficha del lead.
- El bloque **Avisar a Manuel** también pausa la ejecución en vez de seguir.

### Fichas de lead

`Lead` (por cuenta de Instagram y persona): usuario, nombre, campos (`jsonb`: sector, situación, lo que
rellene la IA o las preguntas), campaña y vídeo de origen, resultado de la cualificación (`viable` /
`no_viable` / sin decidir), si necesita a Manuel, bloque donde se quedó, conversación.
Decisión del diseñador: la ficha es **común a todas las campañas** de la cuenta; los campos se fusionan
(lo nuevo pisa a lo viejo) y n8n los recibe todos, así que puede saltarse lo ya preguntado. El resultado
de cualificación y el bloque donde se quedó se guardan **por ejecución**; la ficha muestra el último. Página «Leads» en
el panel con filtros por campaña y resultado, y exportación CSV (ya existe utilidad CSV).

### Avisos

«Avisar a Manuel» marca la ficha y dispara un webhook de salida opcional (otra URL de n8n) con la ficha,
para que Manuel decida en n8n cómo le llega (Telegram, correo). No se construye un canal propio.

### Audios

Biblioteca por espacio de trabajo: subir archivo (mp3/m4a/aac/wav, hasta el límite de Meta de 25 MB),
nombre y transcripción opcional (la IA la recibe en la conversación como «[audio: …]»). Se guardan en
disco del servidor y se sirven por URL pública firmada para que Meta los descargue.

### Conversión de las campañas actuales

Cada `Automation` actual se convierte en un flujo equivalente:
Disparador (palabras, post, siguiente reel, DM, respuesta pública) → [Mensaje de apertura con botón,
si estaba activo] → [Seguir la cuenta, si estaba activo] → Mensaje con los enlaces (`dmMessage`,
botones) → [Esperar `followUpDelayMinutes` → Mensaje de seguimiento, si estaba activo] → Fin.
Las columnas de configuración del mensaje se mantienen (solo lectura) hasta que la fase 1 esté probada
en producción; se borran en una migración posterior. Decisión del diseñador: las columnas que lee la
oficina (`name`, `goal`, `keywords`, `postUrl`, `postId`, `pendingNextReel`, `matchAnyPost`, `isActive`,
`instagramAccountId`) **se quedan para siempre** como copia del disparador, sincronizadas al publicar
cada versión del flujo (también las usan el cron `attach-next-reel` y la búsqueda de campañas por post).
Las tablas `DmLog`, `TrackedLink` y `LinkClick` siguen igual.

### Lienzo

React Flow (`@xyflow/react`). Panel lateral para editar el bloque seleccionado, vista previa tipo móvil
del recorrido, validación antes de publicar (bloques sin salida conectada, primer bloque no válido,
IA sin ramas conectadas, URL de n8n vacía). Plantillas de flujo: «Recurso y luego cualificar» y
«Cualificar y luego llamada o recurso», más las plantillas actuales convertidas.

### Fases (cada una se despliega sola)

1. **Motor + conversión, sin lienzo.** Las campañas se convierten a flujos y las recorre el motor; el
   formulario actual sigue siendo el editor (guarda en el formato viejo y se reconvierte). Criterio: en
   producción, mismos envíos que antes.
2. **Lienzo** con los bloques que ya existen (Mensaje, Seguir la cuenta, Esperar, Recurso, Fin). Sustituye
   al formulario.
3. **Bloques nuevos:** Pregunta, Condición, Audio (+ biblioteca), IA (n8n), Reserva, Avisar a Manuel,
   recurso prometido, pausa al escribir Manuel, tope de gasto de IA, fichas de lead y página Leads, plantillas de cualificación y plantilla de n8n.

### Pruebas

Solo lo crítico, como en opsmind-office: que un paso reintentado no envíe dos veces, que no se envíe
fuera de la ventana de 24 h, que la conversión de una campaña produce los mismos envíos que el formulario
(todas las combinaciones de opciones actuales), que la salida de la IA fuera de reglas no se envía, que la
firma del webhook se comprueba, que el recurso prometido llega a quien abandona o lo pide y nunca dos
veces, que el bot no envía nada tras escribir Manuel, que con el tope de gasto alcanzado no se llama a n8n, y que un DM de alguien con un flujo en espera no dispara otra campaña.
Los tests actuales de `dm-worker` se adaptan, no se duplican.

## Lo que queda para quien lo construya

- Esquema exacto de Prisma (`Flow`, `FlowVersion`, `FlowRun`, `Lead`, `AudioAsset`) y nombres.
- Formato JSON del grafo, siempre que se pueda crear desde fuera (proyecto 3).
- Cómo partir `dm-worker.ts` (1.500 líneas) en envíos reutilizables + motor.
- Detalles de interfaz del lienzo y de la página Leads.
