'use strict';

const elements = {
  avatar: document.querySelector('#avatar'),
  avatarEmoji: document.querySelector('#avatarEmoji'),
  statusDot: document.querySelector('#statusDot'),
  statusText: document.querySelector('#statusText'),
  heroHint: document.querySelector('#heroHint'),
  messageList: document.querySelector('#messageList'),
  micButton: document.querySelector('#micButton'),
  micLabel: document.querySelector('#micLabel'),
  abortButton: document.querySelector('#abortButton'),
  muteButton: document.querySelector('#muteButton'),
  clearButton: document.querySelector('#clearButton'),
  themeButton: document.querySelector('#themeButton'),
  logoutButton: document.querySelector('#logoutButton'),
  scrollButton: document.querySelector('#scrollButton'),
  toastRegion: document.querySelector('#toastRegion'),
  loginOverlay: document.querySelector('#loginOverlay'),
  loginForm: document.querySelector('#loginForm'),
  accessKey: document.querySelector('#accessKey'),
  loginError: document.querySelector('#loginError')
};

const state = {
  socket: null,
  reconnectTimer: null,
  reconnectAttempts: 0,
  ready: false,
  authRequired: false,
  listening: false,
  speaking: false,
  muted: localStorage.getItem('xz-muted') === '1',
  messages: loadMessages(),
  currentAssistantId: null,
  typingId: null,
  audioContext: null,
  mediaStream: null,
  mediaSource: null,
  workletNode: null,
  silentGain: null,
  playbackTime: 0,
  playbackSources: new Set(),
  downlinkRate: 24000,
  manualClose: false
};

const emotionEmoji = {
  neutral: '🤖', happy: '😊', laughing: '😂', funny: '😄', sad: '😢',
  angry: '😠', crying: '😭', loving: '🥰', embarrassed: '😳', surprised: '😲',
  shocked: '😱', thinking: '🤔', confused: '😵‍💫', cool: '😎', relaxed: '😌',
  delicious: '😋', kissy: '😘', confident: '😏', sleepy: '😴', silly: '🤪'
};

boot();

async function boot() {
  applySavedTheme();
  updateMuteButton();
  bindEvents();
  renderMessages();
  registerServiceWorker();

  try {
    const session = await apiRequest('api/session');
    state.authRequired = Boolean(session.authRequired);
    elements.logoutButton.classList.toggle('hidden', !state.authRequired);
    if (!session.authenticated) {
      showLogin();
      setStatus('locked', 'Đang khóa', 'error');
      return;
    }
    connectBridge();
  } catch (error) {
    setStatus('error', 'Không gọi được máy chủ', 'error');
    toast(error.message, 'error');
  }
}

function bindEvents() {
  elements.micButton.addEventListener('click', toggleListening);
  elements.abortButton.addEventListener('click', abortSpeaking);
  elements.muteButton.addEventListener('click', toggleMute);
  elements.clearButton.addEventListener('click', clearHistory);
  elements.themeButton.addEventListener('click', toggleTheme);
  elements.logoutButton.addEventListener('click', logout);
  elements.scrollButton.addEventListener('click', scrollToBottom);
  elements.messageList.addEventListener('scroll', updateScrollButton);
  elements.loginForm.addEventListener('submit', login);
  window.addEventListener('online', () => connectBridge());
  window.addEventListener('offline', () => setStatus('offline', 'Mất mạng', 'error'));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && (!state.socket || state.socket.readyState === WebSocket.CLOSED)) connectBridge();
  });
}

async function connectBridge() {
  if (state.socket && [WebSocket.CONNECTING, WebSocket.OPEN].includes(state.socket.readyState)) return;
  clearTimeout(state.reconnectTimer);
  state.manualClose = false;
  state.ready = false;
  setInteractive(false);
  setStatus('connecting', 'Đang nối cầu Xiaozhi…', 'busy');

  const bridgeUrl = new URL('bridge', document.baseURI);
  bridgeUrl.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(bridgeUrl);
  socket.binaryType = 'arraybuffer';
  state.socket = socket;

  socket.addEventListener('open', () => {
    state.reconnectAttempts = 0;
    setStatus('connecting', 'Đang xác thực Xiaozhi…', 'busy');
  });

  socket.addEventListener('message', handleSocketMessage);

  socket.addEventListener('close', (event) => {
    state.ready = false;
    state.listening = false;
    state.speaking = false;
    setInteractive(false);
    stopCapture(false);
    setAvatarState('idle');

    if (event.code === 1006 && state.authRequired) {
      checkSessionAfterClose();
    } else {
      setStatus('disconnected', 'Đã ngắt kết nối', 'error');
    }

    if (!state.manualClose && navigator.onLine) scheduleReconnect();
  });

  socket.addEventListener('error', () => {
    setStatus('error', 'WebSocket gặp lỗi', 'error');
  });
}

async function checkSessionAfterClose() {
  try {
    const session = await apiRequest('api/session');
    if (!session.authenticated) {
      state.manualClose = true;
      clearTimeout(state.reconnectTimer);
      showLogin();
    }
  } catch {}
}

function scheduleReconnect() {
  const delay = Math.min(15000, 1000 * 2 ** Math.min(state.reconnectAttempts, 4));
  state.reconnectAttempts += 1;
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = setTimeout(connectBridge, delay);
}

function handleSocketMessage(event) {
  if (event.data instanceof ArrayBuffer) {
    playPcm(event.data);
    return;
  }

  let message;
  try { message = JSON.parse(event.data); } catch { return; }

  switch (message.type) {
    case 'ready':
      state.ready = true;
      state.downlinkRate = Number(message.audio?.sampleRate || 24000);
      setInteractive(true);
      setStatus('ready', 'Sẵn sàng trò chuyện', 'ready');
      setAvatarState('idle');
      elements.heroHint.textContent = 'Bấm micro, nói tự nhiên, rồi bấm lần nữa để Xiaozhi trả lời.';
      break;
    case 'status':
      handleStatus(message);
      break;
    case 'stt':
      removeTyping();
      addMessage('user', String(message.text || '').trim());
      addTyping();
      break;
    case 'tts':
      handleTts(message);
      break;
    case 'llm':
      setEmotion(message.emotion);
      break;
    case 'alert':
      toast(`${message.status || 'Xiaozhi'}: ${message.message || ''}`, 'error');
      break;
    case 'notice':
      toast(message.message || 'Thông báo');
      break;
    case 'activation_required':
      setStatus('activation', 'Cần kích hoạt thiết bị', 'error');
      toast(message.code ? `Mã kích hoạt: ${message.code}` : message.message, 'error', 10000);
      addMessage('assistant', `${message.message || 'Thiết bị cần kích hoạt.'}${message.code ? `\nMã kích hoạt: ${message.code}` : ''}`);
      break;
    case 'error':
      removeTyping();
      setStatus('error', 'Lỗi kết nối Xiaozhi', 'error');
      toast(message.message || 'Xiaozhi gặp lỗi.', 'error', 8000);
      break;
    case 'aborted':
      stopAllPlayback();
      finalizeAssistantMessage();
      break;
    default:
      break;
  }
}

function handleStatus(message) {
  const status = String(message.state || '');
  if (status === 'listening') {
    state.listening = true;
    setAvatarState('listening');
    setStatus(status, message.message || 'Đang nghe…', 'busy');
  } else if (status === 'thinking') {
    state.listening = false;
    stopCapture(false);
    setAvatarState('thinking');
    setStatus(status, message.message || 'Đang suy nghĩ…', 'busy');
    addTyping();
  } else if (status === 'disconnected') {
    setStatus(status, message.message || 'Đã ngắt', 'error');
  } else {
    setStatus(status, message.message || 'Đang kết nối…', 'busy');
  }
}

function handleTts(message) {
  if (message.state === 'start') {
    removeTyping();
    state.speaking = true;
    state.listening = false;
    stopCapture(false);
    elements.abortButton.disabled = false;
    setAvatarState('speaking');
    setStatus('speaking', 'Xiaozhi đang trả lời…', 'busy');
    ensureAssistantMessage();
    return;
  }

  if (message.state === 'sentence_start') {
    removeTyping();
    appendAssistantText(String(message.text || ''));
    return;
  }

  if (message.state === 'stop') {
    state.speaking = false;
    elements.abortButton.disabled = true;
    finalizeAssistantMessage();
    setAvatarState('idle');
    setStatus('ready', 'Sẵn sàng trò chuyện', 'ready');
  }
}

async function toggleListening() {
  if (!state.ready) return;
  if (state.listening) {
    stopListening();
  } else {
    await startListening();
  }
}

async function startListening() {
  try {
    stopAllPlayback();
    await ensureCapture();
    state.listening = true;
    elements.micButton.setAttribute('aria-pressed', 'true');
    elements.micLabel.textContent = 'Bấm để gửi';
    setAvatarState('listening');
    sendControl({ type: 'listen', state: 'start' });
  } catch (error) {
    state.listening = false;
    toast(microphoneErrorMessage(error), 'error', 8000);
  }
}

function stopListening() {
  if (!state.listening) return;
  state.listening = false;
  elements.micButton.setAttribute('aria-pressed', 'false');
  elements.micLabel.textContent = 'Bấm để nói';
  stopCapture(false);
  sendControl({ type: 'listen', state: 'stop' });
}

async function ensureCapture() {
  await ensureAudioContext();
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('getUserMedia unavailable');

  if (!state.mediaStream || !state.mediaStream.active) {
    state.mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true
      },
      video: false
    });
  }

  if (!state.workletNode) {
    await state.audioContext.audioWorklet.addModule(new URL('pcm-worklet.js', document.baseURI));
    state.mediaSource = state.audioContext.createMediaStreamSource(state.mediaStream);
    state.workletNode = new AudioWorkletNode(state.audioContext, 'xiaozhi-pcm-processor', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1]
    });
    state.silentGain = state.audioContext.createGain();
    state.silentGain.gain.value = 0;
    state.workletNode.port.onmessage = (event) => {
      if (event.data?.type === 'level') {
        document.documentElement.style.setProperty('--level', String(event.data.value || 0));
      }
      if (event.data?.type === 'pcm' && state.listening && state.socket?.readyState === WebSocket.OPEN) {
        state.socket.send(event.data.buffer);
      }
    };
    state.mediaSource.connect(state.workletNode);
    state.workletNode.connect(state.silentGain).connect(state.audioContext.destination);
  }

  if (state.audioContext.state === 'suspended') await state.audioContext.resume();
}

function stopCapture(releaseStream = false) {
  elements.micButton.setAttribute('aria-pressed', 'false');
  elements.micLabel.textContent = 'Bấm để nói';
  document.documentElement.style.setProperty('--level', '0');

  if (releaseStream && state.mediaStream) {
    for (const track of state.mediaStream.getTracks()) track.stop();
    state.mediaStream = null;
    try { state.mediaSource?.disconnect(); } catch {}
    try { state.workletNode?.disconnect(); } catch {}
    try { state.silentGain?.disconnect(); } catch {}
    state.mediaSource = null;
    state.workletNode = null;
    state.silentGain = null;
  }
}

async function ensureAudioContext() {
  if (!state.audioContext || state.audioContext.state === 'closed') {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) throw new Error('Web Audio unavailable');
    state.audioContext = new AudioContextClass({ latencyHint: 'interactive' });
    state.playbackTime = state.audioContext.currentTime;
  }
  if (state.audioContext.state === 'suspended') await state.audioContext.resume();
  return state.audioContext;
}

async function playPcm(arrayBuffer) {
  if (state.muted || !arrayBuffer.byteLength) return;
  try {
    const context = await ensureAudioContext();
    const pcm = new Int16Array(arrayBuffer);
    const audioBuffer = context.createBuffer(1, pcm.length, state.downlinkRate);
    const output = audioBuffer.getChannelData(0);
    for (let i = 0; i < pcm.length; i += 1) output[i] = pcm[i] / 32768;

    const source = context.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(context.destination);
    state.playbackTime = Math.max(context.currentTime + 0.02, state.playbackTime);
    source.start(state.playbackTime);
    state.playbackTime += audioBuffer.duration;
    state.playbackSources.add(source);
    source.addEventListener('ended', () => state.playbackSources.delete(source), { once: true });
  } catch (error) {
    toast(`Không phát được âm thanh: ${error.message}`, 'error');
  }
}

function stopAllPlayback() {
  for (const source of state.playbackSources) {
    try { source.stop(); } catch {}
  }
  state.playbackSources.clear();
  if (state.audioContext) state.playbackTime = state.audioContext.currentTime;
}

function abortSpeaking() {
  stopAllPlayback();
  sendControl({ type: 'abort' });
  state.speaking = false;
  elements.abortButton.disabled = true;
  finalizeAssistantMessage();
  setAvatarState('idle');
  setStatus('ready', 'Đã dừng câu trả lời', 'ready');
}

function sendControl(payload) {
  if (state.socket?.readyState === WebSocket.OPEN) {
    state.socket.send(JSON.stringify(payload));
  }
}

function setInteractive(enabled) {
  elements.micButton.disabled = !enabled;
  if (!enabled) elements.abortButton.disabled = true;
}

function setStatus(stateName, text, dotClass = '') {
  elements.statusText.textContent = text;
  elements.statusDot.className = `status-dot ${dotClass}`.trim();
  if (stateName === 'error' || stateName === 'offline') elements.heroHint.textContent = 'Kiểm tra HTTPS, WebSocket proxy, token Xiaozhi và log Node.js trên DirectAdmin.';
}

function setAvatarState(avatarState) {
  elements.avatar.dataset.state = avatarState;
}

function setEmotion(emotion) {
  const key = String(emotion || 'neutral').toLowerCase();
  elements.avatarEmoji.textContent = emotionEmoji[key] || '🤖';
}

function addMessage(role, text) {
  const cleanText = String(text || '').trim();
  if (!cleanText) return null;
  const message = { id: cryptoRandomId(), role, text: cleanText, time: Date.now() };
  state.messages.push(message);
  state.messages = state.messages.slice(-80);
  persistMessages();
  renderMessages();
  return message.id;
}

function ensureAssistantMessage() {
  if (state.currentAssistantId) return state.currentAssistantId;
  const message = { id: cryptoRandomId(), role: 'assistant', text: '', time: Date.now() };
  state.messages.push(message);
  state.currentAssistantId = message.id;
  renderMessages();
  return message.id;
}

function appendAssistantText(text) {
  const clean = String(text || '').trim();
  if (!clean) return;
  const id = ensureAssistantMessage();
  const message = state.messages.find((item) => item.id === id);
  if (!message) return;
  if (message.text && !/[\s\n]$/.test(message.text)) message.text += ' ';
  message.text += clean;
  persistMessages();
  renderMessages();
}

function finalizeAssistantMessage() {
  if (!state.currentAssistantId) return;
  const message = state.messages.find((item) => item.id === state.currentAssistantId);
  if (message && !message.text.trim()) {
    state.messages = state.messages.filter((item) => item.id !== state.currentAssistantId);
  }
  state.currentAssistantId = null;
  persistMessages();
  renderMessages();
}

function addTyping() {
  if (state.typingId) return;
  state.typingId = cryptoRandomId();
  renderMessages();
}

function removeTyping() {
  if (!state.typingId) return;
  state.typingId = null;
  renderMessages();
}

function renderMessages() {
  elements.messageList.replaceChildren();
  const visibleMessages = state.messages.filter((message) => message.text || message.id === state.currentAssistantId);

  if (!visibleMessages.length && !state.typingId) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    const content = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = 'Cuộc trò chuyện đang trắng tinh';
    const description = document.createElement('span');
    description.textContent = 'Bấm micro và hỏi thử: “Hôm nay kể tôi một chuyện vui đi.”';
    content.append(title, description);
    empty.append(content);
    elements.messageList.append(empty);
    return;
  }

  for (const message of visibleMessages) {
    elements.messageList.append(createMessageElement(message));
  }
  if (state.typingId) elements.messageList.append(createTypingElement());
  requestAnimationFrame(() => {
    if (isNearBottom()) scrollToBottom();
    else updateScrollButton();
  });
}

function createMessageElement(message) {
  const article = document.createElement('article');
  article.className = `message ${message.role}`;
  article.dataset.id = message.id;

  const bubble = document.createElement('div');
  bubble.className = 'message-bubble';
  const text = document.createElement('div');
  text.className = 'message-text';
  text.textContent = message.text || '…';
  const time = document.createElement('time');
  time.className = 'message-time';
  time.dateTime = new Date(message.time).toISOString();
  time.textContent = formatTime(message.time);
  bubble.append(text, time);
  article.append(bubble);
  return article;
}

function createTypingElement() {
  const article = document.createElement('article');
  article.className = 'message assistant';
  const bubble = document.createElement('div');
  bubble.className = 'message-bubble';
  const dots = document.createElement('span');
  dots.className = 'typing-dots';
  dots.setAttribute('aria-label', 'Xiaozhi đang soạn câu trả lời');
  dots.append(document.createElement('i'), document.createElement('i'), document.createElement('i'));
  bubble.append(dots);
  article.append(bubble);
  return article;
}

function clearHistory() {
  if (state.messages.length && !window.confirm('Xóa toàn bộ lịch sử trò chuyện trên thiết bị này?')) return;
  state.messages = [];
  state.currentAssistantId = null;
  state.typingId = null;
  persistMessages();
  renderMessages();
  toast('Đã quét sạch lịch sử. Trắng hơn cả CV chưa có kinh nghiệm.', 'success');
}

function loadMessages() {
  try {
    const parsed = JSON.parse(localStorage.getItem('xz-chat-history') || '[]');
    return Array.isArray(parsed) ? parsed.filter((item) => item && ['user', 'assistant'].includes(item.role)).slice(-80) : [];
  } catch { return []; }
}

function persistMessages() {
  localStorage.setItem('xz-chat-history', JSON.stringify(state.messages.slice(-80)));
}

function toggleMute() {
  state.muted = !state.muted;
  localStorage.setItem('xz-muted', state.muted ? '1' : '0');
  if (state.muted) stopAllPlayback();
  updateMuteButton();
}

function updateMuteButton() {
  elements.muteButton.setAttribute('aria-pressed', state.muted ? 'true' : 'false');
  elements.muteButton.lastChild.textContent = state.muted ? ' Đang tắt tiếng' : ' Âm thanh';
}

function applySavedTheme() {
  const saved = localStorage.getItem('xz-theme');
  const theme = saved || (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
  document.documentElement.dataset.theme = theme;
}

function toggleTheme() {
  const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
  document.documentElement.dataset.theme = next;
  localStorage.setItem('xz-theme', next);
}

async function login(event) {
  event.preventDefault();
  elements.loginError.textContent = '';
  const button = elements.loginForm.querySelector('button');
  button.disabled = true;
  try {
    await apiRequest('api/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accessKey: elements.accessKey.value })
    });
    elements.accessKey.value = '';
    hideLogin();
    connectBridge();
  } catch (error) {
    elements.loginError.textContent = error.message;
    elements.accessKey.select();
  } finally {
    button.disabled = false;
  }
}

async function logout() {
  state.manualClose = true;
  clearTimeout(state.reconnectTimer);
  try { state.socket?.close(1000, 'logout'); } catch {}
  stopCapture(true);
  await apiRequest('api/session', { method: 'DELETE' }).catch(() => {});
  showLogin();
}

function showLogin() {
  elements.loginOverlay.classList.remove('hidden');
  setTimeout(() => elements.accessKey.focus(), 50);
}

function hideLogin() {
  elements.loginOverlay.classList.add('hidden');
}

async function apiRequest(relativePath, options = {}) {
  const response = await fetch(new URL(relativePath, document.baseURI), {
    credentials: 'same-origin',
    cache: 'no-store',
    ...options
  });
  let payload = {};
  try { payload = await response.json(); } catch {}
  if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`);
  return payload;
}

function toast(message, kind = '', duration = 4500) {
  const item = document.createElement('div');
  item.className = `toast ${kind}`.trim();
  item.textContent = message;
  elements.toastRegion.append(item);
  setTimeout(() => item.remove(), duration);
}

function updateScrollButton() {
  elements.scrollButton.classList.toggle('hidden', isNearBottom());
}

function isNearBottom() {
  const { scrollTop, scrollHeight, clientHeight } = elements.messageList;
  return scrollHeight - scrollTop - clientHeight < 100;
}

function scrollToBottom() {
  elements.messageList.scrollTo({ top: elements.messageList.scrollHeight, behavior: 'smooth' });
  elements.scrollButton.classList.add('hidden');
}

function formatTime(timestamp) {
  return new Intl.DateTimeFormat('vi-VN', { hour: '2-digit', minute: '2-digit' }).format(timestamp);
}

function cryptoRandomId() {
  if (crypto?.randomUUID) return crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function microphoneErrorMessage(error) {
  if (location.protocol !== 'https:' && location.hostname !== 'localhost') return 'Micro chỉ hoạt động qua HTTPS. Bật SSL cho domain trước đã.';
  if (error?.name === 'NotAllowedError') return 'Trình duyệt chưa được cấp quyền micro. Mở quyền Microphone cho website rồi thử lại.';
  if (error?.name === 'NotFoundError') return 'Không tìm thấy micro trên thiết bị.';
  return `Không mở được micro: ${error?.message || 'lỗi chưa xác định'}`;
}

function registerServiceWorker() {
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register(new URL('sw.js', document.baseURI)).catch(() => {});
  }
}
