'use strict';

const http = require('http');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const { WebSocketServer, WebSocket } = require('ws');
const { rewriteHtml, rewriteCss, rewriteLocation, rewriteCookie } = require('./rewrite');

const PORT = Number(process.env.PORT) || 4000;
const MAX_TUNNELS = 200;
const MAX_TUNNELS_PER_IP = 8;
const MAX_BODY = 10 * 1024 * 1024;
const MAX_PENDING_PER_TUNNEL = 8;
const MAX_INFLIGHT = 8;
const REQUEST_TIMEOUT_MS = 30000;
const HEARTBEAT_MS = 25000;
const ID_RE = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;

const tunnels = new Map();
let inflight = 0;

const httpLimiter = createLimiter(300, 60_000);
const wsLimiter = createLimiter(30, 60_000);

function createLimiter(limit, windowMs) {
  const hits = new Map();
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [key, bucket] of hits) {
      if (now >= bucket.reset) hits.delete(key);
    }
  }, windowMs);
  if (typeof timer.unref === 'function') timer.unref();

  return (key) => {
    const now = Date.now();
    const bucket = hits.get(key);
    if (!bucket || now >= bucket.reset) {
      hits.set(key, { count: 1, reset: now + windowMs });
      return true;
    }
    bucket.count += 1;
    return bucket.count <= limit;
  };
}

function peerIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (forwarded) {
    const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded;
    const parts = String(raw).split(',').map((part) => part.trim()).filter(Boolean);
    if (parts.length) return parts[parts.length - 1];
  }
  return req.socket?.remoteAddress || 'unknown';
}

function generateId() {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.randomBytes(6);
  let id = '';
  for (const byte of bytes) id += alphabet[byte % alphabet.length];
  return id;
}

function allocateId() {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const id = generateId();
    if (!tunnels.has(id)) return id;
  }
  return null;
}

function tunnelsForIp(ip) {
  let count = 0;
  for (const tunnel of tunnels.values()) {
    if (tunnel.ip === ip) count += 1;
  }
  return count;
}

function splitTunnelPath(originalUrl) {
  const queryIndex = originalUrl.indexOf('?');
  const pathname = queryIndex === -1 ? originalUrl : originalUrl.slice(0, queryIndex);
  const query = queryIndex === -1 ? '' : originalUrl.slice(queryIndex + 1);
  const match = pathname.match(/^\/t\/([A-Za-z0-9-]+)(\/.*)?$/);
  if (!match) return null;
  return {
    tunnelId: match[1].toLowerCase(),
    path: match[2] && match[2].length ? match[2] : '/',
    query,
  };
}

function publicBase(req) {
  const protoHeader = req.headers['x-forwarded-proto'];
  const proto = String(Array.isArray(protoHeader) ? protoHeader[0] : protoHeader || 'http').split(',')[0].trim();
  const hostHeader = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`;
  const host = String(Array.isArray(hostHeader) ? hostHeader[0] : hostHeader).split(',')[0].trim();
  return `${proto}://${host}`;
}

function rejectSocket(ws, code, message) {
  const payload = JSON.stringify({ type: 'error', message });
  const kill = setTimeout(() => {
    try { ws.terminate(); } catch { /* already gone */ }
  }, 1000);
  if (typeof kill.unref === 'function') kill.unref();
  try {
    ws.send(payload, () => {
      clearTimeout(kill);
      try { ws.close(code, message.slice(0, 120)); } catch { /* ignore */ }
    });
  } catch {
    clearTimeout(kill);
    try { ws.close(code, message.slice(0, 120)); } catch { /* ignore */ }
  }
}

function startHeartbeat(ws) {
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });
  const timer = setInterval(() => {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (!ws.isAlive) {
      ws.terminate();
      return;
    }
    ws.isAlive = false;
    try {
      ws.ping();
    } catch {
      ws.terminate();
    }
  }, HEARTBEAT_MS);
  if (typeof timer.unref === 'function') timer.unref();
  ws.on('close', () => clearInterval(timer));
}

function failPending(tunnel, error) {
  for (const pending of tunnel.pending.values()) {
    clearTimeout(pending.timer);
    pending.reject(error);
  }
  tunnel.pending.clear();
}

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
  'accept-encoding',
  'te',
  'trailer',
]);

function outgoingHeaders(req) {
  const headers = {};
  const extra = new Set();
  if (req.headers.connection) {
    String(req.headers.connection).split(',').forEach((token) => extra.add(token.trim().toLowerCase()));
  }
  for (const [name, value] of Object.entries(req.headers)) {
    const lower = name.toLowerCase();
    if (HOP_BY_HOP.has(lower) || extra.has(lower)) continue;
    headers[lower] = value;
  }
  headers['x-forwarded-for'] = req.ip || peerIp(req);
  headers['x-forwarded-proto'] = req.protocol || 'http';
  headers['x-forwarded-host'] = req.headers.host || '';
  return headers;
}

