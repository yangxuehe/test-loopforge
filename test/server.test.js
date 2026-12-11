import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

import { createServer, loadConfig } from '../server.js';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const SENTINEL = 'TEST-SENTINEL-9f3a';
// Built by concatenation so this test file never contains the literal hook path.
const HOOK_PATH_NEEDLE = 'open-apis' + '/bot/v2/hook/';

function mockUrl(port) {
  return `http://127.0.0.1:${port}/hook/${SENTINEL}`;
}

async function startMock(t) {
  const state = {
    requests: [],
    handler: () => ({ status: 200, body: { code: 0 } }),
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      state.requests.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      const spec = state.handler() || {};
      const timer = setTimeout(() => {
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(spec.status || 200, { 'Content-Type': 'application/json' });
        res.end(typeof spec.body === 'string' ? spec.body : JSON.stringify(spec.body ?? {}));
      }, spec.delay || 0);
      res.on('close', () => clearTimeout(timer));
    });
  });

  await new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', resolve);
    server.on('error', reject);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  return { state, port: server.address().port };
}

async function startApp(t, webhookUrl, overrides = {}) {
  const config = loadConfig({
    FEISHU_WEBHOOK_URL: webhookUrl,
    RATE_LIMIT_MAX: '50',
    RATE_LIMIT_WINDOW_MS: '60000',
    FEISHU_TIMEOUT_MS: '3000',
    ...overrides,
  });
  const server = createServer(config);
  await new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', resolve);
    server.on('error', reject);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

async function setup(t, overrides = {}) {
  const mock = await startMock(t);
  const app = await startApp(t, mockUrl(mock.port), overrides);
  return { mock, app };
}

function postJson(base, payload, headers = {}) {
  return fetch(`${base}/api/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  });
}

function rawRequest(base, { method = 'POST', path = '/api/send', headers = {}, body } = {}) {
  const url = new URL(path, base);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: url.hostname, port: url.port, path: url.pathname, method, headers },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }),
        );
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test('T01 GET / serves the HTML page without credentials', async (t) => {
  const { app } = await setup(t);
  const res = await fetch(`${app.base}/`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');

  const html = await res.text();
  assert.match(html, /<textarea[^>]*id="content"/);
  assert.match(html, /<button[^>]*id="send"/);
  assert.match(html, /role="status"/);
  assert.match(html, /aria-live="polite"/);
  assert.ok(!html.includes(SENTINEL));
  assert.ok(!html.includes(HOOK_PATH_NEEDLE));
});

test('T02 repository contains no webhook credential and ignores .env', async () => {
  const files = [
    'index.html',
    'server.js',
    'package.json',
    'README.md',
    '.env.example',
    '.gitignore',
    'test/server.test.js',
  ];
  for (const file of files) {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.ok(!text.includes(HOOK_PATH_NEEDLE), `${file} must not contain a bot hook path`);
    assert.ok(!/https?:\/\/open\.feishu\.cn/.test(text), `${file} must not contain a Feishu URL`);
  }

  const ignore = readFileSync(new URL('../.gitignore', import.meta.url), 'utf8');
  assert.ok(ignore.split('\n').map((line) => line.trim()).includes('.env'));

  const example = readFileSync(new URL('../.env.example', import.meta.url), 'utf8');
  assert.match(example, /^FEISHU_WEBHOOK_URL=/m);
  assert.ok(!/https?:\/\//.test(example));

  const tracked = spawnSync('git', ['-C', REPO_ROOT, 'ls-files', '--error-unmatch', '.env'], {
    encoding: 'utf8',
  });
  assert.notEqual(tracked.status, 0);
});

test('T03 one character is accepted and sent upstream once (AC-03)', async (t) => {
  const { mock, app } = await setup(t);
  const res = await postJson(app.base, { content: 'a' });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });

  assert.equal(mock.state.requests.length, 1);
  const payload = JSON.parse(mock.state.requests[0].body);
  assert.equal(payload.content.text, '[网页消息] a');
});

test('T04 500 characters are accepted and delivered intact (AC-04)', async (t) => {
  const { mock, app } = await setup(t);
  const content = 'x'.repeat(500);
  const res = await postJson(app.base, { content });
  assert.equal(res.status, 200);

  assert.equal(mock.state.requests.length, 1);
  const payload = JSON.parse(mock.state.requests[0].body);
  const sent = payload.content.text;
  assert.ok(sent.startsWith('[网页消息] '));
  assert.equal(Array.from(sent.slice('[网页消息] '.length)).length, 500);
});

test('T05 501 characters are rejected before any upstream call (AC-05)', async (t) => {
  const { mock, app } = await setup(t);
  const res = await postJson(app.base, { content: 'x'.repeat(501) });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.equal(body.error, 'INVALID_CONTENT');
  assert.equal(mock.state.requests.length, 0);
});

test('T06 empty, blank, missing and non-string content are rejected (AC-06)', async (t) => {
  const { mock, app } = await setup(t);
  const payloads = [{ content: '' }, { content: '   \n\t ' }, {}, { content: 123 }, { content: ['a'] }, { content: null }];

  for (const payload of payloads) {
    const res = await postJson(app.base, payload);
    assert.equal(res.status, 400, `payload ${JSON.stringify(payload)}`);
    const body = await res.json();
    assert.equal(body.error, 'INVALID_CONTENT');
  }
  assert.equal(mock.state.requests.length, 0);
});

test('T07 surrounding whitespace is trimmed and prefix spacing is exact (AC-07)', async (t) => {
  const { mock, app } = await setup(t);
  const res = await postJson(app.base, { content: '  hi  ' });
  assert.equal(res.status, 200);

  const payload = JSON.parse(mock.state.requests[0].body);
  assert.equal(payload.content.text, '[网页消息] hi');
});

test('T08 upstream payload shape is exact and only one call is made (AC-08)', async (t) => {
  const { mock, app } = await setup(t);
  const res = await postJson(app.base, { content: 'hello' });
  assert.equal(res.status, 200);

  assert.equal(mock.state.requests.length, 1);
  const request = mock.state.requests[0];
  assert.equal(request.method, 'POST');
  assert.match(request.headers['content-type'], /^application\/json/);
  assert.deepEqual(JSON.parse(request.body), {
    msg_type: 'text',
    content: { text: '[网页消息] hello' },
  });
});

test('T09 malformed JSON returns INVALID_JSON (AC-09)', async (t) => {
  const { mock, app } = await setup(t);
  const res = await postJson(app.base, '{');
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.error, 'INVALID_JSON');
  assert.equal(mock.state.requests.length, 0);
});

test('T10 non-JSON or missing Content-Type returns 415 (AC-10)', async (t) => {
  const { mock, app } = await setup(t);
  const body = JSON.stringify({ content: 'hi' });

  const plain = await rawRequest(app.base, {
    headers: { 'Content-Type': 'text/plain', 'Content-Length': String(Buffer.byteLength(body)) },
    body,
  });
  assert.equal(plain.status, 415);
  assert.equal(JSON.parse(plain.body).error, 'UNSUPPORTED_MEDIA_TYPE');

  const missing = await rawRequest(app.base, {
    headers: { 'Content-Length': String(Buffer.byteLength(body)) },
    body,
  });
  assert.equal(missing.status, 415);
  assert.equal(mock.state.requests.length, 0);
});

test('T11 bodies over 8 KiB return 413, both with and without Content-Length (AC-11)', async (t) => {
  const { mock, app } = await setup(t);
  const body = JSON.stringify({ content: 'a'.repeat(9000) });

  const withLength = await rawRequest(app.base, {
    headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)) },
    body,
  });
  assert.equal(withLength.status, 413);
  assert.equal(JSON.parse(withLength.body).error, 'PAYLOAD_TOO_LARGE');

  const chunked = await rawRequest(app.base, {
    headers: { 'Content-Type': 'application/json' },
    body,
  });
  assert.equal(chunked.status, 413);
  assert.equal(JSON.parse(chunked.body).error, 'PAYLOAD_TOO_LARGE');

  assert.equal(mock.state.requests.length, 0);
});

test('T12 GET /api/send returns 405 with Allow: POST (AC-12)', async (t) => {
  const { app } = await setup(t);
  const res = await fetch(`${app.base}/api/send`);
  assert.equal(res.status, 405);
  assert.equal(res.headers.get('allow'), 'POST');
  assert.equal((await res.json()).error, 'METHOD_NOT_ALLOWED');
});

test('T13 unknown paths return 404 (AC-13)', async (t) => {
  const { app } = await setup(t);
  const getRes = await fetch(`${app.base}/nope`);
  assert.equal(getRes.status, 404);
  assert.equal((await getRes.json()).error, 'NOT_FOUND');

  const postRes = await fetch(`${app.base}/nope`, { method: 'POST' });
  assert.equal(postRes.status, 404);
});

test('T14 upstream HTTP 500 maps to 502 without leaking details (AC-14)', async (t) => {
  const { mock, app } = await setup(t);
  mock.state.handler = () => ({ status: 500, body: { code: 0, detail: `upstream-${SENTINEL}` } });

  const res = await postJson(app.base, { content: 'hi' });
  assert.equal(res.status, 502);
  const text = await res.text();
  assert.equal(JSON.parse(text).error, 'UPSTREAM_FAILED');
  assert.ok(!text.includes(SENTINEL));
  assert.ok(!text.includes('upstream-'));
  assert.equal(mock.state.requests.length, 1);
});

test('T15 upstream business codes decide success; StatusCode:0 stays compatible (AC-15)', async (t) => {
  const { mock, app } = await setup(t);

  mock.state.handler = () => ({ status: 200, body: { code: 7 } });
  let res = await postJson(app.base, { content: 'hi' });
  assert.equal(res.status, 502);
  assert.equal((await res.json()).error, 'UPSTREAM_FAILED');

  mock.state.handler = () => ({ status: 200, body: { StatusCode: 7 } });
  res = await postJson(app.base, { content: 'hi' });
  assert.equal(res.status, 502);

  mock.state.handler = () => ({ status: 200, body: { StatusCode: 0 } });
  res = await postJson(app.base, { content: 'hi' });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
});

test('T16 upstream timeout returns 502 quickly and does not hang (AC-16)', async (t) => {
  const { mock, app } = await setup(t, { FEISHU_TIMEOUT_MS: '100' });
  mock.state.handler = () => ({ status: 200, body: { code: 0 }, delay: 500 });

  const started = Date.now();
  const res = await postJson(app.base, { content: 'slow' });
  const elapsed = Date.now() - started;

  assert.equal(res.status, 502);
  assert.equal((await res.json()).error, 'UPSTREAM_FAILED');
  assert.ok(elapsed < 1500, `expected a fast 502, took ${elapsed}ms`);
});

test('T17 sliding-window rate limit: first N pass, next 429 with Retry-After, then recovers (AC-17)', async (t) => {
  const { app } = await setup(t, { RATE_LIMIT_MAX: '2', RATE_LIMIT_WINDOW_MS: '1000' });

  assert.equal((await postJson(app.base, { content: 'one' })).status, 200);
  assert.equal((await postJson(app.base, { content: 'two' })).status, 200);

  const limited = await postJson(app.base, { content: 'three' });
  assert.equal(limited.status, 429);
  const retryAfterHeader = limited.headers.get('retry-after');
  assert.match(retryAfterHeader, /^\d+$/);
  assert.ok(Number(retryAfterHeader) >= 1);
  const limitedBody = await limited.json();
  assert.equal(limitedBody.error, 'RATE_LIMITED');
  assert.equal(limitedBody.retryAfterSeconds, Number(retryAfterHeader));

  await delay(1100);
  assert.equal((await postJson(app.base, { content: 'later' })).status, 200);
});

test('T18 startup without FEISHU_WEBHOOK_URL fails fast without printing values (AC-18)', () => {
  const env = { ...process.env };
  delete env.FEISHU_WEBHOOK_URL;

  const result = spawnSync(process.execPath, ['server.js'], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    timeout: 10000,
  });

  assert.equal(result.error, undefined);
  assert.notEqual(result.status, 0);
  const output = `${result.stdout || ''}${result.stderr || ''}`;
  assert.ok(output.includes('FEISHU_WEBHOOK_URL'));
  assert.ok(!output.includes(SENTINEL));
  assert.ok(!/https?:\/\//.test(output));
});

test('T19 error responses never leak credentials, stacks or absolute paths (AC-19)', async (t) => {
  const { mock, app } = await setup(t);
  mock.state.handler = () => ({ status: 500, body: { code: 0, detail: SENTINEL } });

  const texts = [];
  texts.push(await (await postJson(app.base, '{')).text());
  texts.push(await (await postJson(app.base, { content: '' })).text());
  texts.push(
    (await rawRequest(app.base, {
      headers: { 'Content-Type': 'text/plain', 'Content-Length': '2' },
      body: '{}',
    })).body,
  );
  texts.push(await (await postJson(app.base, { content: 'hi' })).text());

  const limited = await setup(t, { RATE_LIMIT_MAX: '1', RATE_LIMIT_WINDOW_MS: '60000' });
  await postJson(limited.app.base, { content: 'one' });
  texts.push(await (await postJson(limited.app.base, { content: 'two' })).text());

  for (const text of texts) {
    assert.ok(!text.includes(SENTINEL), 'response must not contain the webhook path');
    assert.ok(!text.includes('at '), 'response must not contain a stack trace');
    assert.ok(!text.includes(REPO_ROOT), 'response must not contain an absolute path');
  }
});

test('T21 frontend only calls same-origin /api/send and implements the required states (AC-21)', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

  assert.ok(html.includes("fetch('/api/send'"));
  assert.ok(!html.includes('open.feishu.cn'));
  assert.ok(!/https?:\/\//.test(html), 'page must not load external resources');
  assert.ok(!/https?:\/\/[^\s"']+/.test(html));

  assert.ok(html.includes('inFlight'));
  assert.ok(html.includes('内容不能超过 500 字'));
  assert.ok(html.includes('发送成功'));
  assert.ok(html.includes('发送失败'));
  assert.ok(html.includes('disabled'));
  assert.ok(html.includes('trim()'));
  assert.ok(html.includes('Array.from'));
});

test('T22 Unicode code-point boundaries match frontend and backend (AC-04/AC-05)', async (t) => {
  const { mock, app } = await setup(t);

  const res500 = await postJson(app.base, { content: '😀'.repeat(500) });
  assert.equal(res500.status, 200);
  assert.equal(mock.state.requests.length, 1);
  const payload = JSON.parse(mock.state.requests[0].body);
  assert.equal(Array.from(payload.content.text.slice('[网页消息] '.length)).length, 500);

  mock.state.requests.length = 0;
  const res501 = await postJson(app.base, { content: '😀'.repeat(501) });
  assert.equal(res501.status, 400);
  assert.equal((await res501.json()).error, 'INVALID_CONTENT');
  assert.equal(mock.state.requests.length, 0);
});

test('T23 non-POST methods do not consume the rate-limit quota', async (t) => {
  const { app } = await setup(t, { RATE_LIMIT_MAX: '1', RATE_LIMIT_WINDOW_MS: '60000' });

  assert.equal((await fetch(`${app.base}/api/send`)).status, 405);
  assert.equal((await postJson(app.base, { content: 'first' })).status, 200);
  assert.equal((await postJson(app.base, { content: 'second' })).status, 429);
});