// VoxBot: traduce voz a texto en tiempo real en canales de voz de Discord.
// Flujo: voz -> Groq Whisper -> Groq LLM -> canal de texto + Azure Speech (voz).
// Respaldos gratis si Groq se satura: OVH anónimo (Whisper/Llama y otros),
// Cloudflare/Deepgram/AssemblyAI/Speechmatics/Gladia y luego Mistral/Cohere/
// Rime/Azure Speech/Cartesia/Google para voz si sus llaves
// están en Render, y Azure Translator/Z.AI/MyMemory/Pollinations para traducción.
// Ninguna llave va en el código ni en chat: solo variables de entorno de Render.
import 'dotenv/config';
import http from 'node:http';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import {
  Client,
  Events,
  GatewayIntentBits,
  InteractionContextType,
  Partials,
  SlashCommandBuilder,
  AttachmentBuilder, EmbedBuilder,
} from 'discord.js';
import {
  joinVoiceChannel,
  getVoiceConnection,
  entersState,
  VoiceConnectionStatus,
  EndBehaviorType,
  createAudioPlayer,
  createAudioResource,
  AudioPlayerStatus,
} from '@discordjs/voice';
import prism from 'prism-media';
import { transcribeExtra } from './stt-fallbacks.js';

const TOKEN = process.env.DISCORD_TOKEN;
const GROQ_KEYS = (process.env.GROQ_API_KEYS || process.env.GROQ_API_KEY || '').split(',').map((s) => s.trim()).filter(Boolean);
if (!TOKEN || !GROQ_KEYS.length) {
  console.error('Faltan DISCORD_TOKEN o GROQ_API_KEY en las variables de entorno.');
  process.exit(1);
}
console.log(`Groq: ${GROQ_KEYS.length} key(s) cargadas como respaldo.`);
// Revisión de validez de cada key al arrancar: prueba GET /models con cada una y
// anota solo el índice y el código (200 = válida, 401 = inválida). Nunca valores.
(async () => {
  const estados = [];
  for (let i = 0; i < GROQ_KEYS.length; i++) {
    try {
      const c = new AbortController();
      const t = setTimeout(() => c.abort(), 10000);
      const r = await fetch('https://api.groq.com/openai/v1/models', { headers: { Authorization: `Bearer ${GROQ_KEYS[i]}` }, signal: c.signal });
      clearTimeout(t);
      estados.push(`#${i} ${r.status === 200 ? 'OK' : r.status}`);
    } catch (e) { estados.push(`#${i} error`); }
  }
  console.log(`Groq keys estado: ${estados.join(', ')}`);
})();
let keyIndex = 0;
const blockedUntil = new Map(); // "key:modelo" -> hora (ms) hasta la que no se usa
// Groq limita cada modelo por separado: un 429 en el LLM no debe frenar la transcripción.
// Ojo: las keys de una misma cuenta comparten límite.
async function groqRequest(model, makeRequest) {
  let lastError;
  const first = keyIndex;
  for (let i = 0; i < GROQ_KEYS.length; i++) {
    const idx = (first + i) % GROQ_KEYS.length;
    const slot = `${idx}:${model}`;
    if (Date.now() < Math.max(blockedUntil.get(slot) || 0, blockedUntil.get(`${idx}:*`) || 0)) continue;
    try {
      const r = await makeRequest(GROQ_KEYS[idx]);
      // Round-robin real: reparte peticiones entre organizaciones en vez de
      // quemar una key hasta que devuelva 429.
      if (r.status !== 429 && r.status !== 401) { keyIndex = (idx + 1) % GROQ_KEYS.length; return r; }
      // 429: esperar lo que pida Groq (60 s si no lo dice), solo este modelo.
      // 401: key inválida para todo, 1 hora.
      const seconds = r.status === 401 ? 3600 : Number(r.headers.get('retry-after')) || 60;
      blockedUntil.set(r.status === 401 ? `${idx}:*` : slot, Date.now() + seconds * 1000);
      console.error(`Groq: key #${idx} en pausa ${seconds}s para ${model} (${r.status})`);
      lastError = new Error(`Groq ${r.status}: ${await r.text()}`);
    } catch (e) {
      lastError = e; // fallo de red o tiempo agotado: probar otra key sin bloquear esta
    }
  }
  throw lastError || new Error(`Groq 429: todas las keys están en pausa para ${model}`);
}

// Cada modelo Whisper tiene su propia cuota por organización: si turbo
// devuelve 429 en todas las keys, whisper-large-v3 es un segundo cupo.
const STT_MODELS = [...new Set([process.env.STT_MODEL || 'whisper-large-v3-turbo', 'whisper-large-v3'])];
const LLM_MODELS = [...new Set([process.env.LLM_MODEL || 'openai/gpt-oss-20b', 'openai/gpt-oss-120b', 'qwen/qwen3.8-27b', 'openai/gpt-oss-safeguard-20b'])]; // Rotación de modelos LLM, en orden: ante 429 o 404 de Groq, translate() prueba el siguiente modelo con las mismas keys.
// Rotación de modelos en cada petición (además de rotar keys): reparte la cuota
// gratuita por modelo antes de llegar a 429, en vez de quemar siempre el primero.
// safeguard-20b queda siempre al final: es de moderación y solo 3 RPM, último respaldo.
let sttModelIndex = 0;
let llmModelIndex = 0;
const rotateModels = (models, start) => models.map((_, i) => models[(start + i) % models.length]);
const llmRotation = () => [...rotateModels(LLM_MODELS.slice(0, -1), llmModelIndex++), LLM_MODELS[LLM_MODELS.length - 1]];

// OVHcloud AI Endpoints anónimo: sin cuenta, sin llave y sin tarjeta.
// Límite publicado: 2 peticiones/minuto por IP y por modelo. Se usa solo como
// desbordamiento tras Groq y con cubeta local por modelo para no quemar reintentos.
const OVH = 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1';
const OVH_STT_MODELS = ['whisper-large-v3-turbo', 'whisper-large-v3'];
const OVH_LLM_MODELS = ['Meta-Llama-3_3-70B-Instruct', 'gpt-oss-120b', 'Qwen3.8-27B', 'gpt-oss-20b', 'Qwen3.6-27B', 'Mistral-Small-3.2-24B-Instruct-2506'];
let ovhSttIndex = 0;
let ovhLlmIndex = 0;
const ovhCalls = new Map(); // modelo -> marcas de tiempo de la última ventana de 60 s
const ovhBlockedUntil = new Map();
function reserveOvh(model) {
  const now = Date.now();
  if (now < (ovhBlockedUntil.get(model) || 0)) return false;
  const recent = (ovhCalls.get(model) || []).filter((t) => now - t < 60000);
  if (recent.length >= 2) { ovhCalls.set(model, recent); return false; }
  recent.push(now);
  ovhCalls.set(model, recent);
  return true;
}
function noteOvhFailure(model, response) {
  if (response?.status === 429) {
    const seconds = Number(response.headers.get('retry-after')) || 60;
    ovhBlockedUntil.set(model, Date.now() + seconds * 1000);
    console.error(`[OVH] ${model} en pausa ${seconds}s (429)`);
  }
}

