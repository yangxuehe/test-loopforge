import http from 'node:http';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const MAX_BODY_BYTES = 8 * 1024;
const MIN_CHARS = 1;
const MAX_CHARS = 500;
const PREFIX = '[网页消息] ';

const DEFAULT_PORT = 3000;
const DEFAULT_HOST = '0.0.0.0';
const DEFAULT_RATE_LIMIT_MAX = 5;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60000;
const DEFAULT_FEISHU_TIMEOUT_MS = 10000;

function intEnv(value, fallback, min, max) {
  if (typeof value !== 'string' || value.trim() === '') return fallback;
  const parsed = Number(value.trim());
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) return fallback;
  return parsed;
}

/**
 * Build the runtime configuration from environment variables.
 * Only the variable name is ever surfaced on failure, never the webhook value.
 */
export function loadConfig(env = process.env) {
  const webhookUrl = typeof env.FEISHU_WEBHOOK_URL === 'string' ? env.FEISHU_WEBHOOK_URL.trim() : '';
  if (!webhookUrl) {
    throw new Error('missing or empty FEISHU_WEBHOOK_URL');
  }
  return {
    webhookUrl,
    port: intEnv(env.PORT, DEFAULT_PORT, 1, 65535),
    host: typeof env.HOST === 'string' && env.HOST.trim() !== '' ? env.HOST.trim() : DEFAULT_HOST,
    rateLimitMax: intEnv(env.RATE_LIMIT_MAX, DEFAULT_RATE_LIMIT_MAX, 1, Number.MAX_SAFE_INTEGER),
    rateLimitWindowMs: intEnv(env.RATE_LIMIT_WINDOW_MS, DEFAULT_RATE_LIMIT_WINDOW_MS, 1, Number.MAX_SAFE_INTEGER),
    feishuTimeoutMs: intEnv(env.FEISHU_TIMEOUT_MS, DEFAULT_FEISHU_TIMEOUT_MS, 1, Number.MAX_SAFE_INTEGER),
  };
}

function sendJson(res, status, payload, headers = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(body);
}

function sendError(req, res, status, code, message, headers = {}, extra = {}) {
  // Discard any unread request body so the response can be delivered cleanly.
  if (!req.readableEnded) req.resume();
  return sendJson(res, status, { ok: false, error: code, message, ...extra }, headers);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        settle(resolve, null);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => settle(resolve, Buffer.concat(chunks).toString('utf8')));
    req.on('error', (err) => settle(reject, err));
    req.on('aborted', () => settle(reject, new Error('request aborted')));
  });
}

/**
 * Send the message upstream exactly once. Any failure (network, timeout,
 * non-2xx, non-JSON, non-zero business code) is reported as `false`; details
 * are never propagated to the caller or the client.
 */
async function sendToFeishu(config, normalizedContent) {
  try {
    const response = await fetch(config.webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        msg_type: 'text',
        content: { text: PREFIX + normalizedContent },
      }),
      signal: AbortSignal.timeout(config.feishuTimeoutMs),
    });
    if (!response.ok) {
      await response.text().catch(() => {});
      return false;
    }
    let data;
    try {
      data = await response.json();
    } catch {
      return false;
    }
    if (data === null || typeof data !== 'object' || Array.isArray(data)) return false;
    return data.code === 0 || data.StatusCode === 0;
  } catch {
    return false;
  }
}

function createRateLimiter(config) {
  const hits = new Map(); // key -> ascending timestamps, bounded by rateLimitMax

  return {
    check(key, now = Date.now()) {
      const windowMs = config.rateLimitWindowMs;
      let timestamps = hits.get(key);
      if (!timestamps) {
        timestamps = [];
        hits.set(key, timestamps);
      }
      while (timestamps.length > 0 && timestamps[0] <= now - windowMs) {
        timestamps.shift();
      }
      if (timestamps.length >= config.rateLimitMax) {
        const retryAfterSeconds = Math.max(1, Math.ceil((timestamps[0] + windowMs - now) / 1000));
        return { allowed: false, retryAfterSeconds };
      }
      timestamps.push(now);
      return { allowed: true };
    },
    cleanup(now = Date.now()) {
      const windowMs = config.rateLimitWindowMs;
      for (const [key, timestamps] of hits) {
        while (timestamps.length > 0 && timestamps[0] <= now - windowMs) {
          timestamps.shift();
        }
        if (timestamps.length === 0) hits.delete(key);
      }
    },
  };
}

/**
 * Create an HTTP server for the page and the send API.
 * `config` comes from `loadConfig`; tests pass a mock webhook URL.
 */
