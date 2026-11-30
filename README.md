# VoxBot — Desarrollado por zakponeck

Bot de Discord para transcribir y traducir voz con Groq.

Entra a tu canal de voz, escucha a cada persona, transcribe con Whisper (Groq) y publica la traducción en el canal de texto donde usaste `/join`.

## Comandos
- `/join` — entra a tu canal de voz y empieza a traducir
- `/idioma <idioma>` — cambia el idioma destino (ej. `español`, `English`, `français`)
- `/leave` — detiene y sale

## Configuración (todo gratis)
1. **Token de Discord:** https://discord.com/developers/applications → New Application → Bot → Reset Token.
   - OAuth2 → URL Generator: marca `bot` + `applications.commands` y los permisos View Channels, Send Messages, Connect y Speak.
2. **API key de Groq** (nivel gratis): https://console.groq.com/keys
3. Variables de entorno (o `.env`, copiando `.env.example`): `DISCORD_TOKEN` y `GROQ_API_KEY`.

**Respaldo de keys de Groq:** puedes definir `GROQ_API_KEYS` con varias keys separadas por coma, como respaldo; si una key se bloquea (429 o 401), el bot prueba la siguiente. Si solo hay una key, también funciona `GROQ_API_KEY`. Los modelos LLM también rotan en `translate()`: ante 429 o 404 de Groq se prueba el siguiente modelo en orden — `openai/gpt-oss-20b`, `openai/gpt-oss-120b` y `qwen/qwen3.8-27b` — sin salirse de voz ni cortar la sesión; solo la frase en curso puede tardar unos segundos más.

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
- Si te pasas del límite gratis de Groq verás errores 429 en los logs; el bot sigue vivo.
- Latencia típica: 2–4 s después de que alguien termina de hablar.

- Reconexión automática de voz: si la conexión se cae, el bot reintenta volver solo al mismo canal (2s, 5s, 10s, 20s, 30s; hasta 5 intentos) conservando la sesión —canal de texto, idioma, voz on/off, transcripción, hora de inicio y líneas—; con /leave no reconecta. Si agota los intentos, borra la sesión y avisa en el canal de texto.