function applyResponseHeaders(res, headers, tunnelId) {
  const prefix = `/t/${tunnelId}`;
  const skip = new Set([
    'connection',
    'keep-alive',
    'proxy-connection',
    'transfer-encoding',
    'upgrade',
    'content-length',
    'te',
    'trailer',
  ]);
  for (const [name, value] of Object.entries(headers || {})) {
    const lower = name.toLowerCase();
    if (skip.has(lower) || value == null) continue;
    try {
      if (lower === 'location') {
        res.setHeader(name, rewriteLocation(value, prefix));
      } else if (lower === 'set-cookie') {
        const list = (Array.isArray(value) ? value : [value]).map((cookie) => rewriteCookie(cookie, prefix));
        res.setHeader(name, list);
      } else {
        res.setHeader(name, value);
      }
    } catch {
      // Drop headers Node refuses (for example values with CR/LF).
    }
  }
}

function contentTypeOf(headers) {
  const raw = headers && (headers['content-type'] || headers['Content-Type']);
  if (!raw) return '';
  return String(Array.isArray(raw) ? raw[0] : raw).toLowerCase();
}

function isGzip(buffer) {
  return buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b;
}

function waitForResponse(tunnel, requestId) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      tunnel.pending.delete(requestId);
      const error = new Error('timeout');
      error.code = 'TIMEOUT';
      reject(error);
    }, REQUEST_TIMEOUT_MS);
    tunnel.pending.set(requestId, { resolve, reject, timer });
  });
}

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

app.get('/', (_req, res) => {
  res.json({
    name: 'BeamPort',
    health: '/health',
    register: '/register',
    tunnels: '/t/<tunnelId>/',
  });
});

app.use('/health', cors());
app.get('/health', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    status: 'ok',
    activeTunnels: tunnels.size,
    uptime: Math.floor(process.uptime()),
  });
});

const rawBody = express.raw({ type: () => true, limit: MAX_BODY });
app.use((req, res, next) => {
  if (req.path !== '/t' && !req.path.startsWith('/t/')) return next();
  return rawBody(req, res, next);
});

app.use((req, res, next) => {
  if (req.path === '/t' || req.path === '/t/') {
    res.status(404).json({ error: 'Missing tunnel id', hint: 'Open /t/<tunnelId>/' });
    return;
  }

  const parsed = splitTunnelPath(req.originalUrl);
  if (!parsed) {
    next();
    return;
  }

  proxyTunnel(req, res, parsed).catch(next);
});

async function proxyTunnel(req, res, parsed) {
  if (!httpLimiter(req.ip || peerIp(req))) {
    res.status(429).json({ error: 'Too many requests' });
    return;
  }

  const tunnel = tunnels.get(parsed.tunnelId);
  if (!tunnel || tunnel.ws.readyState !== WebSocket.OPEN) {
    res.status(404).json({ error: 'Tunnel not found', tunnelId: parsed.tunnelId });
    return;
  }
  if (tunnel.pending.size >= MAX_PENDING_PER_TUNNEL || inflight >= MAX_INFLIGHT) {
    res.status(429).json({ error: 'Too many in-flight requests' });
    return;
  }

  const bodyBuffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const requestId = crypto.randomUUID();
  const payload = {
    type: 'request',
    requestId,
    method: req.method,
    path: parsed.path,
    query: parsed.query,
    headers: outgoingHeaders(req),
    body: bodyBuffer.length ? bodyBuffer.toString('base64') : null,
  };

  inflight += 1;
  const started = Date.now();
  try {
    const pending = waitForResponse(tunnel, requestId);
    try {
      tunnel.ws.send(JSON.stringify(payload), (error) => {
        if (!error) return;
        const waiting = tunnel.pending.get(requestId);
        if (!waiting) return;
        clearTimeout(waiting.timer);
        tunnel.pending.delete(requestId);
        waiting.reject(error);
      });
    } catch (error) {
      const waiting = tunnel.pending.get(requestId);
      if (waiting) {
        clearTimeout(waiting.timer);
        tunnel.pending.delete(requestId);
      }
      throw error;
    }

    const responseMsg = await pending;
    if (res.headersSent) return;

    let body = Buffer.from(responseMsg.body || '', 'base64');
    if (body.length > MAX_BODY) {
      res.status(502).json({ error: 'Upstream response too large' });
      return;
    }

    const headers = { ...(responseMsg.headers || {}) };
    const type = contentTypeOf(headers);
    const rewritable =
      (type.includes('text/html') || type.includes('text/css')) && body.length && !isGzip(body);
    if (rewritable) {
      const text = body.toString('utf8');
      body = Buffer.from(
        type.includes('text/html') ? rewriteHtml(text, parsed.tunnelId) : rewriteCss(text, parsed.tunnelId),
      );
      for (const key of Object.keys(headers)) {
        const lower = key.toLowerCase();
        if (lower === 'content-encoding' || lower === 'content-length') delete headers[key];
      }
    }

    const statusCode = Number(responseMsg.status);
    const status = Number.isInteger(statusCode) && statusCode >= 100 && statusCode <= 599 ? statusCode : 502;
    res.status(status);
    applyResponseHeaders(res, headers, parsed.tunnelId);
    res.setHeader('content-length', body.length);
    console.log(`${req.method} /t/${parsed.tunnelId}${parsed.path} ${status} ${Date.now() - started}ms`);
    res.end(body);
  } catch (error) {
    if (res.headersSent) return;
    const status = error.code === 'TIMEOUT' ? 504 : 502;
    const message = error.code === 'TIMEOUT' ? 'Gateway Timeout' : 'Bad Gateway';
    console.log(`${req.method} /t/${parsed.tunnelId}${parsed.path} ${status} ${Date.now() - started}ms`);
    res.status(status).json({ error: message });
  } finally {
    inflight -= 1;
  }
}

app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

app.use((err, _req, res, _next) => {
  if (res.headersSent) return;
  if (err.type === 'entity.too.large' || err.status === 413) {
    res.status(413).json({ error: 'Payload too large', limit: '10mb' });
    return;
  }
  console.error(err);
  res.status(500).json({ error: 'Internal error' });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true, maxPayload: 20 * 1024 * 1024 });

server.on('upgrade', (req, socket, head) => {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    socket.destroy();
    return;
  }

  if (url.pathname !== '/register') {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }

  const ip = peerIp(req);
  if (!wsLimiter(ip)) {
    socket.write('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req, url, ip);
  });
});

wss.on('connection', (ws, req, url, ip) => {
  const requested = (url.searchParams.get('id') || '').trim().toLowerCase();
  let tunnelId = requested;

  if (requested) {
    if (!ID_RE.test(requested)) {
      rejectSocket(
        ws,
        4400,
        'Tunnel id must be 3-40 characters: letters, numbers, and hyphens, and must start and end with a letter or number.',
      );
      return;
    }
    if (tunnels.has(requested)) {
      rejectSocket(
        ws,
        4409,
        `Tunnel id "${requested}" is already in use. Choose another id or disconnect the existing client.`,
      );
      return;
    }
  } else if (tunnels.size >= MAX_TUNNELS) {
    rejectSocket(ws, 4409, 'Relay is at capacity. Try again shortly.');
    return;
  } else {
    tunnelId = allocateId();
    if (!tunnelId) {
      rejectSocket(ws, 4409, 'Could not allocate a tunnel id. Try again.');
      return;
    }
  }

  if (tunnels.size >= MAX_TUNNELS) {
    rejectSocket(ws, 4409, 'Relay is at capacity. Try again shortly.');
    return;
  }
  if (tunnelsForIp(ip) >= MAX_TUNNELS_PER_IP) {
    rejectSocket(ws, 4409, 'Too many tunnels from this address. Close one and try again.');
    return;
  }

  const tunnel = { ws, pending: new Map(), createdAt: Date.now(), ip };
  tunnels.set(tunnelId, tunnel);
  startHeartbeat(ws);

  const base = publicBase(req);
  const publicUrl = `${base}/t/${tunnelId}/`;
  ws.send(JSON.stringify({ type: 'registered', tunnelId, publicUrl }));
  console.log(`tunnel open ${tunnelId} ${publicUrl}`);

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'ping') {
      ws.isAlive = true;
      try { ws.send(JSON.stringify({ type: 'pong' })); } catch { /* closing */ }
      return;
    }

    if (msg.type !== 'response' || !msg.requestId) return;
    const pending = tunnel.pending.get(msg.requestId);
    if (!pending) return;
    clearTimeout(pending.timer);
    tunnel.pending.delete(msg.requestId);

    if (typeof msg.body === 'string' && msg.body.length > 14_000_000) {
      pending.resolve({
        status: 502,
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: Buffer.from(JSON.stringify({ error: 'Upstream response too large' })).toString('base64'),
      });
      return;
    }
    pending.resolve(msg);
  });

  const remove = () => {
    if (tunnels.get(tunnelId)?.ws === ws) tunnels.delete(tunnelId);
    failPending(tunnel, Object.assign(new Error('closed'), { code: 'CLOSED' }));
    console.log(`tunnel close ${tunnelId}`);
  };
  ws.on('close', remove);
  ws.on('error', () => { /* close performs cleanup */ });
});

server.requestTimeout = 60000;
server.headersTimeout = 65000;
server.keepAliveTimeout = 75000;

server.on('error', (error) => {
  console.error(error.message);
  process.exit(1);
});

server.listen(PORT, () => {
  console.log(`BeamPort relay listening on port ${PORT}`);
});

function shutdown() {
  server.close();
  for (const [id, tunnel] of tunnels) {
    try { tunnel.ws.close(1001, 'relay shutting down'); } catch { /* ignore */ }
    tunnels.delete(id);
    failPending(tunnel, Object.assign(new Error('shutdown'), { code: 'CLOSED' }));
  }
  setTimeout(() => process.exit(0), 300).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
