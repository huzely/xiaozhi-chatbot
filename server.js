'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { URL } = require('node:url');
const WebSocket = require('ws');
const { WebSocketServer } = WebSocket;
const OpusScript = require('opusscript');

const APP_ROOT = __dirname;
const PUBLIC_DIR = path.join(APP_ROOT, 'public');
loadDotEnv(path.join(APP_ROOT, '.env'));

const config = Object.freeze({
  nodeEnv: process.env.NODE_ENV || 'development',
  port: parsePositiveInt(process.env.PORT, 3000),
  host: process.env.HOST || '0.0.0.0',
  appOrigins: normalizeOrigins(process.env.APP_ORIGIN),
  webAccessKey: process.env.WEB_ACCESS_KEY || '',
  sessionSecret: process.env.APP_SESSION_SECRET || '',
  sessionTtlSeconds: clamp(parsePositiveInt(process.env.SESSION_TTL_SECONDS, 86400), 300, 604800),
  cookieSecure: parseBoolean(process.env.COOKIE_SECURE, process.env.NODE_ENV === 'production'),
  maxClients: clamp(parsePositiveInt(process.env.MAX_CLIENTS, 20), 1, 200),
  maxConnectionsPerIp: clamp(parsePositiveInt(process.env.MAX_CONNECTIONS_PER_IP, 2), 1, 20),
  maxListenSeconds: clamp(parsePositiveInt(process.env.MAX_LISTEN_SECONDS, 45), 5, 300),
  protocolVersion: String(process.env.XIAOZHI_PROTOCOL_VERSION || '1'),
  wsUrl: (process.env.XIAOZHI_WS_URL || '').trim(),
  token: (process.env.XIAOZHI_TOKEN || '').trim(),
  otaUrl: (process.env.XIAOZHI_OTA_URL || 'https://api.tenclass.net/xiaozhi/ota/').trim(),
  otaMethod: String(process.env.XIAOZHI_OTA_METHOD || 'AUTO').toUpperCase(),
  otaBody: (process.env.XIAOZHI_OTA_BODY || '').trim(),
  otaCacheSeconds: clamp(parsePositiveInt(process.env.XIAOZHI_OTA_CACHE_SECONDS, 600), 30, 3600),
  language: process.env.XIAOZHI_LANGUAGE || 'vi-VN',
  userAgent: process.env.XIAOZHI_USER_AGENT || 'xiaozhi-web-123host-render/1.0.0',
  allowNoToken: parseBoolean(process.env.XIAOZHI_ALLOW_NO_TOKEN, false),
  tlsRejectUnauthorized: parseBoolean(process.env.XIAOZHI_TLS_REJECT_UNAUTHORIZED, true),
  mock: parseBoolean(process.env.MOCK_XIAOZHI, false),
  logLevel: process.env.LOG_LEVEL || 'info'
});

const identity = ensureIdentity();
const sessionSecret = config.sessionSecret || crypto
  .createHash('sha256')
  .update(`${config.webAccessKey}:${identity.clientId}:${APP_ROOT}`)
  .digest('hex');

if (config.protocolVersion !== '1') {
  throw new Error('Bản web bridge này hỗ trợ XIAOZHI_PROTOCOL_VERSION=1. Hãy đặt lại biến môi trường thành 1.');
}

if (config.nodeEnv === 'production' && !config.webAccessKey) {
  log('warn', 'WEB_ACCESS_KEY đang trống. Website hiện mở công khai và có thể bị dùng ké API.');
}
if (!config.tlsRejectUnauthorized) {
  log('warn', 'Đã tắt kiểm tra chứng chỉ TLS cho Xiaozhi. Chỉ nên dùng khi thử nghiệm nội bộ.');
}

const loginAttempts = new Map();
const activeByIp = new Map();
const browserClients = new Set();
let activeClients = 0;
let endpointCache = null;

