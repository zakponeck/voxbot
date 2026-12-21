// Respaldos STT gratuitos extra, tras Groq/OVH/Cloudflare/Deepgram/AssemblyAI/
// Speechmatics/Gladia (ver transcribe() en index.js). Orden: Mistral, Cohere,
// Rime, Azure Speech, Cartesia y Google Speech-to-Text.
// Ninguna llave va en el código: solo variables de entorno de Render. Cada
// variable acepta varias llaves separadas por coma para rotarlas; sin la
// variable, el proveedor se salta solo.
import WebSocket from 'ws';

const envList = (...names) => [...new Set(names.flatMap((n) => (process.env[n] || '').split(',')).map((s) => s.trim()).filter(Boolean))];
const MISTRAL_KEYS = envList('MISTRAL_API_KEYS', 'MISTRAL_API_KEY');
const COHERE_KEYS = envList('COHERE_API_KEYS', 'COHERE_API_KEY');
const RIME_KEYS = envList('RIME_API_KEYS', 'RIME_API_KEY');
const CARTESIA_KEYS = envList('CARTESIA_API_KEYS', 'CARTESIA_API_KEY');
const GOOGLE_STT_KEYS = envList('GOOGLE_STT_API_KEYS', 'GOOGLE_STT_API_KEY');
// Azure Speech reutiliza la llave/región que ya usa la voz (/voz): el recurso
// voxbot-speech es F0 (gratis, 5 h/mes de transcripción en tiempo real).
const AZURE_SPEECH_KEY = process.env.AZURE_SPEECH_KEY || '';
const AZURE_SPEECH_REGION = process.env.AZURE_SPEECH_REGION || '';
for (const [name, keys] of [['Mistral', MISTRAL_KEYS], ['Cohere', COHERE_KEYS], ['Rime', RIME_KEYS], ['Cartesia', CARTESIA_KEYS], ['Google STT', GOOGLE_STT_KEYS]]) {
  if (keys.length) console.log(`${name}: ${keys.length} llave(s) de respaldo cargadas.`);
}
if (AZURE_SPEECH_KEY && AZURE_SPEECH_REGION) console.log('Azure Speech STT: llave de respaldo cargada.');

const providerIndex = new Map();
const providerBlockedUntil = new Map();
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
    const error = new ProviderError(provider, response.status, json?.error?.message || json?.message || text);
    error.retryAfter = Number(response.headers.get('retry-after')) || 0;
    throw error;
  }
  return json;
}
// Rota llaves en cada uso. 401/403 pausa esa llave 1 h, 402 (crédito agotado)
// 24 h y 429 lo que pida el proveedor (1 h si no lo dice).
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
    }
  }
  throw lastError || new Error(`${provider}: todas las llaves están en pausa`);
}
const LANG_NAMES = { spanish: 'es', english: 'en', polish: 'pl', turkish: 'tr', romanian: 'ro', russian: 'ru', ukrainian: 'uk', german: 'de', french: 'fr', italian: 'it', portuguese: 'pt' };
const sttLang = (value) => {
  const s = String(value || '').trim().toLowerCase();
  return LANG_NAMES[s] || s.slice(0, 2) || '?';
};
function wavForm(mono, wav) {
  const form = new FormData();
  form.append('file', new Blob([wav(mono)], { type: 'audio/wav' }), 'audio.wav');
  return form;
}
function requireText(provider, text, lang) {
  const clean = (text || '').trim();
  if (!clean) throw new Error(`${provider}: sin texto`);
  console.log(`[STT] Respaldo ${provider} OK`);
  return { text: clean, lang: sttLang(lang) };
}

// Mistral Voxtral Transcribe: detección automática de idioma.
async function transcribeMistral(mono, wav) {
  return withKeyPool('Mistral', MISTRAL_KEYS, async (key) => {
    const form = wavForm(mono, wav);
    form.append('model', process.env.MISTRAL_STT_MODEL || 'voxtral-mini-latest');
    form.append('response_format', 'json');
    const r = await fetch('https://api.mistral.ai/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: form, signal: AbortSignal.timeout(30000) });
    const j = await providerJson('Mistral', r);
    return requireText('Mistral', j.text, j.language);
  });
}

// Cohere Transcribe: detección automática de idioma.
async function transcribeCohere(mono, wav) {
  return withKeyPool('Cohere', COHERE_KEYS, async (key) => {
    const form = wavForm(mono, wav);
    form.append('model', process.env.COHERE_STT_MODEL || 'cohere-transcribe-2.0');
    const r = await fetch('https://api.cohere.com/v2/audio/transcriptions', { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'X-Client-Name': 'voxbot' }, body: form, signal: AbortSignal.timeout(30000) });
    const j = await providerJson('Cohere', r);
    return requireText('Cohere', j.text, j.language);
  });
}

// Rime STT: solo WebSocket, PCM16 mono 16 kHz sin cabecera, idioma automático.
// Catálogo de 13 idiomas (es/en sí; pl/tr/ro no: ahí falla y sigue el respaldo).
async function transcribeRime(mono) {
  return withKeyPool('Rime', RIME_KEYS, (key) => new Promise((resolve, reject) => {
    const ws = new WebSocket('wss://stt.api.rime.ai/ws', { headers: { Authorization: `Bearer ${key}` } });
    let done = false;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { ws.close(); } catch {}
      fn(value);
    };
    const timer = setTimeout(() => finish(reject, new Error('Rime: tiempo de espera agotado')), 30000);
    ws.on('open', () => {
      ws.send(JSON.stringify({ start: { outputContract: 'STREAMING_OUTPUT_CONTRACT_REVISED_HYPOTHESES' } }));
      for (let i = 0; i < mono.length; i += 32000) {
        ws.send(JSON.stringify({ audio: mono.subarray(i, i + 32000).toString('base64') }));
      }
      ws.send(JSON.stringify({ end: {} }));
    });
    ws.on('message', (data) => {
      let j;
      try { j = JSON.parse(data.toString()); } catch { return; }
      if (j.done) {
        try { finish(resolve, requireText('Rime', j.done.text, j.done.language?.tag)); }
        catch (e) { finish(reject, e); }
      } else if (j.error) {
        const e = new Error(`Rime: ${j.error.kind || 'error'} ${j.error.message || ''}`.slice(0, 200));
        if (j.error.kind === 'resource_exhausted') e.status = 429;
        if (j.error.kind === 'unauthenticated') e.status = 401;
        finish(reject, e);
      }
    });
    ws.on('error', (e) => finish(reject, new Error(`Rime: ${e.message}`)));
    ws.on('close', () => finish(reject, new Error('Rime: conexión cerrada sin resultado')));
  }));
}

// Azure Speech (audio corto, tiempo real: entra en el F0 gratis; el batch no).
// La API pide un idioma por petición: se prueban los del servidor y se queda
// el de mayor confianza, cortando en cuanto uno supera 0.75 para no gastar cuota.
async function transcribeAzure(mono, wav) {
  if (!AZURE_SPEECH_KEY || !AZURE_SPEECH_REGION) throw new Error('Azure Speech: sin llave configurada');
  const endpoint = (process.env.AZURE_SPEECH_ENDPOINT || '').replace(/\/$/, '');
  const url = endpoint
    ? `${endpoint}/stt/speech/recognition/conversation/cognitiveservices/v1`
    : `https://${AZURE_SPEECH_REGION}.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1`;
  const locales = (process.env.AZURE_STT_LOCALES || 'es-MX,en-US,pl-PL,tr-TR,ro-RO').split(',').map((s) => s.trim()).filter(Boolean);
  let best = null;
  let lastError;
  for (const locale of locales) {
    try {
      const r = await fetch(`${url}?language=${encodeURIComponent(locale)}&format=detailed`, {
        method: 'POST',
        headers: { 'Ocp-Apim-Subscription-Key': AZURE_SPEECH_KEY, 'Content-Type': 'audio/wav; codecs=audio/pcm; samplerate=16000' },
        body: wav(mono),
        signal: AbortSignal.timeout(20000),
      });
      const j = await providerJson('Azure Speech', r);
      const alt = j.NBest?.[0];
      const text = (alt?.Display || j.DisplayText || '').trim();
      const confidence = Number(alt?.Confidence ?? 0);
      if (j.RecognitionStatus === 'Success' && text) {
        if (!best || confidence > best.confidence) best = { text, lang: locale.slice(0, 2), confidence };
        if (confidence >= 0.75) break;
      }
    } catch (e) {
      lastError = e;
      if ([401, 403, 429].includes(e.status)) throw e;
    }
  }
  if (best) {
    console.log('[STT] Respaldo Azure Speech OK');
    return { text: best.text, lang: best.lang };
  }
  throw lastError || new Error('Azure Speech: sin reconocimiento');
}

// Cartesia Ink (batch): no detecta idioma, hay que decirle cuál esperar
// (CARTESIA_STT_LANGUAGE, por defecto español). Plan Free sin tarjeta.
async function transcribeCartesia(mono, wav) {
  return withKeyPool('Cartesia', CARTESIA_KEYS, async (key) => {
    const language = process.env.CARTESIA_STT_LANGUAGE || 'es';
    const form = wavForm(mono, wav);
    form.append('model', process.env.CARTESIA_STT_MODEL || 'ink-whisper');
    form.append('language', language);
    const r = await fetch('https://api.cartesia.ai/stt', { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Cartesia-Version': '2026-08-14' }, body: form, signal: AbortSignal.timeout(30000) });
    const j = await providerJson('Cartesia', r);
    return requireText('Cartesia', j.text, j.language || language);
  });
}

// Google Speech-to-Text v1 (60 min/mes gratis, pero exige proyecto con
// facturación: sin GOOGLE_STT_API_KEY en Render se salta solo).
async function transcribeGoogle(mono) {
  return withKeyPool('Google STT', GOOGLE_STT_KEYS, async (key) => {
    const languageCode = process.env.GOOGLE_STT_LANGUAGE || 'es-MX';
    const alternatives = ['en-US', 'pl-PL', 'tr-TR', 'ro-RO'].filter((l) => l !== languageCode);
    const r = await fetch(`https://speech.googleapis.com/v1/speech:recognize?key=${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        config: { encoding: 'LINEAR16', sampleRateHertz: 16000, languageCode, alternativeLanguageCodes: alternatives, enableAutomaticPunctuation: true },
        audio: { content: mono.toString('base64') },
      }),
      signal: AbortSignal.timeout(30000),
    });
    const j = await providerJson('Google STT', r);
    const text = (j.results || []).map((res) => res.alternatives?.[0]?.transcript || '').join(' ');
    return requireText('Google STT', text, j.results?.[0]?.languageCode || languageCode);
  });
}

export async function transcribeExtra(mono, wav) {
  let lastError;
  for (const [name, fn] of [
    ['Mistral', transcribeMistral],
    ['Cohere', transcribeCohere],
    ['Rime', transcribeRime],
    ['Azure Speech', transcribeAzure],
    ['Cartesia', transcribeCartesia],
    ['Google STT', transcribeGoogle],
  ]) {
    try { return await fn(mono, wav); }
    catch (e) {
      lastError = e;
      if (!/sin llave configurada/.test(e.message)) console.error(`[STT] Respaldo ${name} falló: ${e.message}`);
    }
  }
  throw lastError || new Error('STT extra: no hay proveedores disponibles');
}
