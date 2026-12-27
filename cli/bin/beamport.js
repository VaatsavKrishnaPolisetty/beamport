#!/usr/bin/env node
'use strict';

const http = require('http');
const { WebSocket } = require('ws');

const DEFAULT_SERVER = process.env.BEAMPORT_SERVER || 'ws://localhost:4000';
const ID_RE = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;
const HEARTBEAT_MS = 25000;

const enabled = process.stdout.isTTY && !process.env.NO_COLOR;
const c = enabled
  ? {
      reset: '\x1b[0m',
      bold: '\x1b[1m',
      dim: '\x1b[2m',
      cyan: '\x1b[36m',
      green: '\x1b[32m',
      yellow: '\x1b[33m',
      red: '\x1b[31m',
      gray: '\x1b[90m',
    }
  : {
      reset: '',
      bold: '',
      dim: '',
      cyan: '',
      green: '',
      yellow: '',
      red: '',
      gray: '',
    };

function usage() {
  console.log(`
${c.bold}beamport${c.reset} — path-based localhost tunnel

${c.bold}Usage${c.reset}
  beamport --port <number> [--server <ws-url>] [--subdomain <id>]

${c.bold}Options${c.reset}
  --port, -p       Local port to forward (required)
  --server, -s     Relay WebSocket URL (default: ${DEFAULT_SERVER})
  --subdomain      Custom tunnel id, 3-40 letters, numbers, and hyphens
  --help, -h       Show this help

${c.bold}Environment${c.reset}
  BEAMPORT_SERVER  Default relay when --server is omitted
`);
}

function parseArgs(argv) {
  const opts = { port: null, server: DEFAULT_SERVER, subdomain: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      i += 1;
      return argv[i];
    };
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--port' || arg === '-p') opts.port = next();
    else if (arg.startsWith('--port=')) opts.port = arg.slice('--port='.length);
    else if (arg === '--server' || arg === '-s') opts.server = next();
    else if (arg.startsWith('--server=')) opts.server = arg.slice('--server='.length);
    else if (arg === '--subdomain') opts.subdomain = next();
    else if (arg.startsWith('--subdomain=')) opts.subdomain = arg.slice('--subdomain='.length);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

function registerUrl(server, subdomain) {
  let url;
  try {
    url = new URL(server);
  } catch {
    throw new Error(`Invalid --server URL: ${server}`);
  }
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    throw new Error('--server must start with ws:// or wss://');
  }
  if (!url.pathname || url.pathname === '/') url.pathname = '/register';
  if (subdomain) url.searchParams.set('id', subdomain);
  return url.toString();
}

function statusColor(status) {
  if (status >= 500) return c.red;
  if (status >= 400) return c.yellow;
  if (status >= 300) return c.cyan;
  return c.green;
}