const server = http.createServer(async (req, res) => {
  try {
    applySecurityHeaders(req, res);
    const requestUrl = new URL(req.url || '/', 'http://localhost');
    const pathname = requestUrl.pathname;

    if (req.method === 'GET' && pathEndsWith(pathname, '/api/health')) {
      return sendJson(res, 200, {
        ok: true,
        service: 'xiaozhi-123host-render-bridge',
        version: '1.0.0',
        node: process.version,
        mock: config.mock,
        authRequired: Boolean(config.webAccessKey),
        xiaozhiConfigured: config.mock || Boolean(config.wsUrl || config.otaUrl),
        otaAutoDiscovery: !config.wsUrl && Boolean(config.otaUrl),
        identity: { deviceId: identity.deviceId, clientId: identity.clientId },
        websocketPath: 'bridge'
      });
    }

    if (pathEndsWith(pathname, '/api/session')) {
      if (req.method === 'GET') {
        return sendJson(res, 200, {
          authenticated: isRequestAuthenticated(req),
          authRequired: Boolean(config.webAccessKey)
        });
      }

      if (req.method === 'POST') {
        const ip = getClientIp(req);
        if (!consumeLoginAttempt(ip)) {
          return sendJson(res, 429, { error: 'Thử quá nhiều lần. Hãy đợi một phút rồi thử lại.' });
        }

        const body = await readJsonBody(req, 4096);
        if (!config.webAccessKey || safeEqual(String(body.accessKey || ''), config.webAccessKey)) {
          setSessionCookie(req, res);
          return sendJson(res, 200, { authenticated: true });
        }
        return sendJson(res, 401, { error: 'Khóa truy cập không đúng.' });
      }

      if (req.method === 'DELETE') {
        clearSessionCookie(req, res);
        return sendJson(res, 200, { authenticated: false });
      }

      return sendJson(res, 405, { error: 'Method not allowed' });
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendJson(res, 405, { error: 'Method not allowed' });
    }

    return serveStatic(pathname, req, res);
  } catch (error) {
    log('error', 'HTTP request failed', { message: error.message });
    if (!res.headersSent) {
      sendJson(res, error.statusCode || 500, { error: error.publicMessage || 'Máy chủ gặp lỗi.' });
    } else {
      res.end();
    }
  }
});

const wss = new WebSocketServer({
  noServer: true,
  clientTracking: false,
  perMessageDeflate: false,
  maxPayload: 64 * 1024
});

server.on('upgrade', (req, socket, head) => {
  const pathname = new URL(req.url || '/', 'http://localhost').pathname;
  if (!pathEndsWith(pathname, '/bridge')) {
    return rejectUpgrade(socket, 404, 'Not Found');
  }
  if (!originAllowed(req)) {
    return rejectUpgrade(socket, 403, 'Origin denied');
  }
  if (!isRequestAuthenticated(req)) {
    return rejectUpgrade(socket, 401, 'Unauthorized');
  }

  const ip = getClientIp(req);
  const perIp = activeByIp.get(ip) || 0;
  if (activeClients >= config.maxClients || perIp >= config.maxConnectionsPerIp) {
    return rejectUpgrade(socket, 429, 'Too Many Connections');
  }

  wss.handleUpgrade(req, socket, head, (browserSocket) => {
    wss.emit('connection', browserSocket, req, ip);
  });
});

wss.on('connection', (browserSocket, req, ip) => {
  activeClients += 1;
  browserClients.add(browserSocket);
  activeByIp.set(ip, (activeByIp.get(ip) || 0) + 1);

  const session = config.mock
    ? new MockBridgeSession(browserSocket)
    : new XiaozhiBridgeSession(browserSocket);

  browserSocket.on('message', (data, isBinary) => session.handleBrowserMessage(data, isBinary));
  browserSocket.on('error', (error) => log('warn', 'Browser WebSocket error', { ip, message: error.message }));
  browserSocket.on('close', () => {
    session.close();
    browserClients.delete(browserSocket);
    activeClients = Math.max(0, activeClients - 1);
    const next = Math.max(0, (activeByIp.get(ip) || 1) - 1);
    if (next === 0) activeByIp.delete(ip);
    else activeByIp.set(ip, next);
  });
});

server.on('clientError', (error, socket) => {
  log('warn', 'HTTP client error', { message: error.message });
  if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
});

const heartbeat = setInterval(() => {
  for (const client of browserClients) {
    if (client.readyState === WebSocket.OPEN) client.ping();
  }
}, 30000);
heartbeat.unref();