// ---------- respaldos gratis con llave en Render (opcionales) ----------
// Todas las variables aceptan varias llaves separadas por coma para rotarlas.
// Sin la variable, el proveedor se salta solo; nunca se pide tarjeta en código.
const envList = (...names) => [...new Set(names.flatMap((n) => (process.env[n] || '').split(',')).map((v) => v.trim()).filter(Boolean))];
const DEEPGRAM_KEYS = envList('DEEPGRAM_API_KEYS', 'DEEPGRAM_API_KEY');
const ASSEMBLYAI_KEYS = envList('ASSEMBLYAI_API_KEYS', 'ASSEMBLYAI_API_KEY');
const SPEECHMATICS_KEYS = envList('SPEECHMATICS_API_KEYS', 'SPEECHMATICS_API_KEY');
const GLADIA_KEYS = envList('GLADIA_API_KEYS', 'GLADIA_API_KEY');
const ZAI_KEYS = envList('ZAI_API_KEYS', 'ZAI_API_KEY');
const AZURE_TRANSLATOR_KEYS = envList('AZURE_TRANSLATOR_KEYS', 'AZURE_TRANSLATOR_KEY');
const AZURE_TRANSLATOR_REGION = (process.env.AZURE_TRANSLATOR_REGION || process.env.AZURE_SPEECH_REGION || '').trim();
const CLOUDFLARE_ACCOUNTS = envList('CLOUDFLARE_ACCOUNT_IDS', 'CLOUDFLARE_ACCOUNT_ID');
const CLOUDFLARE_TOKENS = envList('CLOUDFLARE_API_TOKENS', 'CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_WORKERS_AI_TOKEN');
const CLOUDFLARE_PAIRS = CLOUDFLARE_TOKENS.map((token, i) => ({ token, account: CLOUDFLARE_ACCOUNTS[i] || CLOUDFLARE_ACCOUNTS[0] || '' })).filter((x) => x.account);
const SPEECHMATICS_URL = (process.env.SPEECHMATICS_API_URL || 'https://asr.api.speechmatics.com/v2').replace(/\/$/, '');
for (const [name, keys] of [['Deepgram', DEEPGRAM_KEYS], ['Cloudflare', CLOUDFLARE_PAIRS], ['AssemblyAI', ASSEMBLYAI_KEYS], ['Speechmatics', SPEECHMATICS_KEYS], ['Gladia', GLADIA_KEYS], ['Azure Translator', AZURE_TRANSLATOR_KEYS], ['Z.AI', ZAI_KEYS]]) {
  if (keys.length) console.log(`${name}: ${keys.length} llave(s) de respaldo cargadas.`);
}
const providerIndex = new Map();
const providerBlockedUntil = new Map();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
class ProviderError extends Error {
  constructor(provider, status, detail = '') {
    super(`${provider} ${status}${detail ? `: ${String(detail).slice(0, 200)}` : ''}`);
    this.status = status;
    this.retryAfter = 0;
  }
}
async function providerJson(provider, response) {
  const text = await response.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  if (!response.ok) {
    const error = new ProviderError(provider, response.status, json?.error?.message || json?.message || json?.detail || text);
    error.retryAfter = Number(response.headers.get('retry-after')) || 0;
    throw error;
  }
  return json;
}
// Rota llaves en cada uso. 401/403 pausa esa llave 1 h, 402 (crédito agotado)
// 24 h y 429 lo que pida el proveedor (1 h si no lo dice). Otros errores
// prueban la siguiente llave sin pausarla.
async function withKeyPool(provider, keys, fn) {
  if (!keys.length) throw new Error(`${provider}: sin llave configurada`);
  let lastError;
  const first = providerIndex.get(provider) || 0;
  for (let i = 0; i < keys.length; i++) {
    const idx = (first + i) % keys.length;
    const slot = `${provider}:${idx}`;
    if (Date.now() < (providerBlockedUntil.get(slot) || 0)) continue;
    try {
      const out = await fn(keys[idx], idx);
      providerIndex.set(provider, (idx + 1) % keys.length);
      return out;
    } catch (e) {
      lastError = e;
      const status = e.status || 0;
      if ([401, 402, 403, 429].includes(status)) {
        const seconds = status === 402 ? 86400 : status === 429 ? (e.retryAfter || 3600) : 3600;
        providerBlockedUntil.set(slot, Date.now() + seconds * 1000);
        console.error(`[${provider}] llave #${idx} en pausa ${seconds}s (${status})`);
      }
      if (e.noRotate) break; // trabajo ya creado: no duplicarlo con otra llave
    }
  }
  throw lastError || new Error(`${provider}: todas las llaves están en pausa`);
}

const DEFAULT_TARGET = process.env.DEFAULT_TARGET || 'español';
// Canal de texto fijo para la transcripción/traducciones (p. ej. #bot-commands).
// Si está configurado, /join manda todo ahí sin importar desde qué canal se invoque.
// Si está vacío, se usa el canal donde se corre /join (comportamiento anterior).
const TRANSCRIPT_CHANNEL_ID = (process.env.TRANSCRIPT_CHANNEL_ID || '').trim();
if (TRANSCRIPT_CHANNEL_ID) console.log(`Canal de transcripción configurado: ${TRANSCRIPT_CHANNEL_ID}`);
const EDGE_TTS_VOICES = { espanol: 'es-MX-DaliaNeural', es: 'es-MX-DaliaNeural', ingles: 'en-US-AriaNeural', en: 'en-US-AriaNeural', polaco: 'pl-PL-ZofiaNeural', pl: 'pl-PL-ZofiaNeural', turco: 'tr-TR-EmelNeural', tr: 'tr-TR-EmelNeural', rumano: 'ro-RO-AlinaNeural', ro: 'ro-RO-AlinaNeural' }; const edgeVoiceForSession = (session) => { const lang = String(targets.get(session?.textChannel?.guildId) || DEFAULT_TARGET || 'espanol').toLowerCase().normalize('NFD').replace(/[^a-z]/g, ''); return EDGE_TTS_VOICES[lang] || 'es-MX-DaliaNeural'; };
const AZURE_SPEECH_KEY = process.env.AZURE_SPEECH_KEY || '';
const AZURE_SPEECH_REGION = process.env.AZURE_SPEECH_REGION || '';
const escapeXml = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
async function azureTtsMp3(text, voice) {
  const lang = voice.split('-').slice(0, 2).join('-');
  const ssml = `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${lang}"><voice name="${voice}">${escapeXml(text)}</voice></speak>`;
  const r = await fetch(`https://${AZURE_SPEECH_REGION}.tts.speech.microsoft.com/cognitiveservices/v1`, { method: 'POST', headers: { 'Ocp-Apim-Subscription-Key': AZURE_SPEECH_KEY, 'Content-Type': 'application/ssml+xml', 'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3', 'User-Agent': 'VoxBot' }, body: ssml, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`Azure Speech ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return Buffer.from(await r.arrayBuffer());
}
const LANG_COLORS = { 'español': 0xC60B1E, 'inglés': 0x00247D, 'polaco': 0xDC143C, 'turco': 0xE30A17, 'rumano': 0x002B7F };

const SILENCE_MS = 900;
const MIN_SECONDS = 0.6;
const MAX_SECONDS = 12;
const ENERGY_GATE = 350;
const MAX_BYTES = MAX_SECONDS * 48000 * 2 * 2; // PCM 48 kHz estéreo 16 bits

const GROQ = 'https://api.groq.com/openai/v1';
const targets = new Map(); // guildId -> idioma destino general
const personalTargets = new Map(); // userId -> idioma destino personal (en memoria; se pierde al reiniciar)
const sessions = new Map();
const joining = new Set(); // guildIds con un /join en curso, para no duplicar sesiones // guildId -> { textChannel, voiceChannel, voiceChannelId, adapterCreator, active:Set, onSpeak, transcript, startedAt, voiceOn, player, leaving, reconnecting }
// Auto-rejoin tras un reinicio del proceso (p. ej. si el decodificador Opus
// tumba el proceso): se guarda la sesión activa en disco al hacer /join y se
// borra al hacer /leave; al arrancar, si hay sesión guardada y el canal de voz
// sigue con gente, el bot vuelve a entrar solo. Sobrevive a un reinicio del
// proceso en la misma instancia; un redeploy (contenedor nuevo) lo pierde.
const SESSION_STATE_FILE = new URL('./session-state.json', import.meta.url);
function loadSessionStates() {
  try {
    const data = JSON.parse(fs.readFileSync(SESSION_STATE_FILE, 'utf-8'));
    if (data?.guildId) return { [data.guildId]: data }; // formato antiguo: una sola sesión
    return data && typeof data === 'object' ? data : {};
  } catch { return {}; }
}
function writeSessionStates(states) {
  try {
    if (Object.keys(states).length) fs.writeFileSync(SESSION_STATE_FILE, JSON.stringify(states));
    else fs.unlinkSync(SESSION_STATE_FILE);
  } catch (e) { console.error('No pude guardar la sesión:', e.message); }
}
function saveSessionState(session) {
  const states = loadSessionStates();
  states[session.textChannel.guildId] = { guildId: session.textChannel.guildId, voiceChannelId: session.voiceChannelId, textChannelId: session.textChannel.id };
  writeSessionStates(states);
}
function clearSessionState(guildId) {
  if (!guildId) { try { fs.unlinkSync(SESSION_STATE_FILE); } catch {} return; }
  const states = loadSessionStates();
  delete states[guildId];
  writeSessionStates(states);
}
// Reconexión automática de voz: esperas crecientes entre intentos (2s, 5s, 10s, 20s, 30s), hasta 5 intentos.
const RECONNECT_DELAYS_MS = [2000, 5000, 10000, 20000, 30000];

// ---------- idioma por persona ----------
// Cada usuario puede elegir su idioma con /mi-idioma o con un DM a VoxBot con el
// nombre del idioma. Se guarda en memoria por ID de usuario. No cambia el idioma
// general (/idioma) ni corta la sesión de voz. Si el idioma personal es igual al
// general, no se envía duplicado por DM.
const LANGUAGE_CHOICES = [
  { name: 'español', value: 'español' },
  { name: 'inglés', value: 'inglés' },
  { name: 'polaco', value: 'polaco' },
  { name: 'turco', value: 'turco' },
  { name: 'rumano', value: 'rumano' },
];
const LANGUAGE_ALIASES = {
  espanol: 'español', spanish: 'español', es: 'español',
  ingles: 'inglés', english: 'inglés', en: 'inglés',
  polaco: 'polaco', polish: 'polaco', pl: 'polaco',
  turco: 'turco', turkish: 'turco', tr: 'turco',
  rumano: 'rumano', romanian: 'rumano', ro: 'rumano',
};
function parsePersonalLanguage(input) {
  const key = (input || '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  return LANGUAGE_ALIASES[key] || null;
}

function normalizeLanguage(input) {
  return parsePersonalLanguage(input) || input.trim();
}

// ---------- audio ----------
function toMono16k(pcm) {
  const outFrames = Math.floor(pcm.length / 4 / 3);
  const out = Buffer.alloc(outFrames * 2);
  for (let i = 0; i < outFrames; i++) {
    const o = i * 3 * 4;
    out.writeInt16LE((pcm.readInt16LE(o) + pcm.readInt16LE(o + 2)) >> 1, i * 2);
  }
  return out;
}

function meanAbs(mono) {
  let sum = 0;
  let n = 0;
  for (let i = 0; i + 1 < mono.length; i += 100) {
    sum += Math.abs(mono.readInt16LE(i));
    n++;
  }
  return n ? sum / n : 0;
}

function wav(pcm) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write('WAVE', 8);
  h.write('fmt ', 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(16000, 24);
  h.writeUInt32LE(32000, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

// ---------- Groq y respaldos de voz ----------

async function transcribeDeepgram(mono) {
  return withKeyPool('Deepgram', DEEPGRAM_KEYS, async (key) => {
    const url = 'https://api.deepgram.com/v1/listen?model=nova-3-general&detect_language=true&smart_format=true&mip_opt_out=true';
    const r = await fetch(url, { method: 'POST', headers: { Authorization: `Token ${key}`, 'Content-Type': 'audio/wav' }, body: wav(mono), signal: AbortSignal.timeout(30000) });
    const j = await providerJson('Deepgram', r);
    const channel = j.results?.channels?.[0];
    const text = channel?.alternatives?.[0]?.transcript?.trim() || '';
    console.log('[STT] Respaldo Deepgram OK');
    return { text, lang: channel?.detected_language || '?' };
  });
}

let cloudflareModelIndex = 0;
async function transcribeCloudflare(mono) {
  const models = ['@cf/openai/whisper-large-v3-turbo', '@cf/openai/whisper'];
  const model = models[cloudflareModelIndex++ % models.length];
  return withKeyPool('Cloudflare', CLOUDFLARE_PAIRS, async ({ account, token }) => {
    const audio = wav(mono);
    const body = model.endsWith('turbo') ? { audio: audio.toString('base64') } : { audio: [...audio] };
    const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/ai/run/${model}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30000) });
    const j = await providerJson('Cloudflare', r);
    const result = j.result || j;
    const text = (result.text || result.transcription || '').trim();
    console.log(`[STT] Respaldo Cloudflare ${model} OK`);
    return { text, lang: result.transcription_info?.language || result.language || '?' };
  });
}

async function transcribeAssemblyAI(mono) {
  return withKeyPool('AssemblyAI', ASSEMBLYAI_KEYS, async (key) => {
    const headers = { authorization: key };
    const up = await fetch('https://api.assemblyai.com/v2/upload', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/octet-stream' }, body: wav(mono), signal: AbortSignal.timeout(30000) });
    const uploaded = await providerJson('AssemblyAI', up);
    const created = await fetch('https://api.assemblyai.com/v2/transcript', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ audio_url: uploaded.upload_url, speech_models: ['universal-2'], language_detection: true }), signal: AbortSignal.timeout(30000) });
    const job = await providerJson('AssemblyAI', created);
    try {
      for (let i = 0; i < 45; i++) {
        await sleep(1000);
        const r = await fetch(`https://api.assemblyai.com/v2/transcript/${encodeURIComponent(job.id)}`, { headers, signal: AbortSignal.timeout(15000) });
        const j = await providerJson('AssemblyAI', r);
        if (j.status === 'completed') { console.log('[STT] Respaldo AssemblyAI OK'); return { text: (j.text || '').trim(), lang: j.language_code || '?' }; }
        if (j.status === 'error') throw new Error(`AssemblyAI: ${j.error || 'error de transcripción'}`);
      }
      throw new Error('AssemblyAI: tiempo de espera agotado');
    } catch (e) { e.noRotate = true; throw e; }
  });
}

async function transcribeSpeechmatics(mono) {
  return withKeyPool('Speechmatics', SPEECHMATICS_KEYS, async (key) => {
    const headers = { Authorization: `Bearer ${key}` };
    const form = new FormData();
    form.append('data_file', new Blob([wav(mono)], { type: 'audio/wav' }), 'audio.wav');
    form.append('config', JSON.stringify({ type: 'transcription', transcription_config: { model: 'enhanced', language: 'auto' }, language_identification_config: { expected_languages: ['pl', 'es', 'en', 'ru', 'uk', 'tr', 'ro', 'de', 'fr', 'it', 'pt'], low_confidence_action: 'allow' } }));
    const created = await fetch(`${SPEECHMATICS_URL}/jobs`, { method: 'POST', headers, body: form, signal: AbortSignal.timeout(30000) });
    const job = await providerJson('Speechmatics', created);
    const id = job.id || job.job?.id;
    if (!id) throw new Error('Speechmatics: respuesta sin id de trabajo');
    try {
      for (let i = 0; i < 45; i++) {
        await sleep(1000);
        const statusResponse = await fetch(`${SPEECHMATICS_URL}/jobs/${encodeURIComponent(id)}`, { headers, signal: AbortSignal.timeout(15000) });
        const statusJson = await providerJson('Speechmatics', statusResponse);
        const status = statusJson.job?.status || statusJson.status;
        if (status === 'done') break;
        if (['rejected', 'deleted', 'expired'].includes(status)) throw new Error(`Speechmatics: trabajo ${status}`);
        if (i === 44) throw new Error('Speechmatics: tiempo de espera agotado');
      }
      const r = await fetch(`${SPEECHMATICS_URL}/jobs/${encodeURIComponent(id)}/transcript?format=json-v2`, { headers, signal: AbortSignal.timeout(15000) });
      const j = await providerJson('Speechmatics', r);
      let text = '';
      let lang = '?';
      for (const item of j.results || []) {
        const alt = item.alternatives?.[0];
        if (!alt?.content) continue;
        if (lang === '?' && alt.language) lang = alt.language;
        text += item.type === 'punctuation' ? alt.content : `${text && !text.endsWith(' ') ? ' ' : ''}${alt.content}`;
      }
      console.log('[STT] Respaldo Speechmatics OK');
      return { text: text.trim(), lang };
    } catch (e) { e.noRotate = true; throw e; }
  });
}

