/**
 * AI API Proxy - Cloudflare Worker
 *
 * 统一代理可配置的上游 AI 服务，默认兼容 OpenAI Chat Completions。
 * 上游地址、Key、聊天/图片/视频模型均通过 Worker 变量与 Secret 配置。
 *
 * Endpoints:
 *   POST /api/agnes/v1/chat/completions  - Text + vision
 *   POST /api/agnes/v1/images/generations - Image gen
 *   POST /api/agnes/v1/videos             - Create video task
 *   GET  /api/agnes/v1/videos/:id         - Poll video status
 *   GET  /api/agnes/v1/models             - List models
 *   GET  /api/agnes/config                - Proxy config / model list
 */

const DEFAULT_UPSTREAM_BASE_URL = 'https://token.sensenova.cn';
const DEFAULT_PATH_PREFIX = '/v1';
const DEFAULT_CHAT_MODEL = 'sensenova-6.8-flash-lite';
const DEFAULT_IMAGE_MODEL = '';
const DEFAULT_VIDEO_MODEL = '';

// ── CORS headers ────────────────────────────────────────────

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Api-Key',
  'Access-Control-Expose-Headers': 'Retry-After, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, X-Request-Id, CF-Ray',
  'Access-Control-Max-Age': '86400',
};

const RATE_LIMIT_HEADERS = [
  ['retry-after', 'Retry-After'],
  ['x-ratelimit-limit', 'X-RateLimit-Limit'],
  ['x-ratelimit-remaining', 'X-RateLimit-Remaining'],
  ['x-ratelimit-reset', 'X-RateLimit-Reset'],
  ['x-request-id', 'X-Request-Id'],
  ['cf-ray', 'CF-Ray'],
];

function corsResponse(status = 204) {
  return new Response(null, { status, headers: CORS_HEADERS });
}

function jsonResponse(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}

// ── Upstream config ─────────────────────────────────────────

function trimTrailingSlash(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}

function normalizePathPrefix(value) {
  if (value === undefined || value === null) return DEFAULT_PATH_PREFIX;
  const raw = String(value).trim();
  if (!raw || raw === '/') return '';
  return ('/' + raw.replace(/^\/+/, '')).replace(/\/+$/, '');
}

function getUpstreamConfig(env) {
  const baseUrl = trimTrailingSlash(env.AI_UPSTREAM_BASE_URL || DEFAULT_UPSTREAM_BASE_URL);
  const pathPrefix = normalizePathPrefix(env.AI_UPSTREAM_PATH_PREFIX);
  const apiKey = env.AI_UPSTREAM_API_KEY || env.SENSENOVA_API_KEY || env.AGNES_API_KEY || null;
  const models = {
    chat: String(env.AI_CHAT_MODEL || DEFAULT_CHAT_MODEL).trim(),
    image: String(env.AI_IMAGE_MODEL || DEFAULT_IMAGE_MODEL).trim(),
    video: String(env.AI_VIDEO_MODEL || DEFAULT_VIDEO_MODEL).trim(),
  };
  const allowClientKey = String(env.AI_ALLOW_CLIENT_KEY || '').toLowerCase() === 'true';

  return { baseUrl, pathPrefix, apiKey, models, allowClientKey };
}

function getBaseUrlError(baseUrl) {
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== 'https:') return 'AI_UPSTREAM_BASE_URL 必须使用 https://';
    return null;
  } catch {
    return 'AI_UPSTREAM_BASE_URL 不是合法 URL';
  }
}

function resolveApiKey(request, config) {
  if (config.allowClientKey) {
    const headerKey = request.headers.get('X-Api-Key');
    if (headerKey) return headerKey;
  }
  return config.apiKey;
}

// ── Upstream URL / endpoint helpers ────────────────────────

function stripApiPrefix(pathname) {
  return pathname.replace(/^\/api\/agnes/, '') || '/';
}

function stripVersionPrefix(pathname) {
  return pathname.replace(/^\/v1(?=\/|$)/, '') || '/';
}

function buildUpstreamUrl(pathname, config) {
  const upstreamPath = stripVersionPrefix(stripApiPrefix(pathname));
  let url = config.baseUrl;

  if (config.pathPrefix && !url.endsWith(config.pathPrefix)) {
    url += config.pathPrefix;
  }
  if (!upstreamPath.startsWith('/')) url += '/';

  return url + upstreamPath;
}

function getEndpointType(pathname) {
  const path = stripVersionPrefix(stripApiPrefix(pathname));

  if (path === '/chat/completions') return 'chat';
  if (path === '/images/generations') return 'image';
  if (path === '/videos' || path.startsWith('/videos/')) return 'video';
  return 'other';
}

function applyModelOverride(body, endpointType, config) {
  if (!body || endpointType === 'other') {
    return { body, isStream: false };
  }

  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { body, isStream: false };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { body, isStream: false };
  }

  const model = config.models[endpointType];
  if (model) {
    parsed.model = model;
    body = JSON.stringify(parsed);
  }

  return {
    body,
    isStream: endpointType === 'chat' && parsed.stream === true,
  };
}