server.listen(config.port, config.host, () => {
  log('info', `Xiaozhi web chat đang chạy tại http://${config.host}:${config.port}`, {
    mock: config.mock,
    authRequired: Boolean(config.webAccessKey),
    identity: { deviceId: identity.deviceId, clientId: identity.clientId }
  });
});

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.on('uncaughtException', (error) => {
  log('error', 'Uncaught exception', { message: error.message, stack: error.stack });
});
process.on('unhandledRejection', (error) => {
  log('error', 'Unhandled rejection', { message: error?.message || String(error) });
});

class XiaozhiBridgeSession {
  constructor(browserSocket) {
    this.browser = browserSocket;
    this.upstream = null;
    this.closed = false;
    this.ready = false;
    this.sessionId = '';
    this.pendingListen = false;
    this.listening = false;
    this.listenTimer = null;
    this.pcmRemainder = Buffer.alloc(0);
    this.encoder = new OpusScript(16000, 1, OpusScript.Application.VOIP);
    this.decoder = null;
    this.downlinkRate = 24000;
    this.connect();
  }

  async connect() {
    this.sendJson({ type: 'status', state: 'connecting', message: 'Đang lấy cấu hình và kết nối Xiaozhi…' });
    try {
      const endpoint = await resolveXiaozhiEndpoint();
      if (this.closed) return;

      const headers = {
        'Protocol-Version': config.protocolVersion,
        'Device-Id': identity.deviceId,
        'Client-Id': identity.clientId,
        'User-Agent': config.userAgent
      };
      if (endpoint.token) {
        headers.Authorization = /^Bearer\s/i.test(endpoint.token)
          ? endpoint.token
          : `Bearer ${endpoint.token}`;
      }

      this.upstream = new WebSocket(endpoint.url, {
        headers,
        handshakeTimeout: 15000,
        perMessageDeflate: false,
        rejectUnauthorized: config.tlsRejectUnauthorized,
        maxPayload: 2 * 1024 * 1024
      });
      this.upstream.binaryType = 'nodebuffer';

      this.upstream.on('open', () => {
        if (this.closed) return;
        this.upstream.send(JSON.stringify({
          type: 'hello',
          version: Number(config.protocolVersion) || 1,
          features: { mcp: false, aec: false },
          transport: 'websocket',
          audio_params: {
            format: 'opus',
            sample_rate: 16000,
            channels: 1,
            frame_duration: 60
          }
        }));
      });

      this.upstream.on('message', (data, isBinary) => this.handleUpstreamMessage(data, isBinary));
      this.upstream.on('error', (error) => {
        log('warn', 'Xiaozhi upstream error', { message: error.message });
        this.sendJson({ type: 'error', message: friendlyUpstreamError(error.message) });
      });
      this.upstream.on('unexpected-response', (_request, response) => {
        this.sendJson({
          type: 'error',
          message: `Xiaozhi từ chối kết nối (HTTP ${response.statusCode || 'unknown'}). Kiểm tra token, Device-Id và Client-Id.`
        });
      });
      this.upstream.on('close', (code, reason) => {
        this.ready = false;
        this.listening = false;
        this.clearListenTimer();
        this.sendJson({
          type: 'status',
          state: 'disconnected',
          message: `Đã ngắt Xiaozhi (${code}${reason?.length ? `: ${reason.toString()}` : ''})`
        });
      });
    } catch (error) {
      if (error.name === 'ActivationRequiredError') {
        this.sendJson({ type: 'activation_required', code: error.code, message: error.publicMessage });
      } else {
        log('warn', 'Cannot resolve Xiaozhi endpoint', { message: error.message });
        this.sendJson({ type: 'error', message: error.publicMessage || error.message || 'Không lấy được cấu hình Xiaozhi.' });
      }
    }
  }

  handleBrowserMessage(data, isBinary) {
    if (this.closed) return;
    if (isBinary) {
      this.handlePcm(data);
      return;
    }

    let message;
    try {
      message = JSON.parse(data.toString('utf8'));
    } catch {
      return this.sendJson({ type: 'error', message: 'Tin nhắn điều khiển không hợp lệ.' });
    }

    switch (message.type) {
      case 'listen':
        if (message.state === 'start') this.startListening();
        if (message.state === 'stop') this.stopListening();
        break;
      case 'abort':
        this.abortSpeaking();
        break;
      case 'ping':
        this.sendJson({ type: 'pong', at: Date.now() });
        break;
      default:
        break;
    }
  }

