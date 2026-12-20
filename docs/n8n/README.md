# Plantilla de n8n para el bloque de IA

`openreply-ai-template.json` es el flujo de n8n al que llama el bloque «AI (n8n)» de OpenReply.
Recibe la petición firmada, comprueba la firma, pregunta a OpenAI y devuelve la rama, los datos y el mensaje, junto con lo que ha costado la llamada.

```
Webhook → Preparar firma → HMAC → Verificar firma → ¿Firma válida?
    sí → Preparar petición → OpenAI → Calcular coste → ¿Respuesta válida?
             sí → Responder (200)
             no → Responder error (502)
    no → Responder 401   (nunca llega a OpenAI)
```

## 1. Importar

En n8n: **Workflows → ⋯ → Import from file** y elige `openreply-ai-template.json`.

## 2. Credencial de OpenAI

Abre el nodo **OpenAI** (es una petición HTTP a `api.openai.com`) y, en *Credential for OpenAI*, elige o crea tu credencial de OpenAI. La clave nunca va en el archivo.

## 3. Secreto de firma

1. En OpenReply abre **Settings → «AI blocks (n8n)»** y pulsa **Generate secret**. El secreto se muestra **una sola vez**: cópialo en ese momento. Si lo pierdes, pulsa **Rotate secret** y vuelve a pegar el nuevo en n8n (el anterior deja de valer).
2. En n8n crea una credencial de tipo **Crypto** y pega el secreto en el campo **Hmac Secret**.
3. Abre el nodo **HMAC** y elígela en *Credential for Crypto*.

Así el secreto no está en el archivo ni en una variable de entorno. No hace falta tocar ningún ajuste de n8n: la plantilla no usa `$env` ni el módulo `crypto` dentro de los nodos Code (que n8n puede bloquear con `N8N_BLOCK_ENV_ACCESS_IN_NODE` o `NODE_FUNCTION_ALLOW_BUILTIN`). El HMAC lo calcula el nodo Crypto y el nodo Code solo compara.

## 4. Activar y copiar la URL

1. Guarda y pulsa **Publish** (en n8n 2.x ya no hay interruptor *Active*; sin publicar solo funciona la URL de prueba).
2. Abre el nodo **Webhook OpenReply** y copia la **Production URL** (acaba en `/webhook/openreply-ai`, no la de `webhook-test`).
3. Pégala en el bloque de IA del lienzo de OpenReply. Tiene que ser una URL **https pública**: OpenReply rechaza `localhost` y las direcciones privadas o internas.

## 5. Probar

- Con el flujo activo, lanza una ejecución real desde OpenReply (una campaña de prueba desde otra cuenta de Instagram) y mira *Executions* en n8n.
- Una petición sin firma, con firma incorrecta o de hace más de 5 minutos debe responder **401** y no aparecer en el panel de uso de OpenAI.
- Si algo falla, OpenReply lo trata como rama «error» (ver «Errores» abajo).

## 6. Cambiar modelos y precios

- **Modelos**: nodo **Preparar petición**, arriba del todo, constante `MODELS` (`decide` y `write`). Ahora: `gpt-6-luna` y `gpt-6.1-terra`.
- **Precios**: nodo **Calcular coste**, arriba del todo, tabla `PRICES` (dólares por millón de tokens: entrada / entrada en caché / salida). Compruébalos contra los precios actuales de OpenAI; si cambias de modelo, añade su línea. Un modelo que no esté en la tabla se cobra al precio más caro, para que el tope de OpenReply no se quede corto.
- **Reglas del asistente** (no inventar, no prometer, no precios ni enlaces, tono, 400 caracteres): nodo **Preparar petición**, texto `systemPrompt`.

## 7. Límite de gasto en OpenAI

Además del tope de OpenReply, pon uno en OpenAI: en el panel de OpenAI, tu proyecto → **Limits** → límite de presupuesto mensual (y aviso por correo al 80 %). Es la segunda capa por si algo falla en el flujo.

## Detalles

- La firma es `sha256=<hex>` de `HMAC-SHA256(secreto, "<timestamp>.<cuerpo>")` con la marca de tiempo en segundos (`X-OpenReply-Timestamp`), igual que `lib/flows/notify.ts`.
- El cuerpo se firma tal cual llegó (opción *Raw Body* del Webhook), pero el nodo Crypto lo recibe como texto UTF-8. Con JSON válido es idéntico byte a byte; si llegase algo que no es UTF-8 válido, la firma no coincidiría y se rechaza (falla seguro).
- Probada en n8n 2.35.7 con OpenAI real (20/12/2026): contesta en 2,5-8 s y cada turno cuesta unos 0,001-0,003 $.

## Errores

Todo lo que OpenReply no puede usar sale como **HTTP 502** con `{"error": "<motivo>", "usage": {"costUsd": …}}` (el coste solo es > 0 si OpenAI llegó a contestar). Nunca se devuelve un 200 vacío ni un `branch: null` disfrazado:

- OpenAI da error (500, clave mala…) o tarda más de 15 s → 502 a los ~15 s como máximo (OpenReply espera 20 s).
- El modelo se niega, no contesta un objeto JSON, da una rama que no existe, o en modo redactar no da ni rama ni mensaje → 502.
- `branch: null` con `message` solo sale en modo redactar y significa «envía el mensaje y sigue hablando».
- `pide_recurso` es una rama válida además de las del bloque.
- Un cuerpo que ni siquiera es JSON lo rechaza el propio n8n con 422 antes de llegar al flujo (no llama a OpenAI; la respuesta de n8n incluye un `stacktrace`, no secretos).
