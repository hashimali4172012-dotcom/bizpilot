// BizPilot shared AI proxy — a Cloudflare Worker (free plan works).
//
// Setup (about 5 minutes):
//   1. dash.cloudflare.com -> Workers & Pages -> Create -> Create Worker -> name it (e.g. bizpilot-ai) -> Deploy.
//   2. Edit code -> paste this whole file -> Deploy.
//   3. Worker -> Settings -> Variables and Secrets -> Add secret: name GEMINI_API_KEY, value = your key
//      from https://aistudio.google.com/app/apikey (the key never reaches visitors).
//   4. Open index.html, set AI_PROXY_URL to your Worker URL (e.g. 'https://bizpilot-ai.you.workers.dev'),
//      and re-upload the site. Every visitor now gets real Gemini AI with no key setup.
//
// Optional: put your site's address in ALLOWED_ORIGINS so other websites cannot use your Worker.

// Google retires Gemini model IDs over time (gemini-2.5-flash now returns 404 for new keys),
// so we call the auto-updating "latest" alias and fall through to pinned models if needed.
const GEMINI_MODELS = ['gemini-flash-lite-latest', 'gemini-3.5-flash-lite', 'gemini-3.6-flash'];
const modelUrl = (name) => `https://generativelanguage.googleapis.com/v1beta/models/${name}:generateContent`;

// Example: ['https://bizpilot.pages.dev', 'https://your-domain.com']. Empty = any website (and file://).
const ALLOWED_ORIGINS = [];

// Basic per-visitor limit. Counted in memory per Worker instance, so it is approximate, not a billing guarantee.
const RATE_LIMIT = 20;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const hits = new Map();

function corsHeaders(origin) {
  if (ALLOWED_ORIGINS.length > 0 && !ALLOWED_ORIGINS.includes(origin)) return null;
  return {
    'Access-Control-Allow-Origin': ALLOWED_ORIGINS.length === 0 ? '*' : origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin'
  };
}

function json(body, status, cors) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...cors }
  });
}

function isRateLimited(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((time) => now - time < RATE_WINDOW_MS);
  if (recent.length >= RATE_LIMIT) {
    hits.set(ip, recent);
    return true;
  }
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) hits.clear();
  return false;
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const cors = corsHeaders(origin);
    if (!cors) return new Response('Origin not allowed', { status: 403 });
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405, cors);

    if (!env.GEMINI_API_KEY) {
      return json({ error: 'The server is missing its GEMINI_API_KEY secret.' }, 500, cors);
    }

    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    if (isRateLimited(ip)) {
      return json({ error: 'Too many requests — please wait a few minutes and try again.' }, 429, cors);
    }

    let payload = null;
    try {
      payload = await request.json();
    } catch (err) {
      return json({ error: 'Invalid request body.' }, 400, cors);
    }
    const prompt = typeof payload?.prompt === 'string' ? payload.prompt.trim() : '';
    if (!prompt) return json({ error: 'Missing prompt.' }, 400, cors);
    if (prompt.length > 5000) return json({ error: 'Prompt is too long.' }, 400, cors);

    let upstream = null;
    let data = null;
    for (const model of GEMINI_MODELS) {
      try {
        upstream = await fetch(modelUrl(model), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
          body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }] })
        });
      } catch (err) {
        return json({ error: 'Could not reach Google Gemini. Try again in a moment.' }, 502, cors);
      }

      try {
        data = await upstream.json();
      } catch (err) {
        data = null;
      }

      if (upstream.ok) break;
      // Retired model ID or a model that is overloaded right now: move on to the next model.
      const message = data?.error?.message || '';
      const retired = upstream.status === 404 || /no longer available|NOT_FOUND/i.test(message);
      const overloaded = upstream.status >= 500 || /high demand|overloaded|temporarily unavailable|UNAVAILABLE/i.test(message);
      if (retired || overloaded) continue;
      break;
    }

    if (!upstream.ok) {
      const message = upstream.status === 429
        ? 'The shared AI limit was reached — try again in a minute.'
        : (data?.error?.message || `Gemini request failed with status ${upstream.status}.`);
      return json({ error: message }, upstream.status, cors);
    }

    const parts = data?.candidates?.[0]?.content?.parts ?? [];
    const text = parts.map((part) => part.text ?? '').join('').trim();
    if (!text) {
      const reason = data?.promptFeedback?.blockReason ?? data?.candidates?.[0]?.finishReason;
      return json({
        error: reason ? `No answer returned (${reason}). Try rewording.` : 'The model returned an empty response.'
      }, 502, cors);
    }

    return json({ text }, 200, cors);
  }
};