  handlePcm(data) {
    if (!this.ready || !this.listening || this.upstream?.readyState !== WebSocket.OPEN) return;
    const incoming = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (incoming.length > 32 * 1024) return;

    this.pcmRemainder = this.pcmRemainder.length
      ? Buffer.concat([this.pcmRemainder, incoming])
      : Buffer.from(incoming);

    const bytesPerFrame = 960 * 2; // 60 ms, 16 kHz, mono, s16le
    while (this.pcmRemainder.length >= bytesPerFrame) {
      const pcmFrame = this.pcmRemainder.subarray(0, bytesPerFrame);
      this.pcmRemainder = this.pcmRemainder.subarray(bytesPerFrame);
      try {
        const opusPacket = this.encoder.encode(pcmFrame, 960);
        this.upstream.send(opusPacket, { binary: true });
      } catch (error) {
        log('warn', 'Opus encode failed', { message: error.message });
      }
    }
  }

  handleUpstreamMessage(data, isBinary) {
    if (this.closed) return;
    if (isBinary) {
      if (!this.decoder || this.browser.readyState !== WebSocket.OPEN) return;
      try {
        const pcm = this.decoder.decode(Buffer.from(data));
        if (pcm?.length) this.browser.send(pcm, { binary: true });
      } catch (error) {
        log('warn', 'Opus decode failed', { message: error.message });
      }
      return;
    }

    let message;
    try {
      message = JSON.parse(data.toString('utf8'));
    } catch {
      return;
    }

    if (message.type === 'hello' && message.transport === 'websocket') {
      this.sessionId = String(message.session_id || '');
      const serverRate = Number(message.audio_params?.sample_rate || 24000);
      this.downlinkRate = [8000, 12000, 16000, 24000, 48000].includes(serverRate) ? serverRate : 24000;
      this.decoder?.delete?.();
      this.decoder = new OpusScript(this.downlinkRate, 1, OpusScript.Application.AUDIO);
      this.ready = true;
      this.sendJson({
        type: 'ready',
        sessionId: this.sessionId,
        audio: { format: 'pcm_s16le', sampleRate: this.downlinkRate, channels: 1 }
      });
      if (this.pendingListen) this.startListening();
      return;
    }

    if (message.type === 'tts' && message.state === 'start') {
      this.listening = false;
      this.clearListenTimer();
    }

    if (['stt', 'tts', 'llm', 'alert', 'system'].includes(message.type)) {
      this.sendJson(message);
    }
  }

  startListening() {
    this.pendingListen = true;
    if (!this.ready || this.upstream?.readyState !== WebSocket.OPEN) {
      return this.sendJson({ type: 'status', state: 'connecting', message: 'Đang chờ Xiaozhi sẵn sàng…' });
    }

    this.pendingListen = false;
    if (this.listening) return;
    this.listening = true;
    this.pcmRemainder = Buffer.alloc(0);
    this.upstream.send(JSON.stringify({
      session_id: this.sessionId,
      type: 'listen',
      state: 'start',
      mode: 'manual'
    }));
    this.sendJson({ type: 'status', state: 'listening', message: 'Đang nghe…' });
    this.clearListenTimer();
    this.listenTimer = setTimeout(() => {
      this.stopListening();
      this.sendJson({ type: 'notice', message: `Đã tự dừng sau ${config.maxListenSeconds} giây.` });
    }, config.maxListenSeconds * 1000);
  }

  stopListening() {
    this.pendingListen = false;
    if (!this.listening) return;
    this.flushPcmRemainder();
    this.listening = false;
    this.clearListenTimer();
    if (this.upstream?.readyState === WebSocket.OPEN) {
      this.upstream.send(JSON.stringify({
        session_id: this.sessionId,
        type: 'listen',
        state: 'stop',
        mode: 'manual'
      }));
    }
    this.sendJson({ type: 'status', state: 'thinking', message: 'Xiaozhi đang suy nghĩ…' });
  }

  flushPcmRemainder() {
    if (!this.pcmRemainder.length || this.upstream?.readyState !== WebSocket.OPEN) return;
    const padded = Buffer.alloc(960 * 2);
    this.pcmRemainder.copy(padded, 0, 0, Math.min(this.pcmRemainder.length, padded.length));
    this.pcmRemainder = Buffer.alloc(0);
    try {
      this.upstream.send(this.encoder.encode(padded, 960), { binary: true });
    } catch (error) {
      log('warn', 'Final Opus frame encode failed', { message: error.message });
    }
  }

  abortSpeaking() {
    if (this.upstream?.readyState === WebSocket.OPEN) {
      this.upstream.send(JSON.stringify({
        session_id: this.sessionId,
        type: 'abort',
        reason: 'user'
      }));
    }
    this.sendJson({ type: 'aborted' });
  }

  sendJson(payload) {
    if (this.browser.readyState === WebSocket.OPEN) {
      this.browser.send(JSON.stringify(payload));
    }
  }

  clearListenTimer() {
    if (this.listenTimer) clearTimeout(this.listenTimer);
    this.listenTimer = null;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.clearListenTimer();
    try { this.upstream?.close(1000, 'browser closed'); } catch {}
    try { this.encoder?.delete?.(); } catch {}
    try { this.decoder?.delete?.(); } catch {}
  }
}

class MockBridgeSession {
  constructor(browserSocket) {
    this.browser = browserSocket;
    this.closed = false;
    this.timer = setTimeout(() => {
      this.sendJson({
        type: 'ready',
        sessionId: 'mock-session',
        audio: { format: 'pcm_s16le', sampleRate: 24000, channels: 1 }
      });
    }, 250);
  }

  handleBrowserMessage(data, isBinary) {
    if (this.closed || isBinary) return;
    try {
      const message = JSON.parse(data.toString('utf8'));
      if (message.type === 'listen' && message.state === 'start') {
        this.sendJson({ type: 'status', state: 'listening', message: 'Mock đang nghe…' });
      }
      if (message.type === 'listen' && message.state === 'stop') {
        this.sendJson({ type: 'status', state: 'thinking', message: 'Mock đang suy nghĩ…' });
        setTimeout(() => this.sendJson({ type: 'stt', text: 'Xin chào Xiaozhi, bạn khỏe không?' }), 450);
        setTimeout(() => this.sendJson({ type: 'tts', state: 'start' }), 800);
        setTimeout(() => this.sendJson({ type: 'llm', emotion: 'happy', text: '' }), 900);
        setTimeout(() => this.sendJson({
          type: 'tts',
          state: 'sentence_start',
          text: 'Mình khỏe re, đang trực chiến trên DirectAdmin đây! Chế độ này chỉ kiểm tra giao diện và WebSocket.'
        }), 1050);
        setTimeout(() => this.sendJson({ type: 'tts', state: 'stop' }), 1800);
      }
      if (message.type === 'ping') this.sendJson({ type: 'pong', at: Date.now() });
    } catch {}
  }

  sendJson(payload) {
    if (this.browser.readyState === WebSocket.OPEN) this.browser.send(JSON.stringify(payload));
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
  }
}

async function resolveXiaozhiEndpoint() {
  if (config.wsUrl && (config.token || config.allowNoToken)) {
    return validateEndpoint({ url: config.wsUrl, token: config.token });
  }

  if (endpointCache && endpointCache.expiresAt > Date.now()) {
    return endpointCache.value;
  }

  const payload = await fetchOtaConfiguration();
  const activation = payload.activation && typeof payload.activation === 'object'
    ? payload.activation
    : null;

  // The official firmware can receive both an activation code and websocket
  // configuration in one response. Prefer the usable websocket endpoint when
  // present; otherwise surface the activation code to the browser.
  const candidate = {
    url: payload.websocket?.url || payload.ws_url || '',
    token: payload.websocket?.token || payload.token || ''
  };

  if (candidate.url && (candidate.token || config.allowNoToken)) {
    const endpoint = validateEndpoint(candidate);
    endpointCache = {
      value: endpoint,
      expiresAt: Date.now() + config.otaCacheSeconds * 1000
    };
    if (activation?.code) {
      log('info', 'OTA returned activation code together with websocket config', {
        activationCode: String(activation.code)
      });
    }
    return endpoint;
  }

  if (activation) {
    const activationCode = String(activation.code || activation.activation_code || '');
    const error = new Error('Device activation required');
    error.name = 'ActivationRequiredError';
    error.code = activationCode;
    error.publicMessage = activation.message
      || (activationCode
        ? `Thiết bị chưa liên kết. Mã kích hoạt: ${activationCode}`
        : 'Thiết bị Xiaozhi cần được kích hoạt/liên kết trước khi sử dụng.');
    throw error;
  }

  throw publicError('OTA không trả về cấu hình WebSocket Xiaozhi. Hãy kiểm tra log Render và Device-Id.');
}

async function fetchOtaConfiguration() {
  if (!config.otaUrl) {
    throw publicError('Chưa cấu hình XIAOZHI_OTA_URL.');
  }

  const headers = {
    Accept: 'application/json',
    'Accept-Language': config.language,
    'Content-Type': 'application/json',
    'Activation-Version': '1',
    'Device-Id': identity.deviceId,
    'Client-Id': identity.clientId,
    'User-Agent': config.userAgent
  };

  const body = config.otaBody || JSON.stringify({
    application: {
      name: 'xiaozhi-web-bridge',
      version: '1.0.0'
    },
    board: {
      type: 'web',
      name: 'render-web-bridge'
    },
    device: {
      mac: identity.deviceId,
      uuid: identity.clientId
    }
  });

  const preferred = ['GET', 'POST'].includes(config.otaMethod) ? config.otaMethod : 'POST';
  const methods = config.otaMethod === 'AUTO' ? [preferred, 'GET'] : [preferred];
  let lastError = null;

  for (const method of [...new Set(methods)]) {
    try {
      const init = {
        method,
        headers,
        signal: AbortSignal.timeout(15000)
      };
      if (method === 'POST') init.body = body;

      const response = await fetch(config.otaUrl, init);
      const raw = await response.text();
      let payload;
      try {
        payload = JSON.parse(raw);
      } catch {
        throw publicError(`OTA trả về dữ liệu không phải JSON (HTTP ${response.status}).`);
      }

      if (!response.ok) {
        throw publicError(payload.message || payload.error || `OTA request thất bại (HTTP ${response.status}).`);
      }
      return payload;
    } catch (error) {
      lastError = error;
      log('warn', `OTA ${method} failed`, { message: error.message });
    }
  }

  throw lastError || publicError('Không gọi được OTA Xiaozhi.');
}

function validateEndpoint(endpoint) {
  let parsed;
  try {
    parsed = new URL(endpoint.url);
  } catch {
    throw publicError('WebSocket URL của Xiaozhi không hợp lệ.');
  }
  if (!['ws:', 'wss:'].includes(parsed.protocol)) {
    throw publicError('XIAOZHI_WS_URL phải bắt đầu bằng ws:// hoặc wss://.');
  }
  if (!endpoint.token && !config.allowNoToken) {
    throw publicError('Không nhận được token Xiaozhi. Hãy cấu hình XIAOZHI_TOKEN hoặc kiểm tra OTA.');
  }
  if (endpoint.token === 'test-token') {
    log('warn', 'OTA trả về test-token; máy chủ chính thức có thể từ chối nếu thiết bị chưa được đăng ký/kích hoạt.');
  }
  return { url: parsed.toString(), token: String(endpoint.token || '') };
}

function ensureIdentity() {
  const dataDir = path.join(APP_ROOT, '.data');
  const identityFile = path.join(dataDir, 'identity.json');
  let stored = {};
  try {
    stored = JSON.parse(fs.readFileSync(identityFile, 'utf8'));
  } catch {}

  const deviceId = (process.env.XIAOZHI_DEVICE_ID || stored.deviceId || generateMac()).trim();
  const clientId = (process.env.XIAOZHI_CLIENT_ID || stored.clientId || crypto.randomUUID()).trim();

  if (!isMacAddress(deviceId)) {
    throw new Error('XIAOZHI_DEVICE_ID phải có dạng MAC, ví dụ 02:12:34:56:78:9a');
  }
  if (!isUuid(clientId)) {
    throw new Error('XIAOZHI_CLIENT_ID phải là UUID hợp lệ.');
  }

  try {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(identityFile, JSON.stringify({ deviceId, clientId }, null, 2), { mode: 0o600 });
  } catch (error) {
    log('warn', 'Không thể lưu identity; nên đặt XIAOZHI_DEVICE_ID và XIAOZHI_CLIENT_ID cố định trong DirectAdmin.', { message: error.message });
  }
  return { deviceId, clientId };
}

function generateMac() {
  const bytes = crypto.randomBytes(6);
  bytes[0] = (bytes[0] | 0x02) & 0xfe;
  return [...bytes].map((value) => value.toString(16).padStart(2, '0')).join(':');
}

function serveStatic(requestPath, req, res) {
  let relative = decodeURIComponent(requestPath).replace(/^\/+/, '');
  if (!relative || relative.endsWith('/')) relative += 'index.html';

  // Passenger có thể giữ hoặc bỏ application URL prefix. Thử lần lượt
  // đường dẫn đầy đủ rồi loại từng segment đầu để app chạy được ở subpath.
  const segments = relative.split('/').filter(Boolean);
  let absolute = null;
  for (let offset = 0; offset < segments.length; offset += 1) {
    const candidate = path.resolve(PUBLIC_DIR, ...segments.slice(offset));
    if (!candidate.startsWith(`${PUBLIC_DIR}${path.sep}`)) continue;
    try {
      if (fs.statSync(candidate).isFile()) {
        absolute = candidate;
        break;
      }
    } catch {}
  }

  if (!absolute) {
    absolute = path.join(PUBLIC_DIR, 'index.html');
    return streamFile(absolute, req, res, true);
  }
  return streamFile(absolute, req, res, path.basename(absolute) === 'index.html');
}

function streamFile(filePath, req, res, noCache = false) {
  const extension = path.extname(filePath).toLowerCase();
  const mimeTypes = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.webmanifest': 'application/manifest+json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon'
  };
  const stat = fs.statSync(filePath);
  res.statusCode = 200;
  res.setHeader('Content-Type', mimeTypes[extension] || 'application/octet-stream');
  res.setHeader('Content-Length', stat.size);
  res.setHeader('Cache-Control', noCache ? 'no-cache' : 'public, max-age=3600');
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(filePath).pipe(res);
}

function applySecurityHeaders(req, res) {
  const nonceFreeCsp = [
    "default-src 'self'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self' ws: wss:",
    "media-src 'self' blob:",
    "worker-src 'self' blob:"
  ].join('; ');
  res.setHeader('Content-Security-Policy', nonceFreeCsp);
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Permissions-Policy', 'microphone=(self), camera=(), geolocation=()');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  if (isHttpsRequest(req)) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
}

function setSessionCookie(req, res) {
  if (!config.webAccessKey) return;
  const expiresAt = Math.floor(Date.now() / 1000) + config.sessionTtlSeconds;
  const signature = signSession(expiresAt);
  const secure = config.cookieSecure || isHttpsRequest(req);
  const parts = [
    `xz_session=${expiresAt}.${signature}`,
    'HttpOnly',
    'SameSite=Strict',
    'Path=/',
    `Max-Age=${config.sessionTtlSeconds}`
  ];
  if (secure) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(req, res) {
  const parts = ['xz_session=', 'HttpOnly', 'SameSite=Strict', 'Path=/', 'Max-Age=0'];
  if (config.cookieSecure || isHttpsRequest(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function isRequestAuthenticated(req) {
  if (!config.webAccessKey) return true;
  const cookie = parseCookies(req.headers.cookie || '').xz_session;
  if (!cookie) return false;
  const [expiresText, signature] = cookie.split('.');
  const expiresAt = Number(expiresText);
  if (!Number.isSafeInteger(expiresAt) || expiresAt < Math.floor(Date.now() / 1000)) return false;
  return safeEqual(signature || '', signSession(expiresAt));
}

function signSession(expiresAt) {
  return crypto.createHmac('sha256', sessionSecret).update(String(expiresAt)).digest('base64url');
}

function parseCookies(header) {
  return header.split(';').reduce((cookies, item) => {
    const index = item.indexOf('=');
    if (index < 0) return cookies;
    const key = item.slice(0, index).trim();
    const value = item.slice(index + 1).trim();
    if (key) cookies[key] = value;
    return cookies;
  }, {});
}

function consumeLoginAttempt(ip) {
  const now = Date.now();
  const windowMs = 60_000;
  const record = loginAttempts.get(ip) || { count: 0, resetAt: now + windowMs };
  if (record.resetAt <= now) {
    record.count = 0;
    record.resetAt = now + windowMs;
  }
  record.count += 1;
  loginAttempts.set(ip, record);
  return record.count <= 8;
}

function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return config.nodeEnv !== 'production';
  if (config.appOrigins.length > 0) return config.appOrigins.includes(origin);

  try {
    const parsed = new URL(origin);
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    return parsed.host === host;
  } catch {
    return false;
  }
}

function getClientIp(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return forwarded || req.socket.remoteAddress || 'unknown';
}

function isHttpsRequest(req) {
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  return forwardedProto === 'https' || Boolean(req.socket.encrypted);
}

function rejectUpgrade(socket, statusCode, statusText) {
  if (!socket.writable) return socket.destroy();
  socket.write(`HTTP/1.1 ${statusCode} ${statusText}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

async function readJsonBody(req, maxBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const error = new Error('Payload too large');
      error.statusCode = 413;
      error.publicMessage = 'Dữ liệu gửi lên quá lớn.';
      throw error;
    }
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    const error = new Error('Invalid JSON');
    error.statusCode = 400;
    error.publicMessage = 'JSON không hợp lệ.';
    throw error;
  }
}

function sendJson(res, statusCode, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', body.length);
  res.setHeader('Cache-Control', 'no-store');
  res.end(body);
}

function loadDotEnv(filePath) {
  if (!fs.existsSync(filePath)) return;
  const text = fs.readFileSync(filePath, 'utf8');
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match || process.env[match[1]] !== undefined) continue;
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    process.env[match[1]] = value;
  }
}

function pathEndsWith(pathname, suffix) {
  return pathname === suffix || pathname.endsWith(suffix);
}

function safeEqual(left, right) {
  const leftHash = crypto.createHash('sha256').update(String(left)).digest();
  const rightHash = crypto.createHash('sha256').update(String(right)).digest();
  return crypto.timingSafeEqual(leftHash, rightHash);
}

function normalizeOrigins(value) {
  return String(value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => {
      try { return new URL(item).origin; } catch { return item.replace(/\/$/, ''); }
    });
}

function parseBoolean(value, fallback) {
  if (value === undefined || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

function parsePositiveInt(value, fallback) {
  const number = Number.parseInt(value, 10);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function isMacAddress(value) {
  return /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(value);
}

function isUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function publicError(message) {
  const error = new Error(message);
  error.publicMessage = message;
  return error;
}

function friendlyUpstreamError(message) {
  if (/401|403|unauthor|forbidden/i.test(message)) return 'Xiaozhi từ chối xác thực. Kiểm tra token và danh tính thiết bị.';
  if (/timeout/i.test(message)) return 'Kết nối Xiaozhi bị quá thời gian. Kiểm tra firewall outbound 443 và URL WebSocket.';
  if (/certificate|tls|ssl/i.test(message)) return 'Lỗi chứng chỉ TLS khi kết nối Xiaozhi.';
  return 'Không kết nối được Xiaozhi. Xem log ứng dụng để biết chi tiết.';
}

function log(level, message, meta = undefined) {
  const priorities = { debug: 10, info: 20, warn: 30, error: 40 };
  if ((priorities[level] || 20) < (priorities[config.logLevel] || 20)) return;
  const entry = { time: new Date().toISOString(), level, message };
  if (meta) entry.meta = meta;
  const output = JSON.stringify(entry);
  if (level === 'error') console.error(output);
  else if (level === 'warn') console.warn(output);
  else console.log(output);
}

function shutdown() {
  clearInterval(heartbeat);
  for (const client of browserClients) {
    try { client.close(1001, 'server shutdown'); } catch {}
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}