export function createServer(config) {
  if (!config || typeof config.webhookUrl !== 'string' || config.webhookUrl.trim() === '') {
    throw new Error('createServer requires config.webhookUrl');
  }

  const indexHtml = readFileSync(fileURLToPath(new URL('./index.html', import.meta.url)));
  const limiter = createRateLimiter(config);

  const cleanupTimer = setInterval(() => limiter.cleanup(), Math.max(config.rateLimitWindowMs, 1000));
  cleanupTimer.unref();

  async function handle(req, res) {
    req.on('error', () => {});
    res.on('error', () => {});

    let pathname;
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch {
      return sendError(req, res, 404, 'NOT_FOUND', '未找到该地址');
    }

    const isApi = pathname === '/api/send';
    const isStatic = pathname === '/' || pathname === '/index.html';

    if (!isApi && !isStatic) {
      return sendError(req, res, 404, 'NOT_FOUND', '未找到该地址');
    }

    if (isStatic) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return sendError(req, res, 405, 'METHOD_NOT_ALLOWED', '不支持的请求方法', { Allow: 'GET, HEAD' });
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': indexHtml.length,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      return res.end(req.method === 'HEAD' ? undefined : indexHtml);
    }

    // --- POST /api/send -------------------------------------------------
    if (req.method !== 'POST') {
      return sendError(req, res, 405, 'METHOD_NOT_ALLOWED', '不支持的请求方法', { Allow: 'POST' });
    }

    // Rate limit before any content handling (FR-5).
    const decision = limiter.check(req.socket.remoteAddress || 'unknown');
    if (!decision.allowed) {
      return sendError(
        req,
        res,
        429,
        'RATE_LIMITED',
        `发送过于频繁，请 ${decision.retryAfterSeconds} 秒后重试`,
        { 'Retry-After': String(decision.retryAfterSeconds) },
        { retryAfterSeconds: decision.retryAfterSeconds },
      );
    }

    const contentType = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : '';
    if (contentType.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return sendError(req, res, 415, 'UNSUPPORTED_MEDIA_TYPE', '请求格式必须为 application/json');
    }

    const declared = req.headers['content-length'];
    if (declared !== undefined && Number(declared) > MAX_BODY_BYTES) {
      return sendError(req, res, 413, 'PAYLOAD_TOO_LARGE', '请求内容过大', { Connection: 'close' });
    }

    const raw = await readBody(req);
    if (raw === null) {
      return sendError(req, res, 413, 'PAYLOAD_TOO_LARGE', '请求内容过大', { Connection: 'close' });
    }

    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return sendError(req, res, 400, 'INVALID_JSON', '请求体不是合法的 JSON');
    }

    const content = body !== null && typeof body === 'object' && !Array.isArray(body) ? body.content : undefined;
    const normalized = typeof content === 'string' ? content.trim() : '';
    const length = Array.from(normalized).length;
    if (typeof content !== 'string' || length < MIN_CHARS || length > MAX_CHARS) {
      return sendError(req, res, 400, 'INVALID_CONTENT', '内容长度需在 1–500 字之间');
    }

    const sent = await sendToFeishu(config, normalized);
    if (!sent) {
      return sendError(req, res, 502, 'UPSTREAM_FAILED', '消息发送失败，请稍后重试');
    }
    return sendJson(res, 200, { ok: true });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      // Never leak stack traces, paths, request bodies or credentials.
      console.error('[error] internal failure:', err && err.name ? err.name : 'Error');
      if (res.destroyed || res.writableEnded) return;
      try {
        sendJson(res, 500, { ok: false, error: 'INTERNAL_ERROR', message: '服务内部错误，请稍后重试' });
      } catch {
        res.destroy();
      }
    });
  });

  server.on('close', () => clearInterval(cleanupTimer));
  return server;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

function main() {
  let config;
  try {
    config = loadConfig(process.env);
  } catch {
    console.error('[startup] missing or empty FEISHU_WEBHOOK_URL');
    process.exitCode = 1;
    return;
  }

  let server;
  try {
    server = createServer(config);
  } catch {
    console.error('[startup] failed to load index.html');
    process.exitCode = 1;
    return;
  }

  server.on('error', (err) => {
    console.error('[startup] failed to listen:', err && err.code ? err.code : 'UNKNOWN');
    process.exitCode = 1;
  });

  server.listen(config.port, config.host, () => {
    const address = server.address();
    console.log(`listening on http://${config.host}:${address.port}`);
  });
}

if (isMainModule()) {
  main();
}