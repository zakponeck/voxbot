# VoxBot — Desarrollado por zakponeck

Bot de Discord para transcribir y traducir voz con Groq y respaldos gratuitos.

Entra a tu canal de voz, escucha a cada persona, transcribe con Whisper (Groq) y publica la traducción en el canal de texto donde usaste `/join`.

## Comandos

- `/join` — entra a tu canal de voz y empieza a traducir
- `/idioma <idioma>` — cambia el idioma destino general (ej. `español`, `English`, `polski`)
- `/mi-idioma <idioma>` — guarda TU idioma personal (funciona en el servidor y en DM con el bot)
- `/voz <on|off>` — activa o apaga que el bot hable las traducciones en voz
- `/leave` — detiene y sale
- `/estado` — muestra si estoy en voz, el idioma general, tu idioma personal, líneas traducidas y keys de Groq

## Idioma por persona

Idiomas: español, inglés, polaco, rumano y turco.

Cada usuario puede elegir su idioma de dos formas:

1. Con el comando `/mi-idioma <idioma>` (en el servidor o en DM con VoxBot).
2. Mandándole un DM a VoxBot con solo el nombre del idioma, por ejemplo `inglés` o `polaco`. También acepta el nombre en inglés (`english`, `polish`) o sin acentos (`ingles`). Para quitarlo, mándale `quitar` por DM.

VoxBot guarda ese idioma en memoria por ID de usuario (se pierde si el bot se reinicia). Cuando está en un canal de voz, además de publicar la traducción en el canal con el idioma general (`/idioma`), envía por DM a cada persona que esté en ese canal de voz y tenga idioma personal configurado su traducción en SU idioma. Si el idioma personal es igual al general, no envía duplicado. Esto no corta la sesión ni cambia el idioma general; si un DM falla (por ejemplo, porque la persona tiene los DM cerrados), la sesión y la traducción general siguen funcionando.

## Cómo probarlo

1. En el servidor, pon el idioma general con `/idioma español` y entra a voz con `/join`.
2. Otra persona (o tú, en otra cuenta) configura su idioma personal con `/mi-idioma inglés` o mandándole un DM a VoxBot con el texto `inglés`.
3. Habla en el canal de voz: en el canal de texto debe aparecer la traducción en español y esa persona debe recibir por DM la misma frase en inglés.
4. Comprueba tu idioma con `/estado` y quítalo con un DM con el texto `quitar`.
5. Si tu idioma personal es `español` (igual al general), no debes recibir DM duplicado.

## Configuración (todo gratis)

1. **Token de Discord:** https://discord.com/developers/applications → New Application → Bot → Reset Token.
   - OAuth2 → URL Generator: marca `bot` + `applications.commands` y los permisos View Channels, Send Messages, Embed Links, Attach Files, Connect y Speak.
2. **API key de Groq** (nivel gratis): https://console.groq.com/keys
3. Variables de entorno (o `.env`, copiando `.env.example`): `DISCORD_TOKEN` y `GROQ_API_KEY`.
4. **Para `/voz` (Azure Speech):** `AZURE_SPEECH_KEY` y `AZURE_SPEECH_REGION`.

**Respaldo de keys de Groq:** puedes definir `GROQ_API_KEYS` con varias keys separadas por coma, como respaldo; si una key recibe 429 o 401, el bot la pausa (el tiempo que pida Groq, o 1 hora si es inválida) y prueba la siguiente. Las keys de una misma cuenta comparten límite. Si solo hay una key, también funciona `GROQ_API_KEY`. Al arrancar, el bot prueba cada key contra la API de Groq y anota en los registros solo su número y estado (`Groq keys estado: #0 OK, #1 OK, ...`; 401 = inválida), y cada pausa anota también el número de key y el modelo. Nunca se registran valores de keys. Los modelos LLM también rotan en `translate()`: ante 429 o 404 de Groq se prueba el siguiente modelo en orden — `openai/gpt-oss-20b`, `openai/gpt-oss-120b` y `qwen/qwen3.8-27b` — sin salirse de voz ni cortar la sesión; solo la frase en curso puede tardar unos segundos más.

## Correr local

Requiere Node 22.12 o superior.

```
npm install
node index.js
```

## Desplegar en Render (gratis)

1. Sube esta carpeta a un repo de GitHub.
2. Render → New → **Web Service** → conecta el repo → Runtime **Docker**.
3. En *Environment* agrega `DISCORD_TOKEN` y `GROQ_API_KEY`.
4. Monitor de UptimeRobot apuntando a la URL del servicio (responde "ok" en `/`) para que no se duerma.

## Notas

- Discord exige cifrado DAVE en voz. Por eso este bot usa discord.js con `@discordjs/voice` y `@snazzah/davey`; py-cord (Python) aún no se conecta a voz.
- Ignora silencios y ruido bajo para no inventar texto.
- Si Groq se satura, el bot desborda a OVHcloud AI Endpoints anónimo (sin cuenta ni llave; 2 peticiones/minuto por IP y modelo, con cubeta local por modelo): Whisper turbo/v3 para transcribir y Llama 3.3 70B, GPT-OSS 120B/20B, Qwen3.8/Qwen3.6 y Mistral Small para traducir, rotando modelos.
- Respaldos de voz con crédito gratis (opcionales; sin su variable en Render se saltan solos y ninguna llave va en código ni chat): Cloudflare Workers AI (`CLOUDFLARE_ACCOUNT_ID` + `CLOUDFLARE_API_TOKEN`, cuota diaria gratis), Deepgram (`DEEPGRAM_API_KEY`, crédito gratis sin tarjeta), AssemblyAI (`ASSEMBLYAI_API_KEY`), Speechmatics (`SPEECHMATICS_API_KEY`; `SPEECHMATICS_API_URL` solo si la cuenta usa otra región) y Gladia (`GLADIA_API_KEY`). Todas aceptan varias llaves separadas por coma (`..._API_KEYS`) y rotan en cada uso; 401/403 pausa esa llave 1 h, 402 la pausa 24 h y 429 respeta `retry-after`. Orden tras Groq/OVH: Cloudflare, Deepgram, AssemblyAI, Speechmatics, Gladia, para conservar los créditos.
- Respaldos de traducción tras OVH: Azure Translator F0 (`AZURE_TRANSLATOR_KEY` + `AZURE_TRANSLATOR_REGION`), Z.AI GLM Flash gratis (`ZAI_API_KEY`, rota `glm-4.7-flash`/`glm-4.5-flash`), MyMemory anónimo (5,000 caracteres/día por IP) y Pollinations Classic anónimo (1 respuesta cada 45 s, 100/día por IP). `/estado` muestra cuántas llaves de respaldo de voz hay cargadas, nunca sus valores.
- Latencia típica: 2–4 s después de que alguien termina de hablar.
- Reconexión automática de voz: si la conexión se cae, el bot reintenta volver solo al mismo canal (2s, 5s, 10s, 20s, 30s; hasta 5 intentos) conservando la sesión —canal de texto, idioma, voz on/off, transcripción, hora de inicio y líneas—; con /leave no reconecta. Si agota los intentos, borra la sesión y avisa en el canal de texto.
