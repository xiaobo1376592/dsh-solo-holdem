/**
 * 一人德州 · 牌桌 — Host 半。
 * 只做一件事：在本机回环的 DSH WebServer 上代转“模型点睛”请求，避开浏览器 CORS。
 * 不读写 DSH 对话/文件，不落盘，不记录请求体、提示词或 API Key。
 */
export const inject = ['webServer'];

const ROUTE = '/api/solo-holdem/complete';
const MAX_BODY = 64 * 1024;
const MAX_RESPONSE = 256 * 1024;

function fail(res, status, code, message) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify({ error: { code, message } }));
}

function loopbackAddress(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function localOrigin(origin) {
  try {
    const u = new URL(origin);
    return (u.protocol === 'http:' || u.protocol === 'https:') && (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1' || u.hostname === '[::1]');
  } catch (e) { return false; }
}

/** 导出处理函数便于不启动 DSH 的本地验证。 */
export function createProxyHandler(options) {
  const opts = options || {};
  const fetchImpl = opts.fetch || fetch;
  return async function soloHoldemProxy(req, res) {
    if (!req.socket || !loopbackAddress(req.socket.remoteAddress)) return fail(res, 403, 'local_only', '这个接口只接受本机回环请求');
    if (req.headers.origin && !localOrigin(req.headers.origin)) return fail(res, 403, 'bad_origin', '请求来源不是本机页面');
    if (req.method !== 'POST') return fail(res, 405, 'method', '只接受 POST');
    if (!/^application\/json(?:\s*;|$)/i.test(String(req.headers['content-type'] || ''))) return fail(res, 415, 'content_type', '需要 application/json');
    let size = 0; const chunks = [];
    try {
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_BODY) return fail(res, 413, 'too_large', '请求过大');
        chunks.push(chunk);
      }
    } catch (e) { return fail(res, 400, 'read', '读取请求失败'); }
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (e) { return fail(res, 400, 'json', '请求不是有效 JSON'); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return fail(res, 400, 'json', '请求格式无效');

    let endpoint;
    try { endpoint = new URL(String(body.endpoint || '')); } catch (e) { return fail(res, 400, 'config', '模型接口地址无效'); }
    if (!/^https?:$/.test(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.hash || endpoint.pathname.startsWith('/api/solo-holdem/')) {
      return fail(res, 400, 'config', '模型接口地址不符合要求');
    }
    const model = typeof body.model === 'string' ? body.model.trim() : '';
    if (!model || model.length > 160) return fail(res, 400, 'config', '模型名无效');
    const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
    if (apiKey.length > 512) return fail(res, 400, 'config', 'API Key 过长');
    const loopback = endpoint.hostname === 'localhost' || endpoint.hostname === '127.0.0.1' || endpoint.hostname === '::1' || endpoint.hostname === '[::1]';
    if (!loopback && !apiKey) return fail(res, 400, 'auth', '未配置 API Key');
    const messages = body.messages;
    if (!Array.isArray(messages) || messages.length < 1 || messages.length > 4) return fail(res, 400, 'messages', '消息格式无效');
    let chars = 0;
    for (const m of messages) {
      if (!m || (m.role !== 'system' && m.role !== 'user') || typeof m.content !== 'string') return fail(res, 400, 'messages', '消息格式无效');
      chars += m.content.length;
    }
    if (chars > 48000) return fail(res, 413, 'messages', '上下文过长');
    const timeout = Math.max(2000, Math.min(30000, Number(body.timeoutMs) || 7000));

    const controller = new AbortController(); let timedOut = false;
    const timer = setTimeout(function () { timedOut = true; controller.abort(); }, timeout);
    const onClose = function () { if (!res.writableEnded) controller.abort(); };
    res.on('close', onClose);
    let upstream, text;
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (apiKey) headers.Authorization = 'Bearer ' + apiKey;
      upstream = await fetchImpl(endpoint.href, {
        method: 'POST', headers: headers, signal: controller.signal,
        body: JSON.stringify({ model: model, messages: messages, temperature: 0.85, max_tokens: 90, stream: false })
      });
      text = await upstream.text();
    } catch (e) {
      if (!res.writableEnded && !res.destroyed) {
        if (timedOut) fail(res, 504, 'timeout', '模型接口超时');
        else fail(res, 502, 'upstream', '模型接口连接失败');
      }
      return;
    } finally {
      clearTimeout(timer); res.removeListener('close', onClose);
    }
    if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE) return fail(res, 502, 'too_large', '模型接口回包过大');
    if (res.writableEnded || res.destroyed) return;
    res.writeHead(upstream.status || 502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(text);
  };
}

export function apply(ctx) {
  const webServer = ctx.webServer ?? (ctx.get && ctx.get('webServer'));
  if (!webServer || typeof webServer.register !== 'function') return;
  const handler = createProxyHandler();
  ctx.effect(function () { return webServer.register({ kind: 'exact', path: ROUTE, handler: handler }); }, 'solo-holdem-model-proxy');
}
