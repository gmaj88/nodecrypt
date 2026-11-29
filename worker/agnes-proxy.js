/**
 * Agnes AI API Proxy - Cloudflare Worker
 *
 * Proxies requests to apihub.agnes-ai.com with API key injection.
 * Supports: text (Agnes-2.0-Flash), image (agnes-image-2.1-flash),
 *           video (Agnes-Video-V2.0)
 *
 * Endpoints:
 *   POST /api/agnes/v1/chat/completions  - Text + vision
 *   POST /api/agnes/v1/images/generations - Image gen
 *   POST /api/agnes/v1/videos             - Create video task
 *   GET  /api/agnes/v1/videos/:id         - Poll video status
 *   GET  /api/agnes/v1/models             - List models
 *   GET  /api/agnes/config                - Proxy config / model list
 */

const AGNES_BASE = 'https://apihub.agnes-ai.com';

// ── CORS headers ────────────────────────────────────────────

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Api-Key',
  'Access-Control-Max-Age': '86400',
};

function corsResponse(status = 204) {
  return new Response(null, { status, headers: CORS_HEADERS });
}

// ── API key resolution ──────────────────────────────────────

function resolveApiKey(request, env) {
  // Priority: X-Api-Key header > AGNES_API_KEY secret > AGNES_API_KEY env
  const headerKey = request.headers.get('X-Api-Key');
  if (headerKey) return headerKey;
  if (env.AGNES_API_KEY) return env.AGNES_API_KEY;
  return null;
}

// ── Request proxy ───────────────────────────────────────────

async function proxyRequest(request, pathname, env) {
  const apiKey = resolveApiKey(request, env);
  if (!apiKey) {
    return new Response(
      JSON.stringify({ error: { message: 'AGNES_API_KEY not configured. Set it as a Worker secret or pass X-Api-Key header.' } }),
      { status: 401, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } }
    );
  }

  const targetUrl = AGNES_BASE + pathname;

  // Build upstream headers
  const upstreamHeaders = new Headers();
  upstreamHeaders.set('Authorization', `Bearer ${apiKey}`);
  upstreamHeaders.set('Content-Type', 'application/json');

  // Forward request body (only for POST)
  let body = null;
  if (request.method === 'POST') {
    body = await request.text();
  }

  // Determine if we should stream the response (for chat completions)
  let isStream = false;
  if (body && pathname === '/chat/completions') {
    try {
      const parsed = JSON.parse(body);
      if (parsed.stream === true) isStream = true;
    } catch { /* ignore */ }
  }

  // Make upstream request
  let upstreamResponse;
  try {
    upstreamResponse = await fetch(targetUrl, {
      method: request.method,
      headers: upstreamHeaders,
      body: body,
    });
  } catch (err) {
    return new Response(
      JSON.stringify({ error: { message: `Upstream request failed: ${err.message}` } }),
      { status: 502, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } }
    );
  }

  // ── Streaming (SSE) handling ──
  if (isStream && upstreamResponse.ok) {
    const { readable, writable } = new TransformStream();
    upstreamResponse.body.pipeTo(writable);
    return new Response(readable, {
      status: upstreamResponse.status,
      headers: {
        ...CORS_HEADERS,
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      },
    });
  }

  // ── Regular response ──
  const respBody = await upstreamResponse.text();
  const contentType = upstreamResponse.headers.get('Content-Type') || 'application/json';

  return new Response(respBody, {
    status: upstreamResponse.status,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': contentType,
    },
  });
}

// ── Config endpoint ─────────────────────────────────────────

function getConfig() {
  const config = {
    title: 'Agnes AI API Proxy',
    base_url: AGNES_BASE,
    models: {
      text: [
        { id: 'agnes-3.0-flash', name: 'Agnes 3.0 Flash', description: 'Text generation & vision' },
      ],
      image: [
        { id: 'agnes-image-2.5-flash', name: 'Agnes Image 2.5 Flash', description: 'Text-to-image, image-to-image, fusion' },
      ],
      video: [
        { id: 'agnes-video-2.5-flash', name: 'Agnes Video V2.5 flash', description: 'Text-to-video, image-to-video, multi-image, keyframes' },
      ],
    },
    sizes: {
      image: ['1024x1024', '1024x768', '768x1024', '1280x720', '720x1280', '1536x1024', '1024x1536'],
    },
    endpoints: {
      chat: '/api/agnes/v1/chat/completions',
      image: '/api/agnes/v1/images/generations',
      video_create: '/api/agnes/v1/videos',
      video_poll: '/api/agnes/v1/videos/{id}',
      models: '/api/agnes/v1/models',
    },
  };
  return new Response(JSON.stringify(config, null, 2), {
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
  });
}

// ── Router ──────────────────────────────────────────────────

export async function handleAgnesRequest(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;

  // OPTIONS preflight
  if (request.method === 'OPTIONS') return corsResponse();

  // Config
  if (path === '/api/agnes/config') return getConfig();

  // Strip /api/agnes prefix to get upstream path
  const upstreamPath = path.replace(/^\/api\/agnes/, '') || '/';

  // Proxy everything else to Agnes API
  return proxyRequest(request, upstreamPath, env);
}