function copyUpstreamHeaders(upstreamResponse, headers) {
  for (const [source, target] of RATE_LIMIT_HEADERS) {
    const value = upstreamResponse.headers.get(source);
    if (value) headers[target] = value;
  }
  return headers;
}

// ── Request proxy ───────────────────────────────────────────

async function proxyRequest(request, pathname, env) {
  const config = getUpstreamConfig(env);
  const baseUrlError = getBaseUrlError(config.baseUrl);
  if (baseUrlError) {
    return jsonResponse({ error: { message: baseUrlError, type: 'configuration_error' } }, 500);
  }

  const apiKey = resolveApiKey(request, config);
  if (!apiKey) {
    return jsonResponse({
      error: {
        message: 'AI_UPSTREAM_API_KEY 未配置。请通过 wrangler secret put AI_UPSTREAM_API_KEY 设置。',
        type: 'configuration_error',
      },
    }, 500);
  }

  const targetUrl = buildUpstreamUrl(pathname, config);
  const endpointType = getEndpointType(pathname);

  const upstreamHeaders = new Headers();
  upstreamHeaders.set('Authorization', `Bearer ${apiKey}`);
  upstreamHeaders.set('User-Agent', 'NodeCrypt-AI-Proxy/1.0');

  let body = null;
  if (request.method === 'POST') {
    body = await request.text();
    upstreamHeaders.set('Content-Type', 'application/json');
  }

  const applied = applyModelOverride(body, endpointType, config);
  body = applied.body;
  const isStream = applied.isStream;
  upstreamHeaders.set('Accept', isStream ? 'text/event-stream' : 'application/json');

  let upstreamResponse;
  try {
    upstreamResponse = await fetch(targetUrl, {
      method: request.method,
      headers: upstreamHeaders,
      body: body || undefined,
    });
  } catch (err) {
    return jsonResponse({
      error: {
        message: `上游请求失败: ${err.message}`,
        type: 'upstream_error',
      },
    }, 502);
  }

  // ── Streaming (SSE) handling ──
  if (isStream && upstreamResponse.ok && upstreamResponse.body) {
    const { readable, writable } = new TransformStream();
    upstreamResponse.body.pipeTo(writable).catch(() => {});

    return new Response(readable, {
      status: upstreamResponse.status,
      headers: copyUpstreamHeaders(upstreamResponse, {
        ...CORS_HEADERS,
        'Content-Type': upstreamResponse.headers.get('Content-Type') || 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no',
      }),
    });
  }

  // ── Regular response ──
  const respBody = await upstreamResponse.text();
  const contentType = upstreamResponse.headers.get('Content-Type') || 'application/json; charset=utf-8';

  if (upstreamResponse.status === 429) {
    const headers = copyUpstreamHeaders(upstreamResponse, {
      ...CORS_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    if (!headers['Retry-After']) headers['Retry-After'] = '60';

    console.warn('AI upstream rate limited', {
      host: new URL(targetUrl).host,
      retryAfter: upstreamResponse.headers.get('Retry-After') || null,
      cfRay: upstreamResponse.headers.get('cf-ray') || null,
    });

    return new Response(JSON.stringify({
      error: {
        message: 'AI 上游限流，请稍后重试。',
        type: 'rate_limit_error',
        code: 'UPSTREAM_429',
      },
    }), { status: 429, headers });
  }

  const cacheControl = request.method === 'GET' && endpointType === 'other'
    ? 'public, max-age=60'
    : 'no-store';

  return new Response(respBody, {
    status: upstreamResponse.status,
    headers: copyUpstreamHeaders(upstreamResponse, {
      ...CORS_HEADERS,
      'Content-Type': contentType,
      'Cache-Control': cacheControl,
    }),
  });
}

// ── Config endpoint ─────────────────────────────────────────

function getConfig(env) {
  const config = getUpstreamConfig(env);
  const baseUrlError = getBaseUrlError(config.baseUrl);
  let host = '';

  try {
    host = new URL(config.baseUrl).host;
  } catch {
    host = '';
  }

  const payload = {
    title: 'AI API Proxy',
    upstream: {
      host,
      path_prefix: config.pathPrefix,
      configured: !baseUrlError,
    },
    models: {
      text: config.models.chat ? [{ id: config.models.chat, name: config.models.chat }] : [],
      image: config.models.image ? [{ id: config.models.image, name: config.models.image }] : [],
      video: config.models.video ? [{ id: config.models.video, name: config.models.video }] : [],
    },
    endpoints: {
      chat: '/api/agnes/v1/chat/completions',
      image: '/api/agnes/v1/images/generations',
      video_create: '/api/agnes/v1/videos',
      video_poll: '/api/agnes/v1/videos/{id}',
      models: '/api/agnes/v1/models',
    },
    key_configured: !!config.apiKey,
    allow_client_key: config.allowClientKey,
  };

  if (baseUrlError) payload.error = baseUrlError;

  return jsonResponse(payload);
}

// ── Router ──────────────────────────────────────────────────

export async function handleAgnesRequest(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;

  // OPTIONS preflight
  if (request.method === 'OPTIONS') return corsResponse();

  // Config
  if (path === '/api/agnes/config') return getConfig(env);

  // Proxy everything else to the configured upstream
  return proxyRequest(request, path, env);
}
