// ============================================================
// public/app.js — клиентская логика мессенджера
// Авторизация, WebSocket, чат, медиа, звонки WebRTC, темы
// ============================================================

// ---------- Утилиты ----------
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));
const fmtTime = (ts) => {
  const d = new Date(ts);
  return d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
};
const debounce = (fn, ms) => {
  let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
};

// ---------- Состояние ----------
const state = {
  token: localStorage.getItem('token') || null,
  me: null,
  users: [],                 // [{ username, online }]
  active: null,              // выбранный собеседник
  unread: {},                // username -> count
  messages: [],              // загруженные сообщения текущего чата (последние 200)
  oldestLoaded: null,        // id самого старого сообщения (для подгрузки)
  replyTo: null,             // объект сообщения для reply
  typingTimer: null,
  ws: null,
  wsReady: false,
  typingPeers: {},           // username -> таймер скрытия
  theme: localStorage.getItem('theme') || 'auto'
};

// ---------- Звук входящего (Web Audio, без файлов) ----------
let audioCtx = null;
function playBeep(freq = 880, dur = 0.12, vol = 0.05) {
  try {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const o = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    o.type = 'sine'; o.frequency.value = freq;
    g.gain.value = vol;
    o.connect(g); g.connect(audioCtx.destination);
    o.start();
    g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + dur);
    o.stop(audioCtx.currentTime + dur + 0.02);
  } catch {}
}

// ---------- Тема ----------
function applyTheme() {
  const t = state.theme;
  let dark = true;
  if (t === 'light') dark = false;
  else if (t === 'dark') dark = true;
  else dark = !window.matchMedia('(prefers-color-scheme: light)').matches;
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  const tog = $('#themeToggle');
  if (tog) tog.checked = dark;
}
window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => {
  if (state.theme === 'auto') applyTheme();
});

// ---------- API ----------
async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts
  });
  if (!res.ok) {
    let err = 'Ошибка';
    try { err = (await res.json()).error || err; } catch {}
    throw new Error(err);
  }
  return res.json();
}

// ---------- Авторизация ----------
function showAuth() {
  $('#auth').classList.remove('hidden');
  $('#app').classList.add('hidden');
}
function showApp() {
  $('#auth').classList.add('hidden');
  $('#app').classList.remove('hidden');
}

$('#btnLogin').onclick = async () => {
  $('#authErr').textContent = '';
  try {
    const data = await api('/api/login', {
      method: 'POST',
      body: JSON.stringify({ username: $('#authUser').value.trim(), password: $('#authPass').value })
    });
    localStorage.setItem('token', data.token);
    state.token = data.token;
    state.me = data.username;
    await boot();
  } catch (e) { $('#authErr').textContent = e.message; }
};

$('#btnReg').onclick = async () => {
  $('#authErr').textContent = '';
  try {
    await api('/api/register', {
      method: 'POST',
      body: JSON.stringify({ username: $('#authUser').value.trim(), password: $('#authPass').value })
    });
    $('#authErr').style.color = 'var(--green)';
    $('#authErr').textContent = 'Аккаунт создан, войдите';
    setTimeout(() => { $('#authErr').style.color = ''; $('#authErr').textContent = ''; }, 2000);
  } catch (e) { $('#authErr').style.color = ''; $('#authErr').textContent = e.message; }
};

// ---------- WebSocket ----------
function connectWS() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  state.ws = new WebSocket(`${proto}://${location.host}`);
  state.ws.onopen = () => {
    state.wsReady = true;
    state.ws.send(JSON.stringify({ type: 'auth', token: state.token }));
  };
  state.ws.onclose = () => {
    state.wsReady = false;
    setTimeout(connectWS, 1500); // авто-reconnect
  };
  state.ws.onmessage = (ev) => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    handleWS(m);
  };
}

function wsSend(obj) {
  if (state.wsReady && state.ws && state.ws.readyState === 1) {
    state.ws.send(JSON.stringify(obj));
  }
}

function handleWS(m) {
  switch (m.type) {
    case 'auth_fail':
      localStorage.removeItem('token');
      location.reload();
      break;
    case 'auth_ok':
      state.me = m.username;
      $('#meName').textContent = state.me;
      loadUsers();
      break;
    case 'presence':
      updatePresence(m.username, m.online);
      break;
    case 'message':
      onIncomingMessage(m.message);
      break;
    case 'edit':
      onEditMessage(m.id, m.body);
      break;
    case 'delete':
      onDeleteMessage(m.id);
      break;
    case 'typing':
      onTyping(m.from);
      break;
    // ---- WebRTC сигналинг ----
    case 'call_offer':
    case 'call_answer':
    case 'call_ice':
    case 'call_invite':
    case 'call_leave':
      rtcHandleSignal(m);
      break;
  }
}

// ---------- Контакты ----------
async function loadUsers() {
  const data = await api(`/api/users?token=${encodeURIComponent(state.token)}`);
  state.me = data.me;
  state.users = data.users;
  renderContacts();
}

function updatePresence(username, online) {
  const u = state.users.find(x => x.username === username);
  if (u) { u.online = online; renderContacts(); }
  if (state.active === username) {
    $('#chatStatus').textContent = online ? 'онлайн' : 'офлайн';
    $('#chatStatus').style.color = online ? 'var(--green)' : 'var(--fg2)';
  }
}

function renderContacts() {
  const box = $('#contacts');
  box.innerHTML = '';
  for (const u of state.users) {
    const unread = state.unread[u.username] || 0;
    const typing = !!state.typingPeers[u.username];
    const el = document.createElement('div');
    el.className = 'contact' + (state.active === u.username ? ' active' : '');
    el.innerHTML = `
      <div class="avatar"></div>
      <div class="contact-info">
        <div class="contact-name">${esc(u.username)}</div>
        <div class="contact-status" style="color:${typing ? 'var(--accent)' : (u.online ? 'var(--green)' : 'var(--fg2)')}">
          ${typing ? 'печатает…' : (u.online ? 'онлайн' : 'офлайн')}
        </div>
      </div>
      ${unread ? `<div class="badge">${unread}</div>` : ''}
      <div class="dot" style="background:${u.online ? 'var(--green)' : 'var(--gray)'}"></div>
    `;
    el.onclick = () => selectContact(u.username);
    box.appendChild(el);
  }
}

async function selectContact(username) {
  state.active = username;
  state.unread[username] = 0;
  state.messages = [];
  state.oldestLoaded = null;
  state.replyTo = null;
  $('#replyBar').classList.add('hidden');
  $('#chatName').textContent = username;
  const u = state.users.find(x => x.username === username);
  $('#chatStatus').textContent = u?.online ? 'онлайн' : 'офлайн';
  $('#chatStatus').style.color = u?.online ? 'var(--green)' : 'var(--fg2)';
  $('#messages').innerHTML = '';
  renderContacts();
  await loadHistory();
  scrollDown(true);
}

async function loadHistory(before = 0) {
  if (!state.active) return;
  const rows = await api(`/api/history?token=${encodeURIComponent(state.token)}&peer=${encodeURIComponent(state.active)}&before=${before}`);
  if (!rows.length) return;
  const container = $('#messages');
  const prevScrollHeight = container.scrollHeight;
  for (const m of rows) appendMessage(m, true);
  state.oldestLoaded = rows[0].id;
  if (before) {
    container.scrollTop = container.scrollHeight - prevScrollHeight;
  }
  trimDOM();
}

// ---------- Сообщения ----------
function renderMessageBody(m) {
  if (m.deleted) return `<i>сообщение удалено</i>`;
  let html = '';
  if (m.media) {
    if (m.media_type === 'image') {
      html += `<img class="media" loading="lazy" src="${m.media}" alt="">`;
    } else if (m.media_type === 'video') {
      html += `<video class="media" controls preload="none" loading="lazy" src="${m.media}"></video>`;
    }
  }
  if (m.body) html += `<div class="text">${esc(m.body)}</div>`;
  return html;
}

function appendMessage(m, prepend = false) {
  const container = $('#messages');
  const el = document.createElement('div');
  const mine = m.from_user === state.me;
  el.className = 'msg ' + (mine ? 'mine' : 'them');
  el.dataset.id = m.id;

  // цитата (reply)
  let replyHtml = '';
  if (m.reply_id) {
    const r = state.messages.find(x => x.id === m.reply_id);
    if (r) replyHtml = `<div class="reply-quote">${esc(r.body || 'медиа')}</div>`;
  }

  el.innerHTML = `
    ${replyHtml}
    ${renderMessageBody(m)}
    <div class="msg-meta">
      <span class="time">${fmtTime(m.created_at)}</span>
      ${m.edited ? '<span class="edited">изм.</span>' : ''}
      ${mine && !m.deleted ? '<button class="msg-btn act-edit">✎</button><button class="msg-btn act-del">×</button>' : ''}
      ${!m.deleted ? '<button class="msg-btn act-reply">↩</button>' : ''}
    </div>
  `;

  el.querySelector('.act-reply')?.addEventListener('click', () => setReply(m));
  el.querySelector('.act-edit')?.addEventListener('click', () => editMessage(m));
  el.querySelector('.act-del')?.addEventListener('click', () => deleteMessage(m));

  if (prepend) container.prepend(el);
  else container.appendChild(el);

  // плавное появление
  requestAnimationFrame(() => el.classList.add('show'));

  // медиа: ленивая подгрузка через IntersectionObserver
  el.querySelectorAll('img.media, video.media').forEach(md => {
    if (!('IntersectionObserver' in window)) return;
    const io = new IntersectionObserver(entries => {
      entries.forEach(e => { if (e.isIntersecting) { io.disconnect(); } });
    }, { root: container, rootMargin: '200px' });
    io.observe(md);
  });

  if (!prepend && !state.messages.find(x => x.id === m.id)) state.messages.push(m);
}

function onIncomingMessage(m) {
  if (m.from_user === state.active || m.to_user === state.active) {
    appendMessage(m, false);
    scrollDown();
    if (m.from_user !== state.me && document.hidden) {
      notify(m.from_user, m.body || 'медиа');
    }
    if (m.from_user === state.me) return;
    if (state.active !== m.from_user) {
      state.unread[m.from_user] = (state.unread[m.from_user] || 0) + 1;
      renderContacts();
    }
    playBeep(880);
  } else {
    state.unread[m.from_user] = (state.unread[m.from_user] || 0) + 1;
    renderContacts();
    playBeep(880);
    if (document.hidden) notify(m.from_user, m.body || 'медиа');
  }
}

function onEditMessage(id, body) {
  const m = state.messages.find(x => x.id === id);
  if (m) { m.body = body; m.edited = 1; }
  const el = $(`#messages .msg[data-id="${id}"]`);
  if (el) {
    const t = el.querySelector('.text');
    if (t) t.textContent = body;
    else {
      const d = document.createElement('div');
      d.className = 'text'; d.textContent = body;
      el.insertBefore(d, el.querySelector('.msg-meta'));
    }
    if (!el.querySelector('.edited')) {
      const s = document.createElement('span');
      s.className = 'edited'; s.textContent = 'изм.';
      el.querySelector('.msg-meta').prepend(s);
    }
  }
}

function onDeleteMessage(id) {
  const m = state.messages.find(x => x.id === id);
  if (m) { m.deleted = 1; m.body = null; m.media = null; }
  const el = $(`#messages .msg[data-id="${id}"]`);
  if (el) {
    el.innerHTML = `<i>сообщение удалено</i><div class="msg-meta"><span class="time">${fmtTime(Date.now())}</span></div>`;
  }
}

function setReply(m) {
  state.replyTo = m;
  $('#replyText').textContent = (m.body || 'медиа').slice(0, 80);
  $('#replyBar').classList.remove('hidden');
  $('#input').focus();
}

$('#replyCancel').onclick = () => {
  state.replyTo = null;
  $('#replyBar').classList.add('hidden');
};

function editMessage(m) {
  const v = prompt('Редактировать сообщение:', m.body || '');
  if (v === null) return;
  wsSend({ type: 'edit', id: m.id, body: v });
}

function deleteMessage(m) {
  if (!confirm('Удалить сообщение?')) return;
  wsSend({ type: 'delete', id: m.id });
}

// ---------- Отправка ----------
function sendText() {
  const input = $('#input');
  const text = input.value.trim();
  if (!text || !state.active) return;
  wsSend({
    type: 'message',
    to: state.active,
    body: text,
    replyId: state.replyTo?.id || null
  });
  input.value = '';
  input.style.height = 'auto';
  state.replyTo = null;
  $('#replyBar').classList.add('hidden');
}

$('#btnSend').onclick = sendText;
$('#input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendText(); }
});
$('#input').addEventListener('input', (e) => {
  e.target.style.height = 'auto';
  e.target.style.height = Math.min(e.target.scrollHeight, 120) + 'px';
});

// «печатает…»
$('#input').addEventListener('input', debounce(() => {
  if (state.active) wsSend({ type: 'typing', to: state.active });
}, 400));

function onTyping(from) {
  state.typingPeers[from] = true;
  renderContacts();
  clearTimeout(state.typingPeers[from + '_t']);
  state.typingPeers[from + '_t'] = setTimeout(() => {
    delete state.typingPeers[from];
    renderContacts();
  }, 2500);
}

// ---------- Медиа ----------
$('#btnAttach').onclick = () => $('#fileInput').click();
$('#fileInput').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  if (file.size > 50 * 1024 * 1024) { alert('Файл больше 50 МБ'); e.target.value = ''; return; }
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  const isVideo = file.type.startsWith('video') || ['mp4', 'webm', 'ogg'].includes(ext);
  const isImage = file.type.startsWith('image') || ['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(ext);
  if (!isVideo && !isImage) { alert('Только фото и видео'); e.target.value = ''; return; }

  try {
    const buf = await file.arrayBuffer();
    const res = await fetch(`/api/upload?token=${encodeURIComponent(state.token)}&ext=${ext}`, {
      method: 'POST',
      body: buf
    });
    if (!res.ok) throw new Error('Ошибка загрузки');
    const { url } = await res.json();
    wsSend({
      type: 'message',
      to: state.active,
      media: url,
      mediaType: isVideo ? 'video' : 'image',
      replyId: state.replyTo?.id || null
    });
    state.replyTo = null;
    $('#replyBar').classList.add('hidden');
  } catch (err) {
    alert(err.message);
  } finally {
    e.target.value = '';
  }
});

// ---------- Скролл и ленивая история ----------
const messagesEl = $('#messages');
function scrollDown(force = false) {
  const near = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 120;
  if (force || near) messagesEl.scrollTop = messagesEl.scrollHeight;
  updateDownBtn();
}
function updateDownBtn() {
  const near = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 120;
  $('#btnDown').classList.toggle('hidden', near);
}
messagesEl.addEventListener('scroll', () => {
  updateDownBtn();
  if (messagesEl.scrollTop < 80 && state.active && state.oldestLoaded) {
    loadHistory(state.oldestLoaded).catch(() => {});
  }
});
$('#btnDown').onclick = () => scrollDown(true);

// лимит 200 сообщений в DOM
function trimDOM() {
  const items = $$('#messages .msg');
  if (items.length > 200) {
    const remove = items.length - 200;
    for (let i = 0; i < remove; i++) items[i].remove();
    // также подрезаем state.messages
    state.messages = state.messages.slice(-200);
  }
}

// ---------- Уведомления ----------
function notify(title, body) {
  if (!('Notification' in window)) return;
  if (Notification.permission === 'granted') {
    new Notification(title, { body, silent: true });
  } else if (Notification.permission !== 'denied') {
    Notification.requestPermission();
  }
}

// ---------- Настройки ----------
$('#btnSettings').onclick = () => $('#settings').classList.remove('hidden');
$('#btnCloseSettings').onclick = () => $('#settings').classList.add('hidden');
$('#themeToggle').addEventListener('change', (e) => {
  state.theme = e.target.checked ? 'dark' : 'light';
  localStorage.setItem('theme', state.theme);
  applyTheme();
});

$('#btnLogout').onclick = async () => {
  try { await api('/api/logout', { method: 'POST', body: JSON.stringify({ token: state.token }) }); } catch {}
  localStorage.removeItem('token');
  location.reload();
};

$('#btnChangePw').onclick = async () => {
  $('#pwMsg').textContent = '';
  try {
    await api('/api/password', {
      method: 'POST',
      body: JSON.stringify({ token: state.token, oldPw: $('#oldPw').value, newPw: $('#newPw').value })
    });
    $('#pwMsg').style.color = 'var(--green)';
    $('#pwMsg').textContent = 'Пароль изменён';
    $('#oldPw').value = ''; $('#newPw').value = '';
  } catch (e) {
    $('#pwMsg').style.color = 'var(--danger)';
    $('#pwMsg').textContent = e.message;
  }
};

// ============================================================
// WebRTC — аудиозвонок и демонстрация экрана 720p@30fps
// ============================================================
const rtc = {
  room: null,                // идентификатор звонка
  peers: new Map(),          // username -> { pc, stream, audioEl }
  localStream: null,         // аудио/видео с микрофона
  screenStream: null,        // демонстрация экрана
  startedAt: null,
  timer: null,
  active: false,
  muted: false,
  speakerOff: false,
  participants: new Set()
};

const ICE = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };

function newPC(peer) {
  const pc = new RTCPeerConnection(ICE);
  pc.onicecandidate = (e) => {
    if (e.candidate) wsSend({ type: 'call_ice', to: peer, candidate: e.candidate });
  };
  pc.ontrack = (e) => {
    const wrap = rtc.peers.get(peer);
    if (!wrap) return;
    wrap.stream = e.streams[0];
    renderCallVideos();
  };
  return pc;
}

async function startCall(withVideo = false, screen = false) {
  if (!state.active) { alert('Выберите контакт'); return; }
  if (rtc.active) { alert('Вы уже в звонке'); return; }

  rtc.active = true;
  rtc.room = 'room_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
  rtc.participants = new Set([state.me, state.active]);
  rtc.startedAt = Date.now();
  rtc.timer = setInterval(updateCallTimer, 1000);

  // локальный поток
  try {
    rtc.localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: withVideo });
  } catch {
    alert('Нет доступа к микрофону');
  }

  // приглашаем собеседника
  wsSend({ type: 'call_invite', to: [state.active], room: rtc.room });

  // создаём offer для собеседника
  const pc = newPC(state.active);
  rtc.peers.set(state.active, { pc, stream: rtc.localStream, audioEl: null });
  rtc.localStream?.getTracks().forEach(t => pc.addTrack(t, rtc.localStream));
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  wsSend({ type: 'call_offer', to: state.active, sdp: offer, room: rtc.room });

  showCallWindow();
  updateCallTimer();
  renderCallVideos();
  renderCallParticipants();
  if (screen) shareScreen();
}

async function acceptCall(from, sdp, room) {
  if (!rtc.active) {
    rtc.active = true;
    rtc.room = room;
    rtc.participants = new Set([state.me]);
    rtc.startedAt = Date.now();
    rtc.timer = setInterval(updateCallTimer, 1000);
    try {
      rtc.localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    } catch {}
    showCallWindow();
  }
  rtc.participants.add(from);
  const pc = newPC(from);
  rtc.peers.set(from, { pc, stream: rtc.localStream, audioEl: null });
  rtc.localStream?.getTracks().forEach(t => pc.addTrack(t, rtc.localStream));
  await pc.setRemoteDescription(new RTCSessionDescription(sdp));
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  wsSend({ type: 'call_answer', to: from, sdp: answer, room: rtc.room });
  renderCallVideos();
  renderCallParticipants();
}

async function handleAnswer(from, sdp) {
  const wrap = rtc.peers.get(from);
  if (!wrap) return;
  await wrap.pc.setRemoteDescription(new RTCSessionDescription(sdp));
  renderCallVideos();
}

async function handleIce(from, candidate) {
  const wrap = rtc.peers.get(from);
  if (!wrap) return;
  try { await wrap.pc.addIceCandidate(new RTCIceCandidate(candidate)); } catch {}
}

function rtcHandleSignal(m) {
  if (m.type === 'call_invite') {
    if (rtc.active) return; // уже в звонке
    playBeep(1200, 0.2, 0.08);
    if (confirm(`Входящий звонок от ${m.from}. Принять?`)) {
      // ждём offer от инициатора
      rtc.pendingRoom = m.room;
    }
  }
  if (m.type === 'call_offer') {
    acceptCall(m.from, m.sdp, m.room);
  }
  if (m.type === 'call_answer') handleAnswer(m.from, m.sdp);
  if (m.type === 'call_ice') handleIce(m.from, m.candidate);
  if (m.type === 'call_leave') {
    const wrap = rtc.peers.get(m.from);
    if (wrap) { wrap.pc.close(); rtc.peers.delete(m.from); }
    rtc.participants.delete(m.from);
    renderCallVideos();
    renderCallParticipants();
    if (rtc.participants.size <= 1) endCall();
  }
}

function updateCallTimer() {
  if (!rtc.startedAt) return;
  const s = Math.floor((Date.now() - rtc.startedAt) / 1000);
  const mm = String(Math.floor(s / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  const t = `${mm}:${ss}`;
  $('#callTimer').textContent = t;
  $('#callMinTimer').textContent = t;
}

function renderCallVideos() {
  const box = $('#callVideos');
  box.innerHTML = '';
  for (const [peer, wrap] of rtc.peers) {
    const v = document.createElement('video');
    v.autoplay = true; v.playsInline = true;
    v.srcObject = wrap.stream;
    v.className = 'call-video';
    box.appendChild(v);
  }
}

function renderCallParticipants() {
  const box = $('#callParticipants');
  box.innerHTML = '';
  for (const p of rtc.participants) {
    const d = document.createElement('div');
    d.className = 'participant';
    d.innerHTML = `<div class="avatar small"></div><span>${esc(p)}${p === state.me ? ' (вы)' : ''}</span>`;
    box.appendChild(d);
  }
}

function showCallWindow() {
  $('#call').classList.remove('hidden');
  $('#callMin').classList.add('hidden');
}

function endCall() {
  wsSend({ type: 'call_leave' });
  for (const [, wrap] of rtc.peers) { try { wrap.pc.close(); } catch {} }
  rtc.peers.clear();
  rtc.localStream?.getTracks().forEach(t => t.stop());
  rtc.screenStream?.getTracks().forEach(t => t.stop());
  rtc.localStream = null; rtc.screenStream = null;
  rtc.active = false; rtc.startedAt = null;
  clearInterval(rtc.timer); rtc.timer = null;
  rtc.participants.clear();
  $('#call').classList.add('hidden');
  $('#callMin').classList.add('hidden');
  renderCallVideos();
  renderCallParticipants();
}

$('#btnCall').onclick = () => startCall(false, false);
$('#btnScreen').onclick = async () => {
  if (!rtc.active) await startCall(false, true);
  else shareScreen();
};
$('#btnHangup').onclick = endCall;
$('#btnMinCall').onclick = () => {
  $('#call').classList.add('hidden');
  $('#callMin').classList.remove('hidden');
};
$('#btnRestoreCall').onclick = () => {
  $('#callMin').classList.add('hidden');
  $('#call').classList.remove('hidden');
};

$('#btnMic').onclick = () => {
  rtc.muted = !rtc.muted;
  rtc.localStream?.getAudioTracks().forEach(t => t.enabled = !rtc.muted);
  $('#btnMic').style.opacity = rtc.muted ? 0.4 : 1;
};
$('#btnSpeaker').onclick = () => {
  rtc.speakerOff = !rtc.speakerOff;
  for (const [, wrap] of rtc.peers) if (wrap.audioEl) wrap.audioEl.muted = rtc.speakerOff;
  $('#btnSpeaker').style.opacity = rtc.speakerOff ? 0.4 : 1;
};

async function shareScreen() {
  if (rtc.screenStream) { // выключить демонстрацию
    rtc.screenStream.getTracks().forEach(t => t.stop());
    rtc.screenStream = null;
    $('#btnShareScreen').style.opacity = 1;
    return;
  }
  try {
    rtc.screenStream = await navigator.mediaDevices.getDisplayMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30, max: 30 } },
      audio: false
    });
    const track = rtc.screenStream.getVideoTracks()[0];
    for (const [, wrap] of rtc.peers) {
      const sender = wrap.pc.getSenders().find(s => s.track && s.track.kind === 'video');
      if (sender) sender.replaceTrack(track);
      else wrap.pc.addTrack(track, rtc.screenStream);
    }
    track.onended = () => shareScreen();
    $('#btnShareScreen').style.opacity = 0.5;
  } catch (e) { alert('Не удалось начать демонстрацию: ' + e.message); }
}
$('#btnShareScreen').onclick = shareScreen;

// Добавление людей в звонок (до 6)
$('#btnAddToCall').onclick = () => {
  const box = $('#addCallList');
  box.innerHTML = '';
  const candidates = state.users.filter(u => !rtc.participants.has(u.username));
  if (!candidates.length) { box.textContent = 'Нет доступных контактов'; }
  for (const u of candidates) {
    const b = document.createElement('button');
    b.className = 'add-call-item';
    b.textContent = u.username;
    b.onclick = () => {
      if (rtc.participants.size >= 6) { alert('Максимум 6 участников'); return; }
      wsSend({ type: 'call_invite', to: [u.username], room: rtc.room });
      rtc.participants.add(u.username);
      // инициируем offer новому участнику
      (async () => {
        const pc = newPC(u.username);
        rtc.peers.set(u.username, { pc, stream: rtc.localStream, audioEl: null });
        rtc.localStream?.getTracks().forEach(t => pc.addTrack(t, rtc.localStream));
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        wsSend({ type: 'call_offer', to: u.username, sdp: offer, room: rtc.room });
      })();
      renderCallParticipants();
      $('#addCallModal').classList.add('hidden');
    };
    box.appendChild(b);
  }
  $('#addCallModal').classList.remove('hidden');
};
$('#btnCloseAddCall').onclick = () => $('#addCallModal').classList.add('hidden');

// ============================================================
// Запуск
// ============================================================
async function boot() {
  showApp();
  applyTheme();
  connectWS();
  await loadUsers();
}

// Автозаход по сохранённому токену
(async function init() {
  applyTheme();
  if (state.token) {
    try {
      const data = await api(`/api/users?token=${encodeURIComponent(state.token)}`);
      state.me = data.me;
      state.users = data.users;
      await boot();
      return;
    } catch {
      localStorage.removeItem('token');
      state.token = null;
    }
  }
  showAuth();
})();

// Запрос разрешения на уведомления при первом клике
document.addEventListener('click', () => {
  if ('Notification' in window && Notification.permission === 'default') {
    Notification.requestPermission();
  }
}, { once: true });