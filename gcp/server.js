// Google Cloud Run 独立版：纯 Node.js，零外部进程，同时提供 VLESS + WS 与 VLESS + XHTTP。
// 不含优选列表，仅下发原生域名节点。
// 同一端口通过首字节嗅探同时支持 HTTP/1.1（含 WebSocket）与明文 HTTP/2（h2c，兼容 Cloud Run --use-http2）。
//
// 环境变量：
//   u / UUID     必填，标准 UUID
//   PORT         监听端口，默认 8080（Cloud Run 自动注入）
//   WS_PATH      WebSocket 路径，默认 /
//   XHTTP_PATH   XHTTP 路径，默认 /xhttp
//   XHTTP_MODE    订阅里 XHTTP 节点的默认 mode，默认 auto（可选 packet-up / stream-up / stream-one）
//   SUB_HOST      订阅里写的域名，默认从请求头自动提取
//   KEEPALIVE_SEC 内部自请求保活间隔秒数，默认 240（填 0 或 no 关闭）
//   KEEPALIVE_URL 自定义保活请求地址，默认 https://<SUB_HOST 或首访域名>/healthz
const http = require('http');
const https = require('https');
const http2 = require('http2');
const net = require('net');
const dgram = require('dgram');
const { Duplex, PassThrough } = require('stream');
const { WebSocketServer, createWebSocketStream } = require('ws');

const UUID = (process.env.u || process.env.U || process.env.UUID || '').trim().toLowerCase();
if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(UUID)) {
  console.error('环境变量 u（或 UUID）缺失或格式不对');
  process.exit(1);
}
const UUID_BYTES = Buffer.from(UUID.replace(/-/g, ''), 'hex');
const PORT = Number(process.env.PORT || 8080);

function normalizePath(p, fallback) {
  let s = String(p || fallback).trim();
  if (!s.startsWith('/')) s = '/' + s;
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s;
}

const WS_PATH = normalizePath(process.env.WS_PATH, '/');
const XHTTP_PATH = normalizePath(process.env.XHTTP_PATH, '/xhttp');
const XHTTP_PREFIX = XHTTP_PATH === '/' ? '/' : XHTTP_PATH + '/';
const XHTTP_MODE = (process.env.XHTTP_MODE || 'auto').trim().toLowerCase();
const EARLY_DATA = 2048;

const KEEPALIVE_RAW = String(process.env.KEEPALIVE_SEC ?? '240').trim().toLowerCase();
const KEEPALIVE_SEC = (KEEPALIVE_RAW === 'no' || KEEPALIVE_RAW === 'false' || KEEPALIVE_RAW === '0')
  ? 0
  : Math.max(1, Number(KEEPALIVE_RAW) || 240);
const KEEPALIVE_URL_ENV = (process.env.KEEPALIVE_URL || '').trim();
let keepaliveTarget = KEEPALIVE_URL_ENV || (process.env.SUB_HOST ? `https://${process.env.SUB_HOST.trim()}/healthz` : '');
let keepaliveTimer = null;

function pingKeepalive() {
  if (!keepaliveTarget) return;
  try {
    const u = new URL(keepaliveTarget);
    const mod = u.protocol === 'http:' ? http : https;
    const req = mod.get(u, { timeout: 10000, headers: { 'user-agent': 'keepalive' } }, (res) => {
      res.resume();
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => {});
  } catch {}
}

function ensureKeepalive(host) {
  if (KEEPALIVE_SEC <= 0) return;
  if (!keepaliveTarget && host && !net.isIP(host) && host !== 'localhost') {
    keepaliveTarget = `https://${host}/healthz`;
  }
  if (!keepaliveTarget || keepaliveTimer) return;
  keepaliveTimer = setInterval(pingKeepalive, KEEPALIVE_SEC * 1000);
  if (keepaliveTimer.unref) keepaliveTimer.unref();
}

const MAX_POST_BYTES = 4 * 1024 * 1024;
const MAX_BUFFERED_POSTS = 64;
const SESSION_TTL_MS = 30 * 1000;
const H2_PREFACE = Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n');

// ---------- 订阅格式（无优选，仅原生地址） ----------

function vlessWsLink(host) {
  const q = {
    encryption: 'none',
    security: 'tls',
    sni: host,
    fp: 'chrome',
    type: 'ws',
    host,
    path: `${WS_PATH}?ed=${EARLY_DATA}`,
  };
  return `vless://${UUID}@${host}:443?${new URLSearchParams(q)}#${encodeURIComponent(`${host}-ws`)}`;
}

function vlessXhttpLink(host, mode) {
  const m = mode || XHTTP_MODE || 'auto';
  const q = {
    encryption: 'none',
    security: 'tls',
    sni: host,
    fp: 'chrome',
    type: 'xhttp',
    host,
    path: XHTTP_PATH,
    mode: m,
  };
  return `vless://${UUID}@${host}:443?${new URLSearchParams(q)}#${encodeURIComponent(`${host}-xhttp-${m}`)}`;
}

function clashConfig(host) {
  const j = JSON.stringify;
  const name = `${host}-ws`;
  const proxy = j({
    name,
    type: 'vless',
    server: host,
    port: 443,
    uuid: UUID,
    udp: true,
    tls: true,
    servername: host,
    'client-fingerprint': 'chrome',
    network: 'ws',
    'ws-opts': {
      path: WS_PATH,
      headers: { Host: host },
      'max-early-data': EARLY_DATA,
      'early-data-header-name': 'Sec-WebSocket-Protocol',
    },
  });
  return `mixed-port: 7890
allow-lan: false
mode: rule
log-level: info
ipv6: false
dns:
  enable: true
  ipv6: false
  enhanced-mode: fake-ip
  fake-ip-range: 198.18.0.1/16
  default-nameserver: [223.5.5.5, 119.29.29.29]
  nameserver: ['https://223.5.5.5/dns-query', 'https://doh.pub/dns-query']
proxies:
  - ${proxy}
proxy-groups:
  - {name: 节点选择, type: select, proxies: [${j(name)}]}
rules:
  - GEOIP,LAN,DIRECT,no-resolve
  - GEOSITE,cn,DIRECT
  - GEOIP,CN,DIRECT
  - MATCH,节点选择
`;
}

function singboxConfig(host) {
  const tag = `${host}-ws`;
  const rs = (t, repo) => ({
    tag: t,
    type: 'remote',
    format: 'binary',
    url: `https://raw.githubusercontent.com/SagerNet/${repo}/rule-set/${t}.srs`,
    download_detour: '节点选择',
  });
  return JSON.stringify({
    log: { level: 'warn' },
    dns: {
      servers: [
        { type: 'https', tag: 'remote', server: '1.1.1.1', detour: '节点选择' },
        { type: 'https', tag: 'local', server: '223.5.5.5' },
      ],
      rules: [{ rule_set: 'geosite-cn', server: 'local' }],
      final: 'remote',
      strategy: 'ipv4_only',
    },
    inbounds: [
      { type: 'tun', tag: 'tun-in', address: ['172.19.0.1/30'], auto_route: true, strict_route: true },
      { type: 'mixed', tag: 'mixed-in', listen: '127.0.0.1', listen_port: 2080 },
    ],
    outbounds: [
      { type: 'selector', tag: '节点选择', outbounds: [tag] },
      {
        type: 'vless',
        tag,
        server: host,
        server_port: 443,
        uuid: UUID,
        tls: { enabled: true, server_name: host, utls: { enabled: true, fingerprint: 'chrome' } },
        transport: {
          type: 'ws',
          path: WS_PATH,
          headers: { Host: host },
          max_early_data: EARLY_DATA,
          early_data_header_name: 'Sec-WebSocket-Protocol',
        },
      },
      { type: 'direct', tag: 'direct' },
    ],
    route: {
      rule_set: [rs('geosite-cn', 'sing-geosite'), rs('geoip-cn', 'sing-geoip')],
      rules: [
        { action: 'sniff' },
        { protocol: 'dns', action: 'hijack-dns' },
        { ip_is_private: true, outbound: 'direct' },
        { rule_set: ['geosite-cn', 'geoip-cn'], outbound: 'direct' },
      ],
      final: '节点选择',
      auto_detect_interface: true,
      default_domain_resolver: 'local',
    },
  }, null, 2);
}

function pickFormat(url) {
  const t = (url.searchParams.get('target') || 'base64').toLowerCase();
  if (['clash', 'clashr', 'stash', 'meta', 'clashmeta', 'mihomo'].includes(t)) return 'clash';
  if (['singbox', 'sing-box'].includes(t)) return 'singbox';
  if (t === 'raw') return 'raw';
  return 'base64';
}

function requestHost(req) {
  if (process.env.SUB_HOST) return process.env.SUB_HOST.trim();
  const fwd = (req.headers.forwarded || '').match(/host="?([^;,"]+)/i);
  const candidates = [
    req.headers['x-forwarded-host'],
    req.headers['x-original-host'],
    fwd && fwd[1],
    req.headers[':authority'],
    req.headers.host,
  ];
  for (const c of candidates) {
    const h = String(c || '').split(',')[0].trim().replace(/:\d+$/, '');
    if (h && !net.isIP(h) && h !== 'localhost') return h;
  }
  return String(req.headers[':authority'] || req.headers.host || '').replace(/:\d+$/, '');
}

// ---------- VLESS 协议核心（WS 与 XHTTP 共用） ----------

function parseVlessHeader(buf) {
  // 版本 1 | UUID 16 | 附加信息长度 1 | 附加信息 | 命令 1 | 端口 2 | 地址类型 1 | 地址
  if (buf.length < 24) return { needMore: true };
  if (!buf.subarray(1, 17).equals(UUID_BYTES)) return { error: 'uuid' };
  let i = 17;
  const addonLen = buf[i++];
  i += addonLen;
  if (buf.length < i + 4) return { needMore: true };
  const cmd = buf[i++];
  const port = buf.readUInt16BE(i);
  i += 2;
  const atyp = buf[i++];
  let host;
  if (atyp === 1) {
    if (buf.length < i + 4) return { needMore: true };
    host = `${buf[i]}.${buf[i + 1]}.${buf[i + 2]}.${buf[i + 3]}`;
    i += 4;
  } else if (atyp === 2) {
    if (buf.length < i + 1) return { needMore: true };
    const len = buf[i++];
    if (buf.length < i + len) return { needMore: true };
    host = buf.subarray(i, i + len).toString('utf8');
    i += len;
  } else if (atyp === 3) {
    if (buf.length < i + 16) return { needMore: true };
    const parts = [];
    for (let k = 0; k < 8; k++) parts.push(buf.readUInt16BE(i + k * 2).toString(16));
    host = parts.join(':');
    i += 16;
  } else {
    return { error: 'atyp' };
  }
  return { version: buf[0], cmd, port, host, rest: buf.subarray(i) };
}

function attachVlessStream(duplex, initialChunk) {
  let headerBuf = initialChunk && initialChunk.length ? Buffer.from(initialChunk) : Buffer.alloc(0);
  let established = false;
  let closed = false;
  let remote = null;
  let udpSock = null;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (remote && !remote.destroyed) remote.destroy();
    if (udpSock) {
      try { udpSock.close(); } catch {}
      udpSock = null;
    }
    if (!duplex.destroyed) duplex.destroy();
  };

  duplex.on('error', cleanup);
  duplex.on('close', cleanup);

  const tryParse = () => {
    if (established || closed || !headerBuf.length) return;
    const h = parseVlessHeader(headerBuf);
    if (h.needMore) return;
    if (h.error) {
      cleanup();
      return;
    }
    established = true;
    headerBuf = Buffer.alloc(0);
    const resp = Buffer.from([h.version, 0]);

    if (h.cmd === 1) {
      duplex.removeListener('data', onPreData);
      duplex.pause();
      remote = net.connect({ host: h.host, port: h.port }, () => {
        if (closed) {
          remote.destroy();
          return;
        }
        if (h.rest.length) remote.write(h.rest);
        let first = true;
        remote.on('data', (d) => {
          if (closed) return;
          const out = first ? (first = false, Buffer.concat([resp, d])) : d;
          if (!duplex.write(out)) {
            remote.pause();
            duplex.once('drain', () => { if (!closed && remote) remote.resume(); });
          }
        });
        remote.on('end', () => {
          if (!closed && !duplex.writableEnded) duplex.end();
        });
        duplex.on('data', (d) => {
          if (closed || !remote) return;
          if (!remote.write(d)) {
            duplex.pause();
            remote.once('drain', () => { if (!closed) duplex.resume(); });
          }
        });
        duplex.on('end', () => {
          if (remote && !remote.writableEnded) remote.end();
        });
        duplex.resume();
      });
      remote.setNoDelay(true);
      remote.on('error', cleanup);
      remote.on('close', () => {
        if (!closed && !duplex.writableEnded) duplex.end();
      });
      return;
    }

    if (h.cmd === 2) {
      if (h.port !== 53) {
        cleanup();
        return;
      }
      duplex.removeListener('data', onPreData);
      udpSock = dgram.createSocket(net.isIPv6(h.host) ? 'udp6' : 'udp4');
      let sentResp = false;
      let pending = Buffer.alloc(0);
      const sendPackets = (data) => {
        pending = Buffer.concat([pending, data]);
        while (pending.length >= 2) {
          const len = pending.readUInt16BE(0);
          if (pending.length < 2 + len) break;
          if (udpSock) udpSock.send(pending.subarray(2, 2 + len), h.port, h.host);
          pending = pending.subarray(2 + len);
        }
      };
      udpSock.on('message', (d) => {
        if (closed) return;
        const lenBuf = Buffer.alloc(2);
        lenBuf.writeUInt16BE(d.length);
        const out = sentResp ? Buffer.concat([lenBuf, d]) : Buffer.concat([resp, lenBuf, d]);
        sentResp = true;
        duplex.write(out);
      });
      udpSock.on('error', cleanup);
      duplex.on('data', (d) => sendPackets(Buffer.from(d)));
      duplex.on('end', cleanup);
      if (h.rest.length) sendPackets(h.rest);
      return;
    }

    cleanup();
  };

  const onPreData = (chunk) => {
    headerBuf = Buffer.concat([headerBuf, Buffer.from(chunk)]);
    tryParse();
    if (!established && !closed && headerBuf.length > 4096) {
      cleanup();
    }
  };

  duplex.on('data', onPreData);
  if (headerBuf.length) tryParse();
}

// ---------- XHTTP 会话管理（packet-up / stream-up / stream-one） ----------

class XhttpUploadQueue {
  constructor() {
    this.stream = new PassThrough();
    this.nextSeq = 0;
    this.pending = new Map();
    this.streamUpBound = false;
    this.closed = false;
  }

  pushPacket(seq, payload) {
    if (this.closed || this.streamUpBound) return false;
    if (seq < this.nextSeq) return true;
    if (this.pending.size >= MAX_BUFFERED_POSTS && !this.pending.has(seq)) return false;
    this.pending.set(seq, payload);
    while (this.pending.has(this.nextSeq)) {
      const chunk = this.pending.get(this.nextSeq);
      this.pending.delete(this.nextSeq);
      this.nextSeq++;
      if (chunk.length && !this.closed) this.stream.write(chunk);
    }
    return true;
  }

  bindStreamUp(req) {
    if (this.closed || this.streamUpBound) return false;
    this.streamUpBound = true;
    req.on('data', (chunk) => {
      if (!this.closed && chunk.length) this.stream.write(chunk);
    });
    req.on('end', () => {
      if (!this.closed && !this.stream.writableEnded) this.stream.end();
    });
    req.on('error', () => this.close());
    return true;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.pending.clear();
    if (!this.stream.destroyed) this.stream.destroy();
  }
}

const xhttpSessions = new Map();

function upsertXhttpSession(sessionId) {
  let s = xhttpSessions.get(sessionId);
  if (s) return s;
  s = {
    id: sessionId,
    upload: new XhttpUploadQueue(),
    getBound: false,
    timer: null,
  };
  s.timer = setTimeout(() => {
    if (!s.getBound) {
      xhttpSessions.delete(sessionId);
      s.upload.close();
    }
  }, SESSION_TTL_MS);
  if (s.timer.unref) s.timer.unref();
  xhttpSessions.set(sessionId, s);
  return s;
}

function makeHttpDuplex(readable, res) {
  let ended = false;
  const duplex = new Duplex({
    read() {},
    write(chunk, enc, cb) {
      if (ended || res.writableEnded || res.destroyed) {
        cb(new Error('response closed'));
        return;
      }
      const ok = res.write(chunk, enc);
      if (ok) cb();
      else res.once('drain', cb);
    },
    final(cb) {
      ended = true;
      if (!res.writableEnded && !res.destroyed) res.end();
      cb();
    },
    destroy(err, cb) {
      ended = true;
      if (!res.writableEnded && !res.destroyed) res.end();
      if (!readable.destroyed) readable.destroy();
      cb(err);
    },
  });

  readable.on('data', (chunk) => {
    if (!duplex.push(chunk)) readable.pause();
  });
  duplex._read = () => {
    if (!readable.destroyed) readable.resume();
  };
  readable.on('end', () => duplex.push(null));
  readable.on('error', (err) => duplex.destroy(err));
  res.on('close', () => {
    if (!duplex.destroyed) duplex.destroy();
  });
  res.on('error', () => {
    if (!duplex.destroyed) duplex.destroy();
  });

  return duplex;
}

function randomPadding() {
  const len = 100 + Math.floor(Math.random() * 200);
  return 'X'.repeat(len);
}

function writeXhttpCors(req, res) {
  const origin = req.headers.origin;
  res.setHeader('Access-Control-Allow-Origin', origin || '*');
  res.setHeader('X-Padding', randomPadding());
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Methods', req.headers['access-control-request-method'] || '*');
    res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] || '*');
  }
}

function handleXhttp(req, res, url) {
  writeXhttpCors(req, res);

  if (req.method === 'OPTIONS' && req.headers['access-control-request-method']) {
    res.writeHead(200);
    res.end();
    return;
  }

  let rest = '';
  if (url.pathname === XHTTP_PATH) {
    rest = '';
  } else if (url.pathname.startsWith(XHTTP_PREFIX)) {
    rest = url.pathname.slice(XHTTP_PREFIX.length);
  } else {
    res.writeHead(404);
    res.end();
    return;
  }

  const parts = rest ? rest.split('/').filter(Boolean) : [];
  const sessionId = parts[0] || '';
  const seqStr = parts[1] || '';
  const isUplink = req.method === 'GET' ? seqStr !== '' : true;

  // 1. packet-up 或 stream-up 上行
  if (isUplink && sessionId) {
    const session = upsertXhttpSession(sessionId);

    // 1a. stream-up: POST /xhttp/<sid>
    if (!seqStr) {
      if (!session.upload.bindStreamUp(req)) {
        res.writeHead(409);
        res.end();
        return;
      }
      res.writeHead(200, {
        'X-Accel-Buffering': 'no',
        'Cache-Control': 'no-store',
        'Content-Type': 'application/octet-stream',
      });
      if (typeof res.flushHeaders === 'function') res.flushHeaders();
      req.on('end', () => {
        if (!res.writableEnded) res.end();
      });
      req.on('close', () => {
        if (!res.writableEnded) res.end();
      });
      return;
    }

    // 1b. packet-up: POST /xhttp/<sid>/<seq>
    if (!/^\d+$/.test(seqStr)) {
      res.writeHead(400);
      res.end();
      return;
    }
    const seq = Number(seqStr);
    const chunks = [];
    let total = 0;
    let aborted = false;
    req.on('data', (c) => {
      total += c.length;
      if (total > MAX_POST_BYTES) {
        aborted = true;
        res.writeHead(413);
        res.end();
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (aborted) return;
      const payload = Buffer.concat(chunks, total);
      const ok = session.upload.pushPacket(seq, payload);
      if (!ok) {
        res.writeHead(500);
        res.end();
        return;
      }
      res.writeHead(200, { 'Cache-Control': 'no-store' });
      res.end();
    });
    req.on('error', () => {
      if (!res.headersSent) res.writeHead(400);
      if (!res.writableEnded) res.end();
    });
    return;
  }

  // 2. stream-down (GET /xhttp/<sid>) 或 stream-one (POST /xhttp)
  if (req.method === 'GET' || !sessionId) {
    let readable = req;
    let session = null;

    if (sessionId) {
      session = upsertXhttpSession(sessionId);
      if (session.getBound) {
        res.writeHead(403);
        res.end();
        return;
      }
      session.getBound = true;
      if (session.timer) clearTimeout(session.timer);
      readable = session.upload.stream;
    }

    res.writeHead(200, {
      'X-Accel-Buffering': 'no',
      'Cache-Control': 'no-store',
      'Content-Type': 'text/event-stream',
    });
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    const duplex = makeHttpDuplex(readable, res);
    if (session) {
      duplex.on('close', () => {
        xhttpSessions.delete(session.id);
        session.upload.close();
      });
    }
    attachVlessStream(duplex, null);
    return;
  }

  res.writeHead(405);
  res.end();
}

// ---------- 公共 HTTP / HTTP2 路由 ----------

function handleHttpRequest(req, res) {
  const host = requestHost(req);
  ensureKeepalive(host);

  const rawUrl = req.url || '/';
  const url = new URL(rawUrl, 'http://x');

  if (url.pathname === XHTTP_PATH || url.pathname.startsWith(XHTTP_PREFIX)) {
    handleXhttp(req, res, url);
    return;
  }

  if (url.pathname === `/${UUID}`) {
    const base = `https://${host}/${UUID}/sub`;
    const body = [
      `通用订阅（v2rayN / Shadowrocket / Xray，含 WS + XHTTP）`,
      base,
      ``,
      `原始链接（可加 &mode=packet-up|stream-up|stream-one|auto）`,
      `${base}?target=raw`,
      ``,
      `Clash / mihomo（WS）`,
      `${base}?target=clash`,
      ``,
      `sing-box（WS）`,
      `${base}?target=singbox`,
      ``,
      `WS 路径：${WS_PATH}`,
      `XHTTP 路径：${XHTTP_PATH}（支持 packet-up / stream-up / stream-one）`,
    ].join('\n') + '\n';
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    res.end(body);
    return;
  }

  if (url.pathname === `/${UUID}/sub`) {
    const fmt = pickFormat(url);
    const mode = (url.searchParams.get('mode') || XHTTP_MODE || 'auto').trim().toLowerCase();
    const headers = {
      'cache-control': 'no-store, no-cache, must-revalidate, max-age=0',
      'profile-update-interval': '6',
    };
    let body;
    if (fmt === 'clash') {
      headers['content-type'] = 'text/yaml; charset=utf-8';
      body = clashConfig(host);
    } else if (fmt === 'singbox') {
      headers['content-type'] = 'application/json; charset=utf-8';
      body = singboxConfig(host);
    } else {
      const links = [vlessWsLink(host), vlessXhttpLink(host, mode)].join('\n');
      headers['content-type'] = 'text/plain; charset=utf-8';
      body = fmt === 'raw' ? links + '\n' : Buffer.from(links).toString('base64');
    }
    res.writeHead(200, headers);
    res.end(body);
    return;
  }

  if (url.pathname === '/healthz') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    res.end('ok');
    return;
  }

  res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('ok\n');
}

// ---------- WebSocket + HTTP/1.1 + HTTP/2 (h2c) 同端口分发 ----------

const httpServer = http.createServer(handleHttpRequest);

const wss = new WebSocketServer({
  noServer: true,
  perMessageDeflate: false,
  handleProtocols: (protocols) => protocols.values().next().value || false,
});

httpServer.on('upgrade', (req, socket, head) => {
  ensureKeepalive(requestHost(req));
  const url = new URL(req.url || '/', 'http://x');
  if (url.pathname !== WS_PATH) {
    socket.destroy();
    return;
  }
  let early = null;
  const proto = req.headers['sec-websocket-protocol'];
  if (proto) {
    try {
      const b = Buffer.from(proto.split(',')[0].trim(), 'base64url');
      if (b.length >= 24 && b.subarray(1, 17).equals(UUID_BYTES)) early = b;
    } catch {}
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    const duplex = createWebSocketStream(ws);
    attachVlessStream(duplex, early);
  });
});

const h2Server = http2.createServer(handleHttpRequest);

const tcpServer = net.createServer({ pauseOnConnect: true }, (socket) => {
  socket.setNoDelay(true);
  let buf = Buffer.alloc(0);

  const dispatch = (isH2) => {
    socket.removeListener('readable', onReadable);
    socket.removeListener('error', onError);
    if (buf.length) socket.unshift(buf);
    if (isH2) {
      h2Server.emit('connection', socket);
    } else {
      httpServer.emit('connection', socket);
      socket.resume();
    }
  };

  const onError = () => {};

  const onReadable = () => {
    let chunk;
    while ((chunk = socket.read()) !== null) {
      buf = Buffer.concat([buf, chunk]);
      const checkLen = Math.min(buf.length, H2_PREFACE.length);
      if (!buf.subarray(0, checkLen).equals(H2_PREFACE.subarray(0, checkLen))) {
        dispatch(false);
        return;
      }
      if (buf.length >= H2_PREFACE.length) {
        dispatch(true);
        return;
      }
    }
  };

  socket.on('error', onError);
  socket.on('readable', onReadable);
});

tcpServer.listen(PORT, '0.0.0.0', () => {
  ensureKeepalive('');
  const ka = KEEPALIVE_SEC > 0 ? `${KEEPALIVE_SEC}s (${keepaliveTarget || 'auto on first request'})` : 'off';
  console.log(`listening on 0.0.0.0:${PORT}, ws=${WS_PATH}, xhttp=${XHTTP_PATH}, keepalive=${ka} (http1 + h2c)`);
});