function forward(port, msg) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (response) => {
      if (settled) return;
      settled = true;
      resolve(response);
    };

    const headers = {};
    for (const [name, value] of Object.entries(msg.headers || {})) {
      const lower = name.toLowerCase();
      if (['host', 'content-length', 'connection', 'transfer-encoding', 'accept-encoding'].includes(lower)) continue;
      headers[lower] = value;
    }

    const body = msg.body ? Buffer.from(msg.body, 'base64') : null;
    headers.host = `127.0.0.1:${port}`;
    if (body) headers['content-length'] = body.length;

    const path = msg.query ? `${msg.path || '/'}?${msg.query}` : (msg.path || '/');
    const req = http.request({
      protocol: 'http:',
      hostname: '127.0.0.1',
      port,
      method: msg.method || 'GET',
      path,
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        finish({
          type: 'response',
          requestId: msg.requestId,
          status: res.statusCode || 502,
          headers: res.headers,
          body: buf.toString('base64'),
        });
      });
    });

    req.setTimeout(25000, () => {
      req.destroy(new Error('local request timed out'));
    });

    req.on('error', (error) => {
      const payload = Buffer.from(JSON.stringify({
        error: 'Local service unavailable',
        message: error.message,
      }));
      finish({
        type: 'response',
        requestId: msg.requestId,
        status: 502,
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: payload.toString('base64'),
      });
    });

    if (body) req.write(body);
    req.end();
  });
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`${c.red}${error.message}${c.reset}`);
    usage();
    process.exit(1);
  }

  if (opts.help) {
    usage();
    process.exit(0);
  }

  const port = Number(opts.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`${c.red}--port is required and must be an integer from 1 to 65535.${c.reset}`);
    usage();
    process.exit(1);
  }

  const subdomain = opts.subdomain ? String(opts.subdomain).trim().toLowerCase() : null;
  if (subdomain && !ID_RE.test(subdomain)) {
    console.error(`${c.red}--subdomain must be 3-40 characters: letters, numbers, and hyphens.${c.reset}`);
    process.exit(1);
  }

  let endpoint;
  try {
    endpoint = registerUrl(opts.server, subdomain);
  } catch (error) {
    console.error(`${c.red}${error.message}${c.reset}`);
    process.exit(1);
  }

  console.log('');
  console.log(`  ${c.bold}BeamPort${c.reset}`);
  console.log(`  ${c.dim}forwarding${c.reset}  http://127.0.0.1:${port}`);
  console.log(`  ${c.dim}relay${c.reset}       ${endpoint}`);
  console.log('');

  let socket = null;
  let shuttingDown = false;
  let explained = false;
  let attempt = 0;
  let reconnectTimer = null;
  let heartbeatTimer = null;

  function fail(message) {
    if (!explained && message) console.error(`  ${c.red}${message}${c.reset}`);
    explained = true;
    process.exit(1);
  }

  function connect() {
    const ws = new WebSocket(endpoint, { maxPayload: 20 * 1024 * 1024, handshakeTimeout: 15000 });
    socket = ws;

    ws.on('open', () => {
      attempt = 0;
    });

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }

      if (msg.type === 'pong') return;

      if (msg.type === 'registered') {
        console.log(`  ${c.dim}public${c.reset}      ${c.bold}${c.cyan}${msg.publicUrl}${c.reset}`);
        console.log(`  ${c.dim}press Ctrl+C to close${c.reset}`);
        console.log('');
        return;
      }

      if (msg.type === 'error') {
        explained = true;
        console.error(`  ${c.red}${msg.message}${c.reset}`);
        return;
      }

      if (msg.type !== 'request') return;

      const started = Date.now();
      const shown = msg.query ? `${msg.path}?${msg.query}` : msg.path;
      forward(port, msg).then((response) => {
        const ms = Date.now() - started;
        console.log(`  ${c.bold}${msg.method}${c.reset} ${shown}  ${statusColor(response.status)}${response.status}${c.reset} ${c.gray}${ms}ms${c.reset}`);
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(response));
        }
      }).catch((error) => {
        console.error(`  ${c.red}${msg.method} ${shown} failed: ${error.message}${c.reset}`);
      });
    });

    ws.on('close', (code, reasonBuf) => {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
      if (shuttingDown) return;
      if (code === 4400 || code === 4409) {
        const reason = reasonBuf ? reasonBuf.toString() : '';
        fail(reason);
        return;
      }
      const delay = Math.min(15000, 1000 * 2 ** attempt);
      attempt += 1;
      console.log(`  ${c.yellow}connection lost, retrying in ${Math.round(delay / 1000)}s${c.reset}`);
      reconnectTimer = setTimeout(connect, delay);
    });

    ws.on('error', () => {
      // The close handler decides whether to retry.
    });

    clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'ping' }));
      }
    }, HEARTBEAT_MS);
  }

  function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    clearTimeout(reconnectTimer);
    clearInterval(heartbeatTimer);
    console.log(`\n  ${c.dim}closing tunnel${c.reset}`);
    if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
      try { socket.close(1000, 'client shutdown'); } catch { /* ignore */ }
    }
    setTimeout(() => process.exit(0), 150);
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  connect();
}

main();