async function transcribeGladia(mono) {
  return withKeyPool('Gladia', GLADIA_KEYS, async (key) => {
    const headers = { 'x-gladia-key': key };
    const form = new FormData();
    form.append('audio', new Blob([wav(mono)], { type: 'audio/wav' }), 'audio.wav');
    const up = await fetch('https://api.gladia.io/v2/upload', { method: 'POST', headers, body: form, signal: AbortSignal.timeout(30000) });
    const uploaded = await providerJson('Gladia', up);
    const created = await fetch('https://api.gladia.io/v2/pre-recorded', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ audio_url: uploaded.audio_url, model: 'solaria-1', language_config: { languages: ['pl', 'es', 'en', 'ru', 'uk', 'tr', 'ro', 'de', 'fr', 'it', 'pt'], code_switching: true } }), signal: AbortSignal.timeout(30000) });
    const job = await providerJson('Gladia', created);
    try {
      for (let i = 0; i < 45; i++) {
        await sleep(1000);
        const r = await fetch(`https://api.gladia.io/v2/pre-recorded/${encodeURIComponent(job.id)}`, { headers, signal: AbortSignal.timeout(15000) });
        const j = await providerJson('Gladia', r);
        if (j.status === 'done') {
          const transcription = j.result?.transcription || {};
          console.log('[STT] Respaldo Gladia OK');
          return { text: (transcription.full_transcript || '').trim(), lang: transcription.languages?.[0] || '?' };
        }
        if (j.status === 'error') throw new Error(`Gladia: ${j.error_code || 'error de transcripción'}`);
      }
      throw new Error('Gladia: tiempo de espera agotado');
    } catch (e) { e.noRotate = true; throw e; }
  });
}

async function transcribe(mono) {
  let lastError;
  for (const model of rotateModels(STT_MODELS, sttModelIndex++)) {
    try {
      const r = await groqRequest(model, (key) => {
        const form = new FormData();
        form.append('file', new Blob([wav(mono)], { type: 'audio/wav' }), 'audio.wav');
        form.append('model', model);
        form.append('response_format', 'verbose_json');
        form.append('temperature', '0');
        return fetch(`${GROQ}/audio/transcriptions`, { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: form, signal: AbortSignal.timeout(20000) });
      });
      if (!r.ok) throw new Error(`STT ${r.status}: ${await r.text()}`);
      const j = await r.json();
      // Descarta los tramos que Whisper marca como probable silencio o ruido.
      const text = j.segments ? j.segments.filter((s) => !(s.no_speech_prob > 0.6 && s.avg_logprob < -1)).map((s) => s.text).join('') : j.text || '';
      return { text: text.trim(), lang: j.language || '?' };
    } catch (e) {
      lastError = e;
      console.error(`[STT] Groq ${model} no disponible; probando respaldo...`);
    }
  }
  // Desbordamiento OVH anónimo, rotando sus dos modelos Whisper.
  for (const model of rotateModels(OVH_STT_MODELS, ovhSttIndex++)) {
    if (!reserveOvh(model)) continue;
    try {
      const form = new FormData();
      form.append('file', new Blob([wav(mono)], { type: 'audio/wav' }), 'audio.wav');
      form.append('model', model);
      form.append('response_format', 'verbose_json');
      form.append('temperature', '0');
      const r = await fetch(`${OVH}/audio/transcriptions`, { method: 'POST', body: form, signal: AbortSignal.timeout(30000) });
      if (!r.ok) { noteOvhFailure(model, r); throw new Error(`OVH STT ${r.status}: ${(await r.text()).slice(0, 200)}`); }
      const j = await r.json();
      const text = j.segments ? j.segments.filter((seg) => !(seg.no_speech_prob > 0.6 && seg.avg_logprob < -1)).map((seg) => seg.text).join('') : j.text || '';
      console.log(`[STT] Respaldo OVH ${model} OK`);
      return { text: text.trim(), lang: j.language || '?' };
    } catch (e) {
      lastError = e;
      console.error(`[STT] OVH ${model} falló: ${e.message}`);
    }
  }
  // Respaldos con crédito gratis, en orden de conservarlo: primero la cuota
  // diaria de Cloudflare, luego los créditos grandes y al final los demás.
  for (const [name, fn] of [
    ['Cloudflare', transcribeCloudflare],
    ['Deepgram', transcribeDeepgram],
    ['AssemblyAI', transcribeAssemblyAI],
    ['Speechmatics', transcribeSpeechmatics],
    ['Gladia', transcribeGladia],
  ]) {
    try { return await fn(mono); }
    catch (e) { lastError = e; if (!/sin llave configurada/.test(e.message)) console.error(`[STT] Respaldo ${name} falló: ${e.message}`); }
  }
  // Respaldos extra gratis (Mistral/Cohere/Rime/Azure Speech/Cartesia/Google).
  try { return await transcribeExtra(mono, wav); }
  catch (e) { lastError = lastError || e; console.error('[STT] Respaldos extra fallaron:', e.message); }
  throw lastError || new Error('STT: no hay modelos disponibles');
}

const LANG_CODES = {
  espanol: 'es', español: 'es', spanish: 'es', es: 'es',
  ingles: 'en', inglés: 'en', english: 'en', en: 'en',
  polaco: 'pl', polish: 'pl', pl: 'pl',
  turco: 'tr', turkish: 'tr', tr: 'tr',
  rumano: 'ro', romanian: 'ro', ro: 'ro',
  ruso: 'ru', russian: 'ru', ru: 'ru',
  ucraniano: 'uk', ukrainian: 'uk', uk: 'uk',
  aleman: 'de', alemán: 'de', german: 'de', de: 'de',
  frances: 'fr', francés: 'fr', french: 'fr', fr: 'fr',
  italiano: 'it', italian: 'it', it: 'it',
  portugues: 'pt', portugués: 'pt', portuguese: 'pt', pt: 'pt',
};
const langCode = (lang) => LANG_CODES[String(lang || '').trim().toLowerCase()] || null;
const translationPrompt = (target) => `Eres un traductor. Traduce el texto del usuario al idioma: ${target}. Responde SOLO con la traducción, sin comentarios. La respuesta debe estar SIEMPRE y SOLO en ese idioma, nunca en ruso ni en ningún otro idioma salvo que ese sea el idioma destino; aunque el texto original parezca ruso o polaco, traduce solo al idioma destino. Si ya está en ese idioma, devuélvelo igual.`;


async function translateAzure(text, target, sourceLang) {
  const dest = langCode(target);
  if (!dest) throw new Error('Azure Translator: idioma destino no mapeado');
  return withKeyPool('Azure Translator', AZURE_TRANSLATOR_KEYS, async (key) => {
    const source = langCode(sourceLang);
    const params = new URLSearchParams({ 'api-version': '3.0', to: dest });
    if (source && source !== dest) params.set('from', source);
    const headers = { 'Ocp-Apim-Subscription-Key': key, 'Content-Type': 'application/json' };
    if (AZURE_TRANSLATOR_REGION) headers['Ocp-Apim-Subscription-Region'] = AZURE_TRANSLATOR_REGION;
    const r = await fetch(`https://api.cognitive.microsofttranslator.com/translate?${params}`, { method: 'POST', headers, body: JSON.stringify([{ Text: text }]), signal: AbortSignal.timeout(20000) });
    const j = await providerJson('Azure Translator', r);
    const out = j?.[0]?.translations?.[0]?.text?.trim();
    if (!out) throw new Error('Azure Translator: respuesta vacía');
    console.log('[LLM] Respaldo Azure Translator OK');
    return out;
  });
}

let zaiModelIndex = 0;
async function translateZai(text, target) {
  const models = ['glm-4.7-flash', 'glm-4.5-flash'];
  const model = models[zaiModelIndex++ % models.length];
  return withKeyPool('Z.AI', ZAI_KEYS, async (key) => {
    const r = await fetch('https://api.z.ai/api/paas/v4/chat/completions', { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ model, temperature: 0, max_tokens: 1024, messages: [{ role: 'system', content: translationPrompt(target) }, { role: 'user', content: text }] }), signal: AbortSignal.timeout(30000) });
    const j = await providerJson('Z.AI', r);
    const out = j.choices?.[0]?.message?.content?.trim();
    if (!out) throw new Error('Z.AI: respuesta vacía');
    console.log(`[LLM] Respaldo Z.AI ${model} OK`);
    return out;
  });
}

async function translateOvh(text, target) {
  let lastError;
  for (const model of rotateModels(OVH_LLM_MODELS, ovhLlmIndex++)) {
    if (!reserveOvh(model)) continue;
    try {
      const r = await fetch(`${OVH}/chat/completions`, { method: 'POST', signal: AbortSignal.timeout(30000), headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model, temperature: 0, max_tokens: 1024, messages: [{ role: 'system', content: translationPrompt(target) }, { role: 'user', content: text }] }) });
      if (!r.ok) { noteOvhFailure(model, r); throw new Error(`OVH LLM ${r.status}: ${(await r.text()).slice(0, 200)}`); }
      const j = await r.json();
      const out = j.choices?.[0]?.message?.content?.trim();
      if (!out) throw new Error(`OVH LLM ${model}: respuesta vacía`);
      console.log(`[LLM] Respaldo OVH ${model} OK`);
      return out;
    } catch (e) { lastError = e; console.error(`[LLM] OVH ${model} falló: ${e.message}`); }
  }
  throw lastError || new Error('OVH LLM: cubeta local llena o modelos en pausa');
}

function splitUtf8(text, maxBytes) {
  const chunks = [];
  let current = '';
  for (const word of String(text).split(/(\s+)/)) {
    if (current && Buffer.byteLength(current + word, 'utf8') > maxBytes) { chunks.push(current.trim()); current = word.trimStart(); }
    else current += word;
    while (Buffer.byteLength(current, 'utf8') > maxBytes) {
      let cut = current;
      while (Buffer.byteLength(cut, 'utf8') > maxBytes) cut = cut.slice(0, -1);
      chunks.push(cut);
      current = current.slice(cut.length);
    }
  }
  if (current.trim()) chunks.push(current.trim());
  return chunks.filter(Boolean);
}

// MyMemory anónimo: 5,000 caracteres/día por IP, máximo 500 bytes por consulta.
// Sin correo personal en las peticiones; solo último respaldo.
async function translateMyMemory(text, target, sourceLang) {
  const source = langCode(sourceLang);
  const dest = langCode(target);
  if (!source || !dest || source === dest) throw new Error('MyMemory: idioma origen/destino no mapeado');
  const parts = [];
  for (const chunk of splitUtf8(text, 480)) {
    const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(chunk)}&langpair=${encodeURIComponent(`${source}|${dest}`)}`;
    const r = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error(`MyMemory ${r.status}`);
    const j = await r.json();
    const out = j.responseData?.translatedText?.trim();
    if (j.quotaFinished || Number(j.responseStatus) >= 400 || !out || /QUERY LENGTH LIMIT|INVALID|NO QUERY SPECIFIED|MYMEMORY WARNING/i.test(out)) {
      throw new Error(`MyMemory no disponible: ${j.responseStatus || 'cuota'}`);
    }
    parts.push(out);
  }
  console.log('[LLM] Respaldo MyMemory OK');
  return parts.join(' ');
}

// Pollinations Classic anónimo: 1 respuesta cada 45 s y 100/día por IP.
let pollinationsNextAt = 0;
async function translatePollinations(text, target) {
  if (Date.now() < pollinationsNextAt) throw new Error('Pollinations en espera local');
  pollinationsNextAt = Date.now() + 45000;
  const r = await fetch('https://text.pollinations.ai/openai', { method: 'POST', signal: AbortSignal.timeout(30000), headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'openai-fast', temperature: 0, messages: [{ role: 'system', content: translationPrompt(target) }, { role: 'user', content: text }] }) });
  if (!r.ok) {
    const seconds = Number(r.headers.get('retry-after')) || 45;
    pollinationsNextAt = Date.now() + seconds * 1000;
    throw new Error(`Pollinations ${r.status}`);
  }
  const j = await r.json();
  const out = j.choices?.[0]?.message?.content?.trim();
  if (!out) throw new Error('Pollinations: respuesta vacía');
  console.log('[LLM] Respaldo Pollinations OK');
  return out;
}

async function translate(text, target, sourceLang = null) {
  let lastError;
  for (const model of llmRotation()) {
    try {
      const r = await groqRequest(model, (key) => fetch(`${GROQ}/chat/completions`, { method: 'POST', signal: AbortSignal.timeout(20000), headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ model, temperature: 0, ...(model.startsWith('openai/gpt-oss-') ? { max_completion_tokens: 1024, reasoning_effort: 'low' } : {}), messages: [{ role: 'system', content: translationPrompt(target) }, { role: 'user', content: text }] }) }));
      if (r.ok) { const j = await r.json(); return j.choices[0].message.content.trim(); }
      lastError = new Error(`LLM ${r.status}: ${await r.text()}`);
      console.error(`[LLM] Groq ${model} devolvió ${r.status}; probando el siguiente modelo...`);
    } catch (e) {
      lastError = e;
      console.error(`[LLM] Groq ${model} no disponible; probando el siguiente modelo...`);
    }
  }
  for (const [name, fn] of [
    ['OVH', () => translateOvh(text, target)],
    ['Azure Translator', () => translateAzure(text, target, sourceLang)],
    ['Z.AI', () => translateZai(text, target)],
    ['MyMemory', () => translateMyMemory(text, target, sourceLang)],
    ['Pollinations', () => translatePollinations(text, target)],
  ]) {
    try { return await fn(); }
    catch (e) { lastError = e; if (!/sin llave configurada/.test(e.message)) console.error(`[LLM] Respaldo ${name} falló: ${e.message}`); }
  }
  throw lastError || new Error('LLM: no hay modelos disponibles');
}

// Resumen de la sesión con el LLM: de qué se habló, puntos clave y acuerdos.
// No sale de voz ni corta la sesión; solo resume lo transcrito hasta ahora.
async function summarize(session, target) {
  const lines = session.transcript.slice(-150).map((l) => `${l.name}: ${l.translated || l.text}`).join('\n').slice(-6000);
  let lastError;
  for (const model of llmRotation()) {
    try {
      const r = await groqRequest(model, (key) => fetch(`${GROQ}/chat/completions`, { method: 'POST', signal: AbortSignal.timeout(20000), headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ model, temperature: 0.3, ...(model.startsWith('openai/gpt-oss-') ? { max_completion_tokens: 1024, reasoning_effort: 'low' } : {}), messages: [{ role: 'system', content: `Eres un asistente que resume conversaciones de voz. Resume la conversación en el idioma: ${target}. Responde SOLO con el resumen en ese idioma, en pocas líneas: de qué se habló, puntos clave y acuerdos si los hay. Sin comentarios extra.` }, { role: 'user', content: lines }] }) }));
      if (r.ok) { const j = await r.json(); return j.choices[0].message.content.trim(); }
      lastError = new Error(`LLM ${r.status}: ${await r.text()}`);
      if (r.status !== 429 && r.status !== 404 && r.status !== 403) throw lastError;
      console.error(`[LLM] ${model} devolvió ${r.status}; probando el siguiente modelo...`);
    } catch (e) {
      if (!/^(Groq|LLM) (429|403|404):/.test(e.message || '')) throw e;
      lastError = e;
      console.error(`[LLM] ${model} devolvió 429 en todas las keys; probando el siguiente modelo...`);
    }
  }
  throw lastError || new Error('LLM: no hay modelos disponibles');
}

// ---------- pipeline por hablante ----------
async function prepareChunk(pcm, guildId) {
  const mono = toMono16k(pcm);
  if (mono.length / 32000 < MIN_SECONDS) return null;
  if (meanAbs(mono) < ENERGY_GATE) return null;
  const { text, lang } = await transcribe(mono);
  if (text.length < 2) return null;
  const generalTarget = normalizeLanguage(targets.get(guildId) || DEFAULT_TARGET);
  const translated = parsePersonalLanguage(lang) === generalTarget ? text : await translate(text, generalTarget, lang);
  return { text, lang, generalTarget, translated };
}

async function publishChunk({ text, lang, generalTarget, translated }, userId, session) {
  const guild = session.textChannel.guild;
  const member = guild.members.cache.get(userId) || (await guild.members.fetch(userId).catch(() => null));
  const name = member?.displayName || userId;
  session.transcript.push({ time: new Date(), name, lang, text, translated });
  await session.textChannel.send({ embeds: [new EmbedBuilder().setColor(LANG_COLORS[generalTarget] || 0x5865F2).setDescription(`**${name}** (${lang}): ${text}\n> ${translated}`)] });
  if (session.voiceOn) speak(translated, session);
  sendPersonalTranslations({ text, lang, name, generalTarget, session, speakerId: userId }).catch((e) => console.error('Error enviando traducciones personales:', e.message));
}

// Se transcribe en paralelo y se publica en orden, pero sin esperar más de 4 s
// a la frase anterior: si tarda más, esta se publica sin esperar para no sentirse lento.
function handleChunk(pcm, userId, guildId, session) {
  const job = prepareChunk(pcm, guildId).catch((e) => { console.error('Error procesando audio:', e.message); return null; });
  const previous = session.publishQueue;
  session.publishQueue = (async () => {
    await Promise.race([previous, new Promise((resolve) => setTimeout(resolve, 4000))]);
    const result = await job;
    if (result) await publishChunk(result, userId, session);
  })().catch((e) => console.error('Error publicando:', e.message));
}

// Traducción personal por DM: a cada persona en el canal de voz que tenga idioma
// personal configurado y distinto del general, se le envía la misma frase en SU
// idioma por DM. Se traduce una sola vez por idioma aunque varias personas lo
// compartan. Un fallo de DM o de traducción personal nunca corta la sesión ni
// impide la traducción general ni la voz.
async function sendPersonalTranslations({ text, lang, name, generalTarget, session, speakerId }) {
  const recipientsByLanguage = new Map();
  const addRecipient = (userId) => {
    const personal = personalTargets.get(userId);
    if (!personal || personal === generalTarget) return;
    if (!recipientsByLanguage.has(personal)) recipientsByLanguage.set(personal, []);
    const list = recipientsByLanguage.get(personal);
    if (!list.includes(userId)) list.push(userId);
  };
  addRecipient(speakerId);
  try {
    const voiceChannel = await session.textChannel.guild.channels.fetch(session.voiceChannelId).catch(() => null);
    const members = voiceChannel?.members;
    if (members) for (const userId of members.keys()) addRecipient(userId);
  } catch (e) {
    console.error('No pude listar el canal de voz para traducciones personales:', e.message);
  }
  for (const [personal, userIds] of recipientsByLanguage) {
    let translatedPersonal;
    try {
      translatedPersonal = await translate(text, personal, lang);
    } catch (e) {
      console.error(`Traducción personal a ${personal} falló:`, e.message);
      continue;
    }
    for (const userId of userIds) {
      try {
        const user = await client.users.fetch(userId);
        await user.send(`**${name}** (${lang}): ${text}\n> ${translatedPersonal}`);
      } catch (e) {
        console.error(`No pude enviar DM personal (${personal}) a ${userId}:`, e.message);
      }
    }
  }
}

function listen(connection, userId, guildId, session) {
  if (session.active.has(userId)) return;
  session.active.add(userId);
  const opus = connection.receiver.subscribe(userId, { end: { behavior: EndBehaviorType.AfterSilence, duration: SILENCE_MS } });
  const decoder = new prism.opus.Decoder({ rate: 48000, channels: 2, frameSize: 960 });
  let chunks = [];
  let bytes = 0;
  let closed = false;
  const flush = () => {
    if (!bytes) return;
    const pcm = Buffer.concat(chunks);
    chunks = [];
    bytes = 0;
    handleChunk(pcm, userId, guildId, session);
  };
  const done = () => {
    if (closed) return;
    closed = true;
    flush();
    session.active.delete(userId);
  };
  decoder.on('data', (d) => { chunks.push(d); bytes += d.length; if (bytes >= MAX_BYTES) flush(); });
  decoder.on('end', done);
  decoder.on('close', done);
  decoder.on('error', (e) => { console.error('Decoder:', e.message); done(); });
  opus.on('error', (e) => { console.error('Stream de voz:', e.message); done(); });
  opus.pipe(decoder);
}

// ---------- reconexión automática de voz ----------
function attachConnection(connection, guildId, session) {
  connection.subscribe(session.player);
  if (session.onSpeak) connection.receiver.speaking.off('start', session.onSpeak);
  session.onSpeak = (userId) => listen(connection, userId, guildId, session);
  connection.receiver.speaking.on('start', session.onSpeak);
  connection.on(VoiceConnectionStatus.Disconnected, () => handleDisconnect(connection, guildId, session));
  connection.on('error', (e) => console.error('Conexión de voz:', e.message));
  session.connection = connection;
}

async function handleDisconnect(oldConnection, guildId, session) {
  if (session.leaving || session.reconnecting || sessions.get(guildId) !== session) return;
  session.reconnecting = true;
  try {
    await Promise.race([
      entersState(oldConnection, VoiceConnectionStatus.Signalling, 5_000),
      entersState(oldConnection, VoiceConnectionStatus.Connecting, 5_000),
    ]);
    session.reconnecting = false;
    return;
  } catch {}
  for (let attempt = 0; attempt < RECONNECT_DELAYS_MS.length; attempt++) {
    if (session.leaving || sessions.get(guildId) !== session) { session.reconnecting = false; return; }
    const delay = RECONNECT_DELAYS_MS[attempt];
    console.log(`VoxBot: conexión de voz caída, reintento ${attempt + 1}/${RECONNECT_DELAYS_MS.length} en ${delay / 1000}s...`);
    await new Promise((resolve) => setTimeout(resolve, delay));
    if (session.leaving || sessions.get(guildId) !== session) { session.reconnecting = false; return; }
    try { oldConnection.receiver.speaking.off('start', session.onSpeak); } catch {}
    try { oldConnection.destroy(); } catch {}
    let newConnection;
    try {
      newConnection = joinVoiceChannel({ channelId: session.voiceChannelId, guildId, adapterCreator: session.adapterCreator, selfDeaf: false });
      await entersState(newConnection, VoiceConnectionStatus.Ready, 20_000);
    } catch (e) {
      console.error(`VoxBot: reintento ${attempt + 1} falló:`, e.message);
      try { newConnection?.destroy(); } catch {}
      continue;
    }
    attachConnection(newConnection, guildId, session);
    session.reconnecting = false;
    console.log(`VoxBot: reconectado al canal de voz (intento ${attempt + 1}).`);
    return;
  }
  session.reconnecting = false;
  sessions.delete(guildId);
  clearSessionState(guildId);
  try { oldConnection.destroy(); } catch {}
  try { session.player?.stop?.(); } catch {}
  try {
    await session.textChannel.send('Me desconecté del canal de voz después de varios intentos de reconexión. Usa /join para volver a entrar.');
  } catch (e) {
    console.error('VoxBot: no pude avisar de la desconexión en el canal de texto:', e.message);
  }
}

function transcriptText(session) {
  return session.transcript.map((l) => `[${l.time.toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' })}] ${l.name} (${l.lang}): ${l.text} > ${l.translated}`).join('\n');
}
function transcriptSummary(session) {
  const counts = new Map();
  for (const l of session.transcript) counts.set(l.name, (counts.get(l.name) || 0) + 1);
  const start = session.startedAt.toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' });
  const end = new Date().toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' });
  const lines = [`**Transcripción de la sesión** (${start} - ${end}, ${session.transcript.length} líneas)`];
  for (const [name, n] of counts) {
    const said = session.transcript.filter((l) => l.name === name).map((l) => l.translated).join(' | ');
    lines.push(`**${name}** (${n}): ${said.slice(0, 500)}${said.length > 500 ? '…' : ''}`);
  }
  return lines.join('\n');
}

// Las frases se hablan una detrás de otra, con cola corta de 2 en espera:
// si llegan más, se descarta la más vieja en espera para decir siempre lo más reciente.
function speak(text, session) {
  if (!AZURE_SPEECH_KEY || !AZURE_SPEECH_REGION) { console.error('Azure Speech: faltan AZURE_SPEECH_KEY o AZURE_SPEECH_REGION'); return; }
  session.speechQueue.push(text);
  while (session.speechQueue.length > 2) session.speechQueue.shift();
  if (session.speaking) return;
  session.speaking = true;
  (async () => {
    while (session.speechQueue.length) {
      const next = session.speechQueue.shift();
      try {
        if (!session.voiceOn || session.leaving) continue;
        const buffer = await azureTtsMp3(next, edgeVoiceForSession(session));
        if (!buffer.length) { console.error('Azure Speech: sin audio'); continue; }
        if (!session.voiceOn || session.leaving) continue;
        session.player.play(createAudioResource(Readable.from(buffer)));
        await entersState(session.player, AudioPlayerStatus.Idle, 60_000);
      } catch (e) {
        console.error('Azure Speech:', e.message);
      }
    }
    session.speaking = false;
  })();
}

function createSession(textChannel, voiceChannel, adapterCreator) {
  const session = { textChannel, voiceChannel: voiceChannel.name, voiceChannelId: voiceChannel.id, adapterCreator, active: new Set(), onSpeak: null, transcript: [], startedAt: new Date(), voiceOn: false, player: createAudioPlayer(), leaving: false, reconnecting: false, publishQueue: Promise.resolve(), speechQueue: [], speaking: false };
  session.player.on('error', (e) => { console.error('Reproductor:', e.message); try { session.player.stop(); } catch {} });
  return session;
}

// ---------- Discord ----------
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.DirectMessages],
  partials: [Partials.Channel],
});

const commands = [
  new SlashCommandBuilder().setName('join').setDescription('Entra a tu canal de voz y traduce lo que se hable'),
  new SlashCommandBuilder().setName('idioma').setDescription('Cambia el idioma destino (ej. español, English, polski)').addStringOption((o) => o.setName('idioma').setDescription('Idioma destino').setRequired(true).setAutocomplete(true)),
  new SlashCommandBuilder().setName('mi-idioma').setDescription('Guarda tu idioma personal: te enviaré por DM la traducción en ese idioma').addStringOption((o) => o.setName('idioma').setDescription('Tu idioma personal').setRequired(true).setAutocomplete(true)).setContexts(InteractionContextType.Guild, InteractionContextType.BotDM, InteractionContextType.PrivateChannel),
  new SlashCommandBuilder().setName('voz').setDescription('Activa o apaga que el bot hable las traducciones en voz').addStringOption((o) => o.setName('estado').setDescription('Activa o apaga la voz').setRequired(true).addChoices({ name: 'on', value: 'on' }, { name: 'off', value: 'off' })),
  new SlashCommandBuilder().setName('leave').setDescription('Detiene la traducción y sale del canal de voz'),
  new SlashCommandBuilder().setName('estado').setDescription('Muestra si estoy en voz, idioma, líneas traducidas y keys de Groq'),
  new SlashCommandBuilder().setName('resumen').setDescription('Resume lo que se ha hablado en voz hasta ahora, sin salir del canal').addStringOption((o) => o.setName('idioma').setDescription('Idioma del resumen (por defecto, el idioma destino del canal)').setAutocomplete(true)),
].map((c) => c.toJSON());

client.once(Events.ClientReady, async (c) => {
  console.log(`Conectado como ${c.user.tag}`);
  await c.application.commands.set(commands);
  // Auto-rejoin: si el proceso se reinició con sesiones activas guardadas,
  // volver a entrar a cada canal de voz si sigue habiendo gente.
  for (const saved of Object.values(loadSessionStates())) {
    if (!saved?.guildId || !saved?.voiceChannelId || !saved?.textChannelId) continue;
    try {
      const guild = await c.guilds.fetch(saved.guildId);
      const voiceChannel = await guild.channels.fetch(saved.voiceChannelId).catch(() => null);
      const textChannel = await guild.channels.fetch(saved.textChannelId).catch(() => null);
      if (!voiceChannel?.isVoiceBased() || !textChannel?.isTextBased()) { clearSessionState(saved.guildId); continue; }
      const members = voiceChannel.members.filter((m) => !m.user.bot);
      if (!members.size) { console.log('Auto-rejoin: canal de voz vacío, no entro.'); clearSessionState(saved.guildId); continue; }
      const connection = joinVoiceChannel({ channelId: voiceChannel.id, guildId: guild.id, adapterCreator: guild.voiceAdapterCreator, selfDeaf: false });
      await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
      const session = createSession(textChannel, voiceChannel, guild.voiceAdapterCreator);
      sessions.set(guild.id, session);
      attachConnection(connection, guild.id, session);
      await textChannel.send(`Volví a entrar a **${voiceChannel.name}** solo después de un reinicio. Traduzco a **${targets.get(guild.id) || DEFAULT_TARGET}** aquí.`);
      console.log(`Auto-rejoin: entré a ${voiceChannel.name} (${guild.id}).`);
    } catch (e) {
      console.error('Auto-rejoin falló:', e.message);
      clearSessionState(saved.guildId);
    }
  }
});

// DM con el idioma: en un DM, manda solo el nombre del idioma (ej. "inglés").
// "quitar" borra tu idioma personal. Los DM al bot traen el texto sin intents privilegiados.
client.on(Events.MessageCreate, async (msg) => {
  if (msg.author.bot || msg.guild) return;
  const raw = (msg.content || '').trim();
  if (!raw) return;
  const key = raw.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  if (['quitar', 'ninguno', 'borrar', 'off', 'sin idioma'].includes(key)) {
    personalTargets.delete(msg.author.id);
    await msg.reply('Quité tu idioma personal. Ahora solo recibirás la traducción general del canal.').catch(() => {});
    return;
  }
  const idioma = parsePersonalLanguage(raw);
  if (!idioma) {
    await msg.reply('No reconocí ese idioma. Mándame uno de estos: español, inglés, polaco, rumano o turco. También puedes usar /mi-idioma.').catch(() => {});
    return;
  }
  personalTargets.set(msg.author.id, idioma);
  await msg.reply(`Tu idioma personal: **${idioma}**. Cuando esté en voz, además de la traducción general en el canal, te enviaré por DM la traducción en **${idioma}**. Si es igual al idioma general, no recibirás duplicado.`).catch(() => {});
});

async function handleInteraction(i) {
  if (i.isAutocomplete()) { const focused = String(i.options.getFocused() || '').toLowerCase().normalize('NFD').replace(/[^a-z]/g, ''); await i.respond(LANGUAGE_CHOICES.filter((c) => c.name.toLowerCase().normalize('NFD').replace(/[^a-z]/g, '').includes(focused)).slice(0, 25)); return; } if (!i.isChatInputCommand()) return;
  if (i.commandName === 'mi-idioma') {
    const idioma = normalizeLanguage(i.options.getString('idioma', true));
    personalTargets.set(i.user.id, idioma);
    return i.reply({ content: `Tu idioma personal: **${idioma}**. Cuando esté en voz, además de la traducción general en el canal, te enviaré por DM la traducción en **${idioma}**. Si es igual al idioma general, no recibirás duplicado. Puedes cambiarlo cuando quieras con /mi-idioma o mandándome un DM con otro idioma.`, ephemeral: Boolean(i.guildId) });
  }
  if (!i.guild) return;
  if (i.commandName === 'idioma') {
    targets.set(i.guildId, normalizeLanguage(i.options.getString('idioma', true)));
    return i.reply(`Idioma destino: **${targets.get(i.guildId)}**`);
  }
  if (i.commandName === 'voz') {
    const session = sessions.get(i.guildId);
    if (!session) return i.reply({ content: 'Primero usa /join para entrar a un canal de voz.', ephemeral: true });
    const estado = i.options.getString('estado', true);
    if (estado === 'on') { session.voiceOn = true; return i.reply('Voz activada: ahora hablaré las traducciones.'); }
    session.voiceOn = false;
    session.player.stop();
    return i.reply('Voz desactivada.');
  }
  if (i.commandName === 'leave') {
    const conn = getVoiceConnection(i.guildId);
    if (!conn) return i.reply({ content: 'No estoy en un canal de voz.', ephemeral: true });
    const s = sessions.get(i.guildId);
    await i.deferReply();
    if (s && s.transcript.length) {
      const file = new AttachmentBuilder(Buffer.from(transcriptText(s), 'utf-8'), { name: 'voxbot-transcripcion.txt' });
      await s.textChannel.send({ content: transcriptSummary(s).slice(0, 1900), files: [file] })
        .catch((e) => console.error('No pude enviar la transcripción:', e.message));
    }
    if (s) s.leaving = true;
    if (s) conn.receiver.speaking.off('start', s.onSpeak);
    sessions.delete(i.guildId);
    clearSessionState(i.guildId);
    s?.player?.stop?.();
    conn.destroy();
    if (s && s.transcript.length) { await i.editReply(`Listo, salí del canal. Revisa la transcripción en <#${s.textChannel.id}>.`); } else { await i.editReply('Listo, salí del canal.'); }
    return;
  }
  if (i.commandName === 'estado') {
    const session = sessions.get(i.guildId);
    const target = targets.get(i.guildId) || DEFAULT_TARGET;
    const personal = personalTargets.get(i.user.id);
    const personalLine = `Tu idioma personal: **${personal || 'sin configurar (usa /mi-idioma o mándame un DM)'}**`;
    const keys = GROQ_KEYS.length;
    if (!session) return i.reply({ content: `No estoy en un canal de voz.\nIdioma destino: **${target}**\n${personalLine}\nVoz: off\nKeys de Groq cargadas: ${keys} · Respaldos voz: Cloudflare ${CLOUDFLARE_PAIRS.length}, Deepgram ${DEEPGRAM_KEYS.length}, AssemblyAI ${ASSEMBLYAI_KEYS.length}, Speechmatics ${SPEECHMATICS_KEYS.length}, Gladia ${GLADIA_KEYS.length}`, ephemeral: true });
    const mins = Math.floor((Date.now() - session.startedAt.getTime()) / 60000);
    const speakers = new Set(session.transcript.map((l) => l.name)).size;
    return i.reply({ content: `En voz: **${session.voiceChannel || 'sí'}**\nIdioma destino: **${target}**\n${personalLine}\nVoz: ${session.voiceOn ? 'on' : 'off'}\nSesión: ${mins} min (desde ${session.startedAt.toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' })})\nLíneas traducidas: ${session.transcript.length}\nPersonas que han hablado: ${speakers}\nKeys de Groq cargadas: ${keys} · Respaldos voz: Cloudflare ${CLOUDFLARE_PAIRS.length}, Deepgram ${DEEPGRAM_KEYS.length}, AssemblyAI ${ASSEMBLYAI_KEYS.length}, Speechmatics ${SPEECHMATICS_KEYS.length}, Gladia ${GLADIA_KEYS.length}`, ephemeral: true });
  }
  if (i.commandName === 'resumen') {
    const session = sessions.get(i.guildId);
    if (!session) return i.reply({ content: 'No estoy en un canal de voz.', ephemeral: true });
    if (!session.transcript.length) return i.reply({ content: 'Aún no hay nada que resumir.', ephemeral: true });
    await i.deferReply({ ephemeral: true });
    const lang = normalizeLanguage(i.options.getString('idioma') || targets.get(i.guildId) || DEFAULT_TARGET);
    try {
      const summary = await summarize(session, lang);
      const mins = Math.floor((Date.now() - session.startedAt.getTime()) / 60000);
      await session.textChannel.send({ embeds: [new EmbedBuilder().setColor(LANG_COLORS[lang] || 0x5865F2).setDescription(`**Resumen** (${session.transcript.length} líneas, ${mins} min)\n${summary.slice(0, 3800)}`)] });
      await i.editReply(`Resumen publicado en <#${session.textChannel.id}>.`);
    } catch (e) {
      console.error('Resumen falló:', e.message);
      await i.editReply('No pude generar el resumen. Inténtalo de nuevo en un momento.');
    }
    return;
  }
  if (i.commandName === 'join') {
    const channel = i.member?.voice?.channel;
    if (!channel) return i.reply({ content: 'Primero entra a un canal de voz.', ephemeral: true });
    if (sessions.has(i.guildId) || joining.has(i.guildId)) return i.reply({ content: 'Ya estoy traduciendo aquí.', ephemeral: true });
    joining.add(i.guildId);
    await i.deferReply();
    try {
      const connection = joinVoiceChannel({ channelId: channel.id, guildId: i.guildId, adapterCreator: i.guild.voiceAdapterCreator, selfDeaf: false });
      await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
      // Canal de transcripción: el configurado (TRANSCRIPT_CHANNEL_ID) o el canal de /join.
      let textChannel = i.channel;
      if (TRANSCRIPT_CHANNEL_ID) {
        try {
          const configured = await i.guild.channels.fetch(TRANSCRIPT_CHANNEL_ID);
          if (configured?.isTextBased()) textChannel = configured;
          else console.error('El canal de transcripción configurado no es de texto.');
        } catch (e) { console.error('No pude cargar el canal de transcripción configurado:', e.message); }
      }
      const session = createSession(textChannel, channel, i.guild.voiceAdapterCreator);
      sessions.set(i.guildId, session);
      saveSessionState(session);
      attachConnection(connection, i.guildId, session);
      joining.delete(i.guildId);
      await i.editReply(`Escuchando en **${channel.name}**. Traduzco a **${targets.get(i.guildId) || DEFAULT_TARGET}** en <#${textChannel.id}>. Cambia con /idioma. Si configuraste tu idioma personal con /mi-idioma o por DM, también te llegará por DM en ese idioma.`);
    } catch (e) {
      console.error('No pude unirme a voz:', e);
      getVoiceConnection(i.guildId)?.destroy();
      sessions.delete(i.guildId);
      clearSessionState(i.guildId);
      joining.delete(i.guildId);
      await i.editReply('No pude conectarme al canal de voz. Revisa los permisos Connect y Speak.');
    }
  }
}

client.on(Events.InteractionCreate, (i) => handleInteraction(i).catch((e) => console.error('Comando falló:', e.message)));
client.on(Events.Error, (e) => console.error('Discord:', e.message));
process.on('unhandledRejection', (e) => console.error('Promesa sin manejar:', e?.message || e));

// Servidor mínimo para Render + UptimeRobot
http.createServer((_, res) => res.end('ok')).listen(Number(process.env.PORT) || 8080);

client.login(TOKEN).catch((e) => { console.error('No pude iniciar sesión en Discord:', e.message); process.exit(1); });
