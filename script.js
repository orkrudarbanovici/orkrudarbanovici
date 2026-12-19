// ORK Rudar Banovići - glavna skripta (usklađena sa index.html)
'use strict';

// Adresa servera se podešava u index.html (window.API_ORIGIN); ovo je rezervna vrijednost.
const API_BASE = (window.API_ORIGIN || 'https://orkrudarbanovici-1.onrender.com') + '/api';
const SESSION_USER_KEY = 'club_session_user';
const SESSION_TOKEN_KEY = 'club_session_token';
const REMEMBER_KEY = 'club_remembered_user';
const GUEST_KEY = 'club_guest';
const GUEST_BLOCKED = ['chat', 'attendance', 'players', 'player', 'settings'];
const CLUB_NAME = 'ORK Rudar Banovići';
const CLUB_BADGE = 'rudar.png';

const PLAYER_POSITIONS = ['Golman', 'Lijevo krilo', 'Desno krilo', 'Lijevi vanjski', 'Srednji vanjski', 'Desni vanjski', 'Pivot'];
const PLAYER_GENERATIONS = ['2010/11', '2012/13', '2014/15', 'Mini Rukomet'];

const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------------------
// Stanje
// ---------------------------------------------------------------------------
let currentView = 'home';
let authMode = 'login';
let myAvatar = '';
let chatTimer = null;
let activeGeneration = '2010/11';
const avatarCache = {};
const avatarPending = {};

// ---------------------------------------------------------------------------
// Pomoćne funkcije
// ---------------------------------------------------------------------------
function currentUser() {
  try { return (sessionStorage.getItem(SESSION_USER_KEY) || '').trim(); } catch (e) { return ''; }
}

function setCurrentUser(name) {
  try {
    sessionStorage.removeItem(GUEST_KEY);
    if (name) sessionStorage.setItem(SESSION_USER_KEY, name);
    else {
      sessionStorage.removeItem(SESSION_USER_KEY);
      sessionStorage.removeItem(SESSION_TOKEN_KEY);
    }
  } catch (e) { /* ignore */ }
}

function isGuest() {
  try { return sessionStorage.getItem(GUEST_KEY) === '1'; } catch (e) { return false; }
}

function enterAsGuest() {
  setCurrentUser('');
  try { sessionStorage.setItem(GUEST_KEY, '1'); } catch (e) { return setAuthHint('Preglednik ne dozvoljava ulaz kao gost.', true); }
  myAvatar = '';
  lockApp(false);
  applyRoleUi();
  showView('home', { replace: true });
}

function currentToken() {
  try { return sessionStorage.getItem(SESSION_TOKEN_KEY) || ''; } catch (e) { return ''; }
}

function setToken(token) {
  try { sessionStorage.setItem(SESSION_TOKEN_KEY, token); } catch (e) { /* ignore */ }
}

function authHeaders() {
  const token = currentToken();
  return token ? { Authorization: 'Bearer ' + token } : {};
}

// Zapamćen korisnik za "Nastavi kao" (ostaje i nakon zatvaranja i odjave)
function rememberedUser() {
  try {
    const r = JSON.parse(localStorage.getItem(REMEMBER_KEY));
    return r && r.username ? r : null;
  } catch (e) { return null; }
}

function rememberUser(user) {
  const admin = user.username.toLowerCase() === 'admin';
  try {
    localStorage.setItem(REMEMBER_KEY, JSON.stringify({
      username: user.username,
      // admin se ne pamti bez lozinke
      token: admin ? '' : currentToken(),
      avatar: user.hasAvatar ? avatarUrl(user.username, user.avatarV) : ''
    }));
  } catch (e) { /* ignore */ }
}

function forgetUser() {
  try { localStorage.removeItem(REMEMBER_KEY); } catch (e) { /* ignore */ }
}

function isAdmin() {
  return currentUser().toLowerCase() === 'admin';
}

function h(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

// 18/10/2026
function formatDate(value) {
  const x = new Date(value);
  return isNaN(x) ? '' : `${pad2(x.getDate())}/${pad2(x.getMonth() + 1)}/${x.getFullYear()}`;
}

// 10:30
function formatTime(value) {
  const x = new Date(value);
  return isNaN(x) ? '' : `${pad2(x.getHours())}:${pad2(x.getMinutes())}`;
}

function formatRelativeTime(ts) {
  if (!ts) return '';
  const diff = Math.floor((Date.now() - Number(ts)) / 1000);
  if (diff < 60) return 'Upravo sada';
  if (diff < 3600) return `Prije ${Math.floor(diff / 60)} min`;
  if (diff < 86400) return `Prije ${Math.floor(diff / 3600)} h`;
  return formatDate(Number(ts));
}

let loaderDepth = 0;
let loaderTimer = null;

function revealLoader() {
  const loader = $('globalLoader');
  if (!loader) return;
  loader.hidden = false;
  loader.setAttribute('aria-busy', 'true');
}

// show=true/false dolaze u parovima. delay (ms) sprečava treperenje kad se nešto učita brzo.
function showLoader(show, text, delay = 0) {
  const loader = $('globalLoader');
  if (!loader) return;
  if (show) {
    loaderDepth++;
    if (text && $('globalLoaderText')) $('globalLoaderText').textContent = text;
    if (!loader.hidden) return;
    if (delay > 0) {
      if (!loaderTimer) {
        loaderTimer = setTimeout(() => {
          loaderTimer = null;
          if (loaderDepth > 0) revealLoader();
        }, delay);
      }
      return;
    }
    clearTimeout(loaderTimer);
    loaderTimer = null;
    revealLoader();
  } else {
    loaderDepth = Math.max(0, loaderDepth - 1);
    if (loaderDepth === 0) {
      clearTimeout(loaderTimer);
      loaderTimer = null;
      loader.hidden = true;
      loader.setAttribute('aria-busy', 'false');
    }
  }
}

async function withLoader(task, text = 'Podaci se učitavaju...') {
  showLoader(true, text, 250);
  try {
    return await task();
  } finally {
    showLoader(false);
  }
}

async function fetchJson(url, options = {}) {
  const method = String(options.method || 'GET').toUpperCase();
  let res;
  try {
    if (method === 'GET') {
      // Javni GET ide bez zaglavlja (brže, bez OPTIONS upita).
      // Token se šalje samo tamo gdje server mora znati ko pita.
      const needsUser = /\/(chat|gallery|attendance|players|auth\/me)(\/|\?|$)/.test(url);
      res = await fetch(url, needsUser ? { ...options, headers: authHeaders() } : options);
    } else {
      res = await fetch(url, {
        ...options,
        headers: {
          'Content-Type': 'application/json',
          ...authHeaders(),
          ...(options.headers || {})
        }
      });
    }
  } catch (e) {
    throw new Error('Server nije dostupan. Provjerite internet vezu ili pokušajte ponovo za minutu.');
  }
  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    // Token nedostaje ili je istekao: vrati na prijavu
    if (res.status === 401 && errData.auth && currentUser()) {
      forgetUser();
      logOut();
      setAuthHint('Prijava je istekla. Prijavite se ponovo.', true);
    }
    const error = new Error(errData.error || `Greška servera: ${res.status}`);
    error.auth = !!errData.auth;
    throw error;
  }
  return res.json();
}

// Smanjuje sliku prije slanja (manje podataka, brže učitavanje)
function fileToResizedDataUrl(file, maxSize, type = 'image/jpeg', quality = 0.82) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Nije moguće pročitati sliku.'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('Datoteka nije ispravna slika.'));
      img.onload = () => {
        const scale = Math.min(1, maxSize / Math.max(img.width, img.height));
        const w = Math.max(1, Math.round(img.width * scale));
        const hgt = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = hgt;
        const ctx = canvas.getContext('2d');
        if (type === 'image/jpeg') {
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, w, hgt);
        }
        ctx.drawImage(img, 0, 0, w, hgt);
        resolve(canvas.toDataURL(type, quality));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

// ---------------------------------------------------------------------------
// Avatari
// ---------------------------------------------------------------------------
function paintAvatar(el, name, src) {
  el.textContent = '';
  if (src) {
    const img = document.createElement('img');
    img.src = src;
    img.alt = name;
    el.appendChild(img);
  } else {
    el.textContent = ((name || '?').trim().charAt(0) || '?').toUpperCase();
  }
}

function updateHeaderAvatar() {
  const el = $('avatar');
  if (!el) return;
  paintAvatar(el, currentUser() || 'A', myAvatar);
  el.title = currentUser() || 'Korisnik';
  const wrap = el.closest('.avatar-wrap');
  if (wrap) wrap.classList.toggle('has-image', !!myAvatar);
}

// Slika profila se šalje kao obična slika (preglednik je pamti), ne kao dugačak tekst
function avatarUrl(name, version) {
  return API_BASE + '/avatar?name=' + encodeURIComponent(name) + '&v=' + (version || 0);
}

function fetchAvatar(name) {
  const key = name.toLowerCase();
  if (key in avatarCache) return Promise.resolve(avatarCache[key]);
  if (!avatarPending[key]) {
    avatarPending[key] = fetchJson(API_BASE + '/users/' + encodeURIComponent(name))
      .then(r => { avatarCache[key] = r.hasAvatar ? avatarUrl(r.username || name, r.avatarV) : ''; return avatarCache[key]; })
      .catch(() => { avatarCache[key] = ''; return ''; });
  }
  return avatarPending[key];
}

function fillAvatar(el, name) {
  const key = name.toLowerCase();
  paintAvatar(el, name, avatarCache[key] || '');
  if (!(key in avatarCache)) {
    fetchAvatar(name).then(src => { if (src) paintAvatar(el, name, src); });
  }
}

async function saveAvatar(dataUrl) {
  const user = currentUser();
  if (!user) return;
  const res = await fetchJson(API_BASE + '/users/' + encodeURIComponent(user) + '/avatar', {
    method: 'PUT',
    body: JSON.stringify({ avatar: dataUrl })
  });
  myAvatar = dataUrl ? avatarUrl(user, res.v) : '';
  if (rememberedUser() && rememberedUser().username === user) {
    rememberUser({ username: user, hasAvatar: !!dataUrl, avatarV: res.v });
  }
  avatarCache[user.toLowerCase()] = myAvatar;
  updateHeaderAvatar();
}

// ---------------------------------------------------------------------------
// Prijava / registracija
// ---------------------------------------------------------------------------
function lockApp(locked) {
  const overlay = $('loginOverlay');
  if (overlay) {
    overlay.style.display = locked ? 'flex' : 'none';
    overlay.setAttribute('aria-hidden', String(!locked));
  }
  document.body.classList.toggle('locked', locked);
}

function setAuthHint(message, isError) {
  const hint = $('authHint');
  if (!hint) return;
  hint.textContent = message;
  hint.style.color = isError ? '#f87171' : '';
}

function setAuthMode(mode) {
  authMode = mode;
  const isLogin = mode === 'login';
  if ($('loginTabBtn')) $('loginTabBtn').classList.toggle('active', isLogin);
  if ($('signupTabBtn')) $('signupTabBtn').classList.toggle('active', !isLogin);
  if ($('authTitle')) $('authTitle').textContent = isLogin ? 'Prijava' : 'Registracija';
  if ($('authSubmitBtn')) $('authSubmitBtn').textContent = isLogin ? 'Uđi' : 'Registruj se';
  setAuthHint(isLogin ? 'Prijavite se da nastavite.' : 'Kreirajte nalog da nastavite.', false);
}

function applyRoleUi() {
  const admin = isAdmin();
  const show = (id, visible, display = 'block') => { const n = $(id); if (n) n.style.display = visible ? display : 'none'; };
  show('announcementAdminBlock', admin);
  show('galleryAdminBlock', admin);
  show('matchForm', admin, '');
  show('matchAdminNotice', !admin);
  // Gost: CSS (body.guest) skriva sve što je samo za članove
  document.body.classList.toggle('guest', isGuest());
  if ($('logoutBtn')) $('logoutBtn').textContent = isGuest() ? 'Prijavi se' : 'Odjava';
}

// Ekran za prijavu: "Nastavi kao" ako je neko zapamćen, inače obrazac
function showAuthStart() {
  const saved = rememberedUser();
  setAuthMode('login');
  if ($('continueBox')) $('continueBox').hidden = !saved;
  if ($('authBox')) $('authBox').hidden = !!saved;
  if (!saved) return;
  paintAvatar($('continueAvatar'), saved.username, saved.avatar);
  $('continueBtn').textContent = 'Nastavi kao ' + saved.username;
  setAuthHint('', false);
}

function showAuthForm(username) {
  $('continueBox').hidden = true;
  $('authBox').hidden = false;
  setAuthMode('login');
  $('authName').value = username || '';
  $(username ? 'authPass' : 'authName').focus();
}

async function continueAsRemembered() {
  const saved = rememberedUser();
  if (!saved) return showAuthStart();
  if (!saved.token) return showAuthForm(saved.username); // admin: treba lozinka

  const btn = $('continueBtn');
  btn.disabled = true;
  showLoader(true, 'Povezivanje sa serverom...');
  try {
    setToken(saved.token);
    const res = await fetchJson(API_BASE + '/auth/me');
    setToken(res.token);
    await onLoggedIn(res.user);
  } catch (err) {
    setCurrentUser('');
    if (err.auth) {
      forgetUser();
      showAuthForm(saved.username);
      setAuthHint('Prijava je istekla. Upišite lozinku.', true);
    } else {
      setAuthHint(err.message, true);
    }
  } finally {
    btn.disabled = false;
    showLoader(false);
  }
}

async function onLoggedIn(user) {
  setCurrentUser(user.username);
  rememberUser(user);
  myAvatar = user.hasAvatar ? avatarUrl(user.username, user.avatarV) : '';
  avatarCache[user.username.toLowerCase()] = myAvatar;
  lockApp(false);
  updateHeaderAvatar();
  applyRoleUi();
  showView('home', { replace: true });
}

// Poruka na ekranu (alert() Chrome na telefonu zna tiho blokirati, pa se status prikazuje u stranici)
function showPushStatus(message, keepOpen) {
  let box = document.getElementById('pushStatusBox');
  if (!box) {
    box = document.createElement('div');
    box.id = 'pushStatusBox';
    box.style.cssText = 'position:fixed;left:12px;right:12px;bottom:16px;z-index:99999;background:#0b1f15;color:#e8fff1;border:1px solid #4ade80;border-radius:14px;padding:14px 40px 14px 16px;font-size:14px;line-height:1.45;white-space:pre-wrap;box-shadow:0 10px 30px rgba(0,0,0,.55);max-height:60vh;overflow:auto';
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = '×';
    close.setAttribute('aria-label', 'Zatvori');
    close.style.cssText = 'position:absolute;top:6px;right:10px;background:none;border:0;color:#e8fff1;font-size:24px;line-height:1;cursor:pointer';
    close.addEventListener('click', () => box.remove());
    const text = document.createElement('div');
    text.id = 'pushStatusText';
    box.append(text, close);
    document.body.appendChild(box);
  }
  document.getElementById('pushStatusText').textContent = message;
  clearTimeout(showPushStatus._t);
  if (!keepOpen) showPushStatus._t = setTimeout(() => { const b = document.getElementById('pushStatusBox'); if (b) b.remove(); }, 8000);
}

async function pushDiagnostics() {
  let workers = 'nema';
  try {
    const regs = await navigator.serviceWorker.getRegistrations();
    if (regs.length) workers = regs.map(r => ((r.active || r.waiting || r.installing || {}).scriptURL || '?') + ' [' + r.scope + ']').join('; ');
  } catch (e) { workers = 'nije dostupno'; }
  return 'Dozvola: ' + (('Notification' in window) ? Notification.permission : 'nema podrške') + '\n' +
    'OneSignal SDK učitan: ' + (window.OneSignal ? 'da' : 'ne') + '\n' +
    'Init završen: ' + (window.ONESIGNAL_INIT_DONE ? 'da' : 'ne') + '\n' +
    'Service worker: ' + workers + '\n' +
    'Adresa: ' + location.href + '\n' +
    'Greška: ' + (window.ONESIGNAL_INIT_ERROR || 'nema');
}

// Push notifikacije (OneSignal). Na iPhone-u rade samo kad je sajt dodan na početni ekran.
function enablePushNotifications() {
  closeMenu();
  showPushStatus('Provjeravam notifikacije...', true);
  const appId = window.ONESIGNAL_APP_ID || '';
  if (!appId || appId.indexOf('PASTE') === 0) {
    showPushStatus('Notifikacije još nisu podešene na sajtu.');
    return;
  }
  const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
  const standalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  if (isIos && !standalone) {
    showPushStatus('Na iPhone-u prvo dodajte sajt na početni ekran (Dijeli > Dodaj na početni ekran), otvorite ga odatle pa ponovo odaberite "Uključi notifikacije".', true);
    return;
  }
  if (!('Notification' in window)) {
    showPushStatus('Ovaj preglednik ne podržava notifikacije.', true);
    return;
  }
  if (Notification.permission === 'denied') {
    showPushStatus('Notifikacije su blokirane. Dozvolite ih u postavkama preglednika/telefona za ovaj sajt (ikona katanca kraj adrese > Notifikacije > Dozvoli).', true);
    return;
  }
  window.OneSignalDeferred = window.OneSignalDeferred || [];
  let sdkStarted = false;
  const sdkGuard = setTimeout(async () => {
    if (sdkStarted) return;
    showPushStatus('OneSignal se nije učitao (8 s). Najčešće ga blokira blokator reklama, Private DNS / AdGuard / NextDNS, VPN ili Brave štit.\n\n' + await pushDiagnostics(), true);
  }, 8000);
  window.OneSignalDeferred.push(async function (OneSignal) {
    sdkStarted = true;
    clearTimeout(sdkGuard);
    try {
      // sačekaj da završi OneSignal.init (do 5 s)
      for (let i = 0; i < 20 && !window.ONESIGNAL_INIT_DONE; i++) await new Promise(r => setTimeout(r, 250));
      showPushStatus('Tražim dozvolu...', true);
      await OneSignal.Notifications.requestPermission();
      if (!OneSignal.Notifications.permission) {
        showPushStatus('Dozvola za notifikacije nije data.\n\n' + await pushDiagnostics(), true);
        return;
      }
      try { await OneSignal.User.PushSubscription.optIn(); } catch (e) { /* ignore */ }
      showPushStatus('Dozvola data. Pravim pretplatu...', true);
      let subId = OneSignal.User.PushSubscription.id;
      for (let i = 0; i < 16 && !subId; i++) {
        await new Promise(r => setTimeout(r, 500));
        subId = OneSignal.User.PushSubscription.id;
      }
      if (subId) {
        showPushStatus('Notifikacije su uključene.\nID pretplate: ' + subId);
        updateNotifWarning();
      } else {
        showPushStatus('Dozvola je data, ali OneSignal nije napravio pretplatu.\n\n' + await pushDiagnostics(), true);
      }
    } catch (e) {
      showPushStatus('Notifikacije nije moguće uključiti: ' + (e && e.message ? e.message : e) + '\n\n' + await pushDiagnostics(), true);
    }
  });
}

// ---------------------------------------------------------------------------
// Redovnost (evidencija dolazaka na treninge)
// ---------------------------------------------------------------------------
const ATT_STATUS = {
  present: { label: 'Došao', next: 'optional' },
  optional: { label: 'Nije obavezan', next: 'absent' },
  absent: { label: 'Nije došao', next: 'present' }
};
const ATT_WEEKDAYS = ['Nedjelja', 'Ponedjeljak', 'Utorak', 'Srijeda', 'Četvrtak', 'Petak', 'Subota'];
const attState = { sessions: [], roster: [], meta: {}, tab: 'sessions', openId: null, timers: {} };

function todayISO() {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function attDayLabel(day) {
  const [y, m, d] = String(day).split('-').map(Number);
  const dt = new Date(y, (m || 1) - 1, d || 1);
  if (isNaN(dt)) return String(day);
  return `${ATT_WEEKDAYS[dt.getDay()]}, ${pad2(d)}.${pad2(m)}.${y}.`;
}

function attCounts(session) {
  const entries = session.entries || [];
  return {
    present: entries.filter(e => e.status === 'present').length,
    required: entries.filter(e => e.status !== 'optional').length
  };
}

async function loadAttendance() {
  const data = await fetchJson(API_BASE + '/attendance');
  return (Array.isArray(data) ? data : []).map(s => ({
    ...s,
    entries: (Array.isArray(s.entries) ? s.entries : []).map(e => ({
      name: String(e.name || ''),
      status: ATT_STATUS[e.status] ? e.status : 'absent',
      guest: !!e.guest
    }))
  }));
}

async function renderAttendance() {
  const list = $('attList');
  if (!list) return;
  if ($('attForm')) {
    $('attForm').hidden = !isAdmin();
    if (!$('attDate').value) $('attDate').value = todayISO();
  }
  try {
    const admin = isAdmin();
    const [sessions, matches, meta] = await withLoader(() => Promise.all([
      loadAttendance(),
      admin ? loadMatches() : Promise.resolve([]),
      loadPlayersMeta()
    ]));
    attState.sessions = sessions;
    attState.meta = meta || {};
    attState.roster = admin
      ? computePlayerStats(matches, true)
          .map(p => ({ key: p.key, name: p.name, number: p.number }))
          .sort((a, b) => a.name.localeCompare(b.name, 'bs'))
      : [];
  } catch (err) {
    list.innerHTML = '';
    list.appendChild(h('div', 'md-note', 'Nije moguće učitati redovnost. ' + err.message));
    return;
  }
  drawAttendance();
}

function drawAttendance() {
  const onSessions = attState.tab === 'sessions';
  if ($('attPanelSessions')) $('attPanelSessions').hidden = !onSessions;
  if ($('attPanelSummary')) $('attPanelSummary').hidden = onSessions;
  if ($('attTabSessions')) $('attTabSessions').classList.toggle('active', onSessions);
  if ($('attTabSummary')) $('attTabSummary').classList.toggle('active', !onSessions);
  if (onSessions) drawAttendanceSessions(); else drawAttendanceSummary();
}

function drawAttendanceSessions() {
  const box = $('attList');
  if (!box) return;
  box.innerHTML = '';
  if ($('attRosterNote')) $('attRosterNote').hidden = !(isAdmin() && !attState.roster.length);
  if (!attState.sessions.length) {
    box.appendChild(h('div', 'md-note', 'Još nema evidentiranih treninga.' + (isAdmin() ? ' Dodajte prvi trening iznad.' : '')));
    return;
  }
  const byDay = new Map();
  attState.sessions.forEach(s => {
    if (!byDay.has(s.day)) byDay.set(s.day, []);
    byDay.get(s.day).push(s);
  });
  [...byDay.entries()].sort((a, b) => (a[0] < b[0] ? 1 : -1)).forEach(([day, list]) => {
    list.sort((a, b) => (a.ts || 0) - (b.ts || 0));
    box.appendChild(h('div', 'att-day', attDayLabel(day)));
    list.forEach((s, i) => box.appendChild(buildAttendanceCard(s, i + 1)));
  });
}

// Spremanje promjena treninga (nakon kratke pauze, da se ne šalje zahtjev za svaki klik)
function attSaveSoon(session, statusEl) {
  clearTimeout(attState.timers[session.id]);
  statusEl.className = 'att-save';
  statusEl.textContent = 'Spremam...';
  attState.timers[session.id] = setTimeout(async () => {
    try {
      await fetchJson(API_BASE + '/attendance', { method: 'POST', body: JSON.stringify(session) });
      statusEl.textContent = 'Spremljeno ✓';
    } catch (err) {
      statusEl.className = 'att-save err';
      statusEl.textContent = 'Nije spremljeno: ' + err.message;
    }
  }, 500);
}

function buildAttendanceCard(session, number) {
  const card = h('div', 'att-session');
  const head = h('button', 'att-head');
  head.type = 'button';
  const titleBox = h('span', 'att-title-box');
  const title = h('span', 'att-title');
  const setTitle = () => { title.textContent = `Trening ${number}` + (session.label ? ' · ' + session.label : ''); };
  setTitle();
  titleBox.appendChild(title);
  if (session.generation) titleBox.appendChild(h('span', 'att-sub', 'Generacija ' + session.generation));
  const count = h('span', 'att-count');
  count.title = 'Došlo / obavezno';
  head.append(titleBox, count, h('span', 'att-chev', '▾'));
  const body = h('div', 'att-body');
  const saveStatus = h('span', 'att-save');

  const updateCount = () => {
    const c = attCounts(session);
    count.textContent = `${c.present}/${c.required}`;
  };
  const setOpen = (open) => {
    body.hidden = !open;
    card.classList.toggle('open', open);
    if (open) attState.openId = session.id;
    else if (attState.openId === session.id) attState.openId = null;
  };
  const persist = () => attSaveSoon(session, saveStatus);

  const buildTools = () => {
    const tools = h('div', 'att-tools');

    const editRow = h('div', 'att-edit-row');
    const dateInput = document.createElement('input');
    dateInput.type = 'date';
    dateInput.value = session.day;
    dateInput.title = 'Datum treninga';
    dateInput.addEventListener('change', () => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateInput.value)) { dateInput.value = session.day; return; }
      session.day = dateInput.value;
      persist();
      drawAttendanceSessions();
    });
    const labelInput = document.createElement('input');
    labelInput.type = 'text';
    labelInput.maxLength = 60;
    labelInput.placeholder = 'Naziv treninga';
    labelInput.value = session.label || '';
    labelInput.addEventListener('change', () => {
      session.label = labelInput.value.trim();
      setTitle();
      persist();
    });
    editRow.append(dateInput, labelInput);
    tools.appendChild(editRow);

    const addRow = h('div', 'att-add');
    const input = document.createElement('input');
    input.type = 'text';
    input.maxLength = 80;
    input.placeholder = 'Dodaj igrača (sa spiska ili novo ime)';
    const dlId = 'attDl_' + session.id;
    input.setAttribute('list', dlId);
    const dl = document.createElement('datalist');
    dl.id = dlId;
    const have = new Set(session.entries.map(e => nameKey(e.name)));
    attState.roster.filter(p => !have.has(p.key)).forEach(p => {
      const option = document.createElement('option');
      option.value = p.name;
      dl.appendChild(option);
    });
    const addBtn = h('button', 'btn small', 'Dodaj');
    addBtn.type = 'button';
    addBtn.addEventListener('click', () => {
      const name = input.value.trim().replace(/\s+/g, ' ');
      if (!name) return;
      const key = nameKey(name);
      if (have.has(key)) { alert('Taj igrač je već na ovom treningu.'); return; }
      const onRoster = attState.roster.find(p => p.key === key);
      session.entries.push({ name: onRoster ? onRoster.name : name, status: 'present', guest: !onRoster });
      updateCount();
      renderBody();
      persist();
    });
    addRow.append(input, dl, addBtn);
    tools.appendChild(addRow);

    const btnRow = h('div', 'att-btn-row');
    const allBtn = h('button', 'btn secondary small', 'Svi došli');
    allBtn.type = 'button';
    allBtn.title = 'Označi sve koji su "Nije došao" kao "Došao" (obavezni ostaju kako jesu)';
    allBtn.addEventListener('click', () => {
      session.entries.forEach(e => { if (e.status === 'absent') e.status = 'present'; });
      updateCount();
      renderBody();
      persist();
    });
    const delBtn = h('button', 'btn secondary small att-del', 'Obriši trening');
    delBtn.type = 'button';
    delBtn.addEventListener('click', async () => {
      if (!confirm('Obrisati ovaj trening?')) return;
      try {
        await fetchJson(API_BASE + '/attendance/' + encodeURIComponent(session.id), { method: 'DELETE' });
        attState.sessions = attState.sessions.filter(s => s.id !== session.id);
        drawAttendance();
      } catch (err) {
        alert('Trening nije obrisan: ' + err.message);
      }
    });
    btnRow.append(allBtn, delBtn, saveStatus);
    tools.appendChild(btnRow);
    return tools;
  };

  const renderBody = () => {
    body.innerHTML = '';
    const admin = isAdmin();
    if (!session.entries.length) body.appendChild(h('div', 'md-note', 'Nema igrača na ovom treningu.'));
    session.entries.forEach(entry => {
      const row = h('div', 'att-row');
      const nameEl = h('span', 'att-name', entry.name);
      if (entry.guest) nameEl.appendChild(h('span', 'att-guest', 'gost'));
      row.appendChild(nameEl);
      const chip = h(admin ? 'button' : 'span', 'att-chip ' + entry.status, ATT_STATUS[entry.status].label);
      if (admin) {
        chip.type = 'button';
        chip.addEventListener('click', () => {
          entry.status = ATT_STATUS[entry.status].next;
          chip.className = 'att-chip ' + entry.status;
          chip.textContent = ATT_STATUS[entry.status].label;
          updateCount();
          persist();
        });
      }
      row.appendChild(chip);
      if (admin && entry.guest) {
        const rm = h('button', 'att-rm', '×');
        rm.type = 'button';
        rm.title = 'Ukloni gosta sa treninga';
        rm.addEventListener('click', () => {
          session.entries = session.entries.filter(e => e !== entry);
          updateCount();
          renderBody();
          persist();
        });
        row.appendChild(rm);
      }
      body.appendChild(row);
    });
    if (admin) body.appendChild(buildTools());
  };

  head.addEventListener('click', () => setOpen(body.hidden));
  updateCount();
  renderBody();
  setOpen(attState.openId === session.id);
  card.append(head, body);
  return card;
}

async function createAttendance(day, label, generation) {
  const entries = attState.roster.map(p => {
    const gens = (attState.meta[p.key] && attState.meta[p.key].generations) || [];
    const outside = generation && gens.length && !gens.includes(generation);
    return { name: p.name, status: outside ? 'optional' : 'absent', guest: false };
  });
  const session = {
    id: 'att_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
    day, label, generation, entries, ts: Date.now()
  };
  await fetchJson(API_BASE + '/attendance', { method: 'POST', body: JSON.stringify(session) });
  attState.sessions.push(session);
  attState.openId = session.id;
  attState.tab = 'sessions';
  drawAttendance();
}

function drawAttendanceSummary() {
  const box = $('attSummary');
  if (!box) return;
  box.innerHTML = '';
  const gen = $('attGenFilter') ? $('attGenFilter').value : '';
  const period = $('attPeriod') ? $('attPeriod').value : 'all';

  let sessions = attState.sessions;
  if (period !== 'all') {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - Number(period));
    const cut = `${cutoff.getFullYear()}-${pad2(cutoff.getMonth() + 1)}-${pad2(cutoff.getDate())}`;
    sessions = sessions.filter(s => s.day >= cut);
  }

  const map = new Map();
  sessions.forEach(s => s.entries.forEach(e => {
    const key = nameKey(e.name);
    if (!key) return;
    let rec = map.get(key);
    if (!rec) {
      rec = { key, name: e.name, present: 0, required: 0, guestOnly: true };
      map.set(key, rec);
    }
    if (!e.guest) rec.guestOnly = false;
    if (e.status !== 'optional') {
      rec.required += 1;
      if (e.status === 'present') rec.present += 1;
    }
  }));

  let rows = [...map.values()];
  if (gen) rows = rows.filter(r => ((attState.meta[r.key] || {}).generations || []).includes(gen));

  box.appendChild(h('p', 'muted att-sum-note', `Treninga u odabranom razdoblju: ${sessions.length}`));
  if (!rows.length) {
    box.appendChild(h('div', 'md-note', 'Nema podataka za odabrani filter.'));
    return;
  }
  const pct = (r) => (r.required ? r.present / r.required : -1);
  rows.sort((a, b) => pct(b) - pct(a) || a.name.localeCompare(b.name, 'bs'));

  const head = h('div', 'att-sum-row att-sum-head');
  ['Igrač', 'Došao', 'Obavezno', '%'].forEach(label => head.appendChild(h('span', '', label)));
  box.appendChild(head);
  rows.forEach(r => {
    const row = h('div', 'att-sum-row');
    const nameEl = h('span', 'att-name', r.name);
    if (r.guestOnly) nameEl.appendChild(h('span', 'att-guest', 'gost'));
    row.appendChild(nameEl);
    row.appendChild(h('span', '', String(r.present)));
    row.appendChild(h('span', '', String(r.required)));
    const p = pct(r);
    const percent = p < 0 ? '—' : Math.round(p * 100) + '%';
    const cls = p < 0 ? '' : (p >= 0.8 ? ' good' : (p >= 0.5 ? ' mid' : ' low'));
    row.appendChild(h('span', 'att-pct' + cls, percent));
    box.appendChild(row);
  });
}

function initAttendanceUI() {
  const fill = (sel, first) => {
    if (!sel) return;
    sel.innerHTML = '';
    [['', first], ...PLAYER_GENERATIONS.map(g => [g, g])].forEach(([value, label]) => {
      const option = h('option', '', label);
      option.value = value;
      sel.appendChild(option);
    });
  };
  fill($('attGeneration'), 'Svi igrači');
  fill($('attGenFilter'), 'Sve generacije');
  if ($('attTabSessions')) $('attTabSessions').addEventListener('click', () => { attState.tab = 'sessions'; drawAttendance(); });
  if ($('attTabSummary')) $('attTabSummary').addEventListener('click', () => { attState.tab = 'summary'; drawAttendance(); });
  if ($('attPeriod')) $('attPeriod').addEventListener('change', drawAttendanceSummary);
  if ($('attGenFilter')) $('attGenFilter').addEventListener('change', drawAttendanceSummary);
  const form = $('attForm');
  if (form) {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!isAdmin()) return;
      const day = $('attDate').value;
      if (!day) { alert('Odaberite datum treninga.'); return; }
      const btn = $('attSubmit');
      btn.disabled = true;
      try {
        await createAttendance(day, $('attLabel').value.trim(), $('attGeneration').value);
        $('attLabel').value = '';
      } catch (err) {
        alert('Trening nije dodan: ' + err.message);
      } finally {
        btn.disabled = false;
      }
    });
  }
}

// Prikaz stanja notifikacija u Postavkama
function renderSettings() {
  const el = $('notifState');
  if (!el) return;
  let text;
  if (!('Notification' in window)) text = 'Ovaj preglednik ne podržava notifikacije.';
  else if (Notification.permission === 'granted') text = 'Dozvola u pregledniku: dozvoljeno. Ako obavijesti ne stižu, probajte "Osvježi".';
  else if (Notification.permission === 'denied') text = 'Dozvola u pregledniku: blokirano. Dozvolite je preko ikone katanca kraj adrese (Notifikacije > Dozvoli).';
  else text = 'Notifikacije još nisu uključene na ovom uređaju.';
  el.textContent = text;

  // Dijagnostika navigacije (privremeno)
  let dbg = $('navDebug');
  if (!dbg) { dbg = h('p', 'muted'); dbg.id = 'navDebug'; el.parentNode.appendChild(dbg); }
  const standalone = (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
  dbg.textContent = 'Dijagnostika: skripta v30 | PWA: ' + (standalone ? 'da' : 'ne') +
    ' | historija: ' + history.length + ' | hash: ' + (location.hash || '(prazan)') +
    ' | dubina: ' + (window.__navDepth || 0);
}

// Isključi notifikacije na ovom uređaju (dozvola u pregledniku ostaje, pa se kasnije ponovo uključuju jednim klikom)
function disablePushNotifications() {
  closeMenu();
  showPushStatus('Isključujem notifikacije...', true);
  window.OneSignalDeferred = window.OneSignalDeferred || [];
  let started = false;
  const guard = setTimeout(() => {
    if (!started) showPushStatus('OneSignal se nije učitao, pa notifikacije nije moguće isključiti. Probajte ponovo kasnije.', true);
  }, 8000);
  window.OneSignalDeferred.push(async function (OneSignal) {
    started = true;
    clearTimeout(guard);
    try {
      await OneSignal.User.PushSubscription.optOut();
      showPushStatus('Notifikacije su isključene na ovom uređaju. Ponovo ih uključujete preko "Uključi notifikacije".');
      if ($('notifWarning')) $('notifWarning').hidden = false;
    } catch (e) {
      showPushStatus('Isključivanje nije uspjelo: ' + (e && e.message ? e.message : e), true);
    }
  });
}

// Osvježi notifikacije: obriše service worker na ovom uređaju, ponovo učita sajt i ponovo prijavi uređaj
async function resetPushNotifications() {
  closeMenu();
  showPushStatus('Osvježavam notifikacije...', true);
  try {
    if ('serviceWorker' in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      for (const reg of regs) {
        try {
          const sub = reg.pushManager && await reg.pushManager.getSubscription();
          if (sub) await sub.unsubscribe();
        } catch (e) { /* ignore */ }
        try { await reg.unregister(); } catch (e) { /* ignore */ }
      }
    }
    sessionStorage.setItem('pushReset', '1');
    showPushStatus('Uređaj je odjavljen. Ponovo učitavam sajt...', true);
    setTimeout(() => location.reload(), 1200);
  } catch (e) {
    showPushStatus('Osvježavanje nije uspjelo: ' + (e && e.message ? e.message : e), true);
  }
}

// Nakon osvježavanja sajta automatski ponovo prijavi uređaj (ako je dozvola već data)
function resumePushReset() {
  let pending = false;
  try { pending = sessionStorage.getItem('pushReset') === '1'; sessionStorage.removeItem('pushReset'); } catch (e) { /* ignore */ }
  if (!pending) return;
  if ('Notification' in window && Notification.permission === 'granted') {
    setTimeout(enablePushNotifications, 800);
  } else {
    showPushStatus('Sad kliknite "Uključi notifikacije" da ponovo prijavite uređaj.', true);
  }
}

function logOut() {
  setCurrentUser('');
  myAvatar = '';
  if (rec.active) stopRecording(false);
  stopChatRefresh();
  resetChatState();
  closeMenu();
  updateHeaderAvatar();
  applyRoleUi();
  lockApp(true);
  showAuthStart();
}

// ---------------------------------------------------------------------------
// Navigacija
// ---------------------------------------------------------------------------
const VIEWS = {
  home: 'viewHome',
  announcements: 'viewAnnouncements',
  chat: 'viewChat',
  gallery: 'viewGallery',
  termini: 'viewTermini',
  matches: 'viewMatches',
  matchDetail: 'viewMatchDetail',
  players: 'viewPlayers',
  player: 'viewPlayer',
  settings: 'viewSettings',
  attendance: 'viewAttendance',
  standings: 'viewStandings'
};

function closeMenu() {
  const list = $('menuList');
  if (list) list.classList.remove('show');
  const btn = $('menuBtn');
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

// ---------------------------------------------------------------------------
// Pod-linkovi (hash rute) i dugme "nazad" u pregledniku
// ---------------------------------------------------------------------------
const ROUTE_SLUGS = {
  home: 'pocetna', announcements: 'obavijesti', chat: 'chat', gallery: 'galerija', termini: 'termini',
  matches: 'utakmice', matchDetail: 'utakmica', players: 'igraci', player: 'igrac',
  settings: 'postavke', attendance: 'prisustvo', standings: 'tabela'
};

function routeFor(name) {
  let hash = '#' + (ROUTE_SLUGS[name] || 'pocetna');
  if (name === 'matchDetail' && currentMatchId != null) hash += '/' + encodeURIComponent(currentMatchId);
  if (name === 'player' && currentPlayerKey) hash += '/' + encodeURIComponent(currentPlayerKey);
  return hash;
}

function parseRoute(hash) {
  const parts = String(hash || '').replace(/^#\/?/, '').split('/');
  const name = Object.keys(ROUTE_SLUGS).find(k => ROUTE_SLUGS[k] === parts[0]);
  if (!name) return null;
  let param = null;
  if (parts[1]) { try { param = decodeURIComponent(parts[1]); } catch (e) { param = parts[1]; } }
  return { name, param };
}

// opts.fromHistory: poziv iz "nazad/naprijed"; opts.replace: zamijeni trenutni zapis umjesto novog
function showView(name, opts) {
  opts = opts || {};
  if (!VIEWS[name]) name = 'home';
  if (isGuest() && GUEST_BLOCKED.includes(name)) return;
  const hash = routeFor(name);
  if (!opts.fromHistory) {
    try {
      if (opts.replace || location.hash === hash) history.replaceState({ view: name }, '', hash);
      else { history.pushState({ view: name }, '', hash); window.__navDepth = (window.__navDepth || 0) + 1; }
    } catch (e) { /* ignore */ }
  }
  renderViewPanel(name);
}

function renderViewPanel(name) {
  if (!VIEWS[name]) name = 'home';
  if (isGuest() && GUEST_BLOCKED.includes(name)) return;
  currentView = name;
  Object.keys(VIEWS).forEach(key => {
    const panel = $(VIEWS[key]);
    if (panel) panel.classList.toggle('active', key === name);
  });
  closeMenu();

  if (name !== 'chat' && typeof rec !== 'undefined' && rec.active) stopRecording(false);
  if (name === 'chat') startChatRefresh(); else stopChatRefresh();
  if (name === 'home') renderHome();
  if (name === 'announcements') renderAnnouncements();
  if (name === 'gallery') renderGallery();
  if (name === 'termini') renderTermini();
  if (name === 'matches') renderMatches();
  if (name === 'matchDetail') renderMatchDetail();
  if (name === 'players') renderPlayersList();
  if (name === 'player') renderPlayerPage();
  if (name === 'settings') renderSettings();
  if (name === 'attendance') renderAttendance();
  if (name === 'standings') renderStandings();
}


// Dugme "Nazad" u aplikaciji: ako postoji prethodni prikaz u historiji, vrati se na njega
function backTo(fallbackView) {
  if (history.state && history.state.view && history.length > 1 && window.__navDepth > 0) history.back();
  else showView(fallbackView);
}

// Otvori prikaz prema trenutnom hashu (pri učitavanju ili kad se pritisne nazad/naprijed)
function openRouteFromHash(replace) {
  const route = parseRoute(location.hash);
  if (!route) return showView('home', { replace: true });
  if (route.name === 'matchDetail') {
    if (route.param == null) return showView('matches', { replace: true });
    currentMatchId = route.param; currentMatchTab = 'details';
  }
  if (route.name === 'player') {
    if (route.param == null) return showView('players', { replace: true });
    currentPlayerKey = route.param;
  }
  if (replace) showView(route.name, { replace: true });
  else { showView(route.name, { fromHistory: true }); window.scrollTo(0, 0); }
}

// ---------------------------------------------------------------------------
// Termini (mijenja samo admin; tabela u index.html je početno stanje)
// ---------------------------------------------------------------------------
const TERMINI_CACHE = 'club_termini';
let terminiDefaults = null;
let terminiRows = [];

function terminiFromTable() {
  return [...document.querySelectorAll('#viewTermini tbody tr')].map(tr => {
    const [day, seniors, youth] = [...tr.cells].map(td => {
      const copy = td.cloneNode(true);
      copy.querySelectorAll('br').forEach(br => br.replaceWith('\n'));
      return copy.textContent.trim();
    });
    return { day, seniors, youth };
  });
}

function drawTermini(rows) {
  const body = document.querySelector('#viewTermini tbody');
  if (!body) return;
  terminiRows = rows;
  body.innerHTML = '';
  rows.forEach(row => {
    const tr = h('tr');
    [['Dan', row.day], ['Stariji', row.seniors], ['Mladi i golmani', row.youth]].forEach(([label, value]) => {
      const td = h('td', 'term-cell', value || '—');
      td.dataset.label = label;
      tr.appendChild(td);
    });
    body.appendChild(tr);
  });
}

async function renderTermini() {
  const card = document.querySelector('#viewTermini .term-card');
  if (!card) return;
  if (!terminiDefaults) terminiDefaults = terminiFromTable();
  if ($('terminiAdmin')) $('terminiAdmin').remove();

  // odmah pokaži zadnje poznate termine, pa osvježi sa servera
  let cached = null;
  try { cached = JSON.parse(localStorage.getItem(TERMINI_CACHE)); } catch (e) { /* ignore */ }
  drawTermini(Array.isArray(cached) ? cached : terminiDefaults);
  let loaded = false;
  try {
    const res = await fetchJson(API_BASE + '/termini');
    drawTermini(res.rows || terminiDefaults);
    try { localStorage.setItem(TERMINI_CACHE, JSON.stringify(terminiRows)); } catch (e) { /* ignore */ }
    loaded = true;
  } catch (e) {
    console.warn('Termini nisu učitani:', e.message);
  }
  // uređivanje samo sa svježim podacima, da se ne prepišu novije izmjene
  if (loaded && isAdmin() && !$('terminiAdmin')) card.appendChild(buildTerminiAdmin());
}

function buildTerminiAdmin() {
  const wrap = h('div', 'term-admin');
  wrap.id = 'terminiAdmin';
  const openBtn = h('button', 'btn', 'Uredi termine');
  openBtn.type = 'button';
  wrap.appendChild(openBtn);

  openBtn.addEventListener('click', () => {
    openBtn.hidden = true;
    const form = h('form', 'term-form');
    const inputs = terminiRows.map(row => {
      const group = h('fieldset');
      group.appendChild(h('legend', '', row.day));
      const field = (label, value) => {
        const box = h('label', '', label);
        const input = h('textarea');
        input.rows = 2;
        input.maxLength = 200;
        input.value = value === '—' ? '' : value;
        box.appendChild(input);
        group.appendChild(box);
        return input;
      };
      const seniors = field('Stariji', row.seniors);
      const youth = field('Mladi i golmani', row.youth);
      form.appendChild(group);
      return { day: row.day, seniors, youth };
    });

    const status = h('p', 'muted');
    const save = h('button', 'btn', 'Spremi termine');
    save.type = 'submit';
    const cancel = h('button', 'btn secondary', 'Odustani');
    cancel.type = 'button';
    cancel.addEventListener('click', () => { form.remove(); openBtn.hidden = false; });
    const buttons = h('div', 'form-row');
    buttons.append(save, cancel);
    form.append(buttons, status);

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      save.disabled = true;
      status.textContent = 'Spremanje...';
      try {
        const rows = inputs.map(i => ({ day: i.day, seniors: i.seniors.value.trim(), youth: i.youth.value.trim() }));
        await fetchJson(API_BASE + '/termini', { method: 'POST', body: JSON.stringify({ rows }) });
        await renderTermini();
      } catch (err) {
        status.textContent = 'Termini nisu spremljeni: ' + err.message;
        save.disabled = false;
      }
    });
    wrap.appendChild(form);
  });
  return wrap;
}

// ---------------------------------------------------------------------------
// Tabele (slika trenutne tabele po generaciji; objavljuje samo admin)
// ---------------------------------------------------------------------------
const STANDINGS_LABELS = { '2010/11': '10/11', '2012/13': '12/13', '2014/15': '14/15', 'Mini Rukomet': 'Mini rukomet' };
let standingsGen = '2010/11';
let standingsData = [];
let standingsMatches = [];
let standingsMeta = {};

// Dugme u meniju i prikaz se prave ovdje, pa index.html ne treba mijenjati.
function initStandingsUI() {
  const matchesBtn = $('matchesBtn');
  if (!$('standingsBtn') && matchesBtn && matchesBtn.parentNode) {
    const btn = h('button', 'menu-item', 'Tabele');
    btn.id = 'standingsBtn';
    matchesBtn.parentNode.insertBefore(btn, matchesBtn.nextSibling);
  }
  const mainEl = document.querySelector('main');
  if (!$('viewStandings') && mainEl) {
    const sec = h('section', 'view-panel');
    sec.id = 'viewStandings';
    mainEl.appendChild(sec);
  }
  if ($('standingsBtn')) $('standingsBtn').addEventListener('click', () => showView('standings'));
}

async function renderStandings() {
  const root = $('viewStandings');
  if (!root) return;
  try {
    standingsData = await withLoader(() => fetchJson(API_BASE + '/standings'));
  } catch (e) {
    root.innerHTML = '';
    const wrap = h('div', 'md-wrap');
    wrap.appendChild(h('div', 'md-note', e.message || 'Tabele trenutno nisu dostupne.'));
    root.appendChild(wrap);
    return;
  }
  // Utakmice i profili igrača služe za izračun procenta golova; ako ne uspiju, tabela se i dalje prikazuje.
  try {
    [standingsMatches, standingsMeta] = await Promise.all([loadMatches(), loadPlayersMeta()]);
  } catch (e) {
    standingsMatches = [];
    standingsMeta = {};
  }
  paintStandings();
}

function paintStandings() {
  const root = $('viewStandings');
  if (!root) return;
  root.innerHTML = '';
  const wrap = h('div', 'md-wrap');
  wrap.appendChild(h('h2', 'pl-title', 'Tabele'));

  const filters = h('div', 'st-filters');
  PLAYER_GENERATIONS.forEach(gen => {
    const b = h('button', 'st-gen-btn' + (gen === standingsGen ? ' active' : ''), STANDINGS_LABELS[gen] || gen);
    b.type = 'button';
    b.addEventListener('click', () => { standingsGen = gen; paintStandings(); });
    filters.appendChild(b);
  });
  wrap.appendChild(filters);

  const entry = (Array.isArray(standingsData) ? standingsData : []).find(x => x.generation === standingsGen)
    || { generation: standingsGen, title: '', updated: 0, hasImage: false };

  if (isAdmin()) wrap.appendChild(buildStandingsAdmin(entry));

  if (entry.hasImage) {
    const title = entry.title || ('Tabela – ' + standingsGen);
    const card = h('div', 'st-card');
    card.appendChild(h('h3', null, title));
    const meta = 'Generacija ' + standingsGen + (entry.updated ? ' · ažurirano ' + formatStamp(entry.updated) : '');
    card.appendChild(h('div', 'st-meta', meta));
    const img = document.createElement('img');
    img.className = 'st-img';
    img.alt = title;
    img.loading = 'lazy';
    img.src = API_BASE + '/standings/image?generation=' + encodeURIComponent(standingsGen) + '&v=' + (entry.updated || 0);
    img.addEventListener('click', () => openLightbox([{ src: img.src, caption: title }], 0));
    card.appendChild(img);
    wrap.appendChild(card);
  } else {
    wrap.appendChild(h('div', 'md-note', 'Tabela za ovu generaciju još nije objavljena.'));
  }

  if (isAdmin()) wrap.appendChild(buildGoalsAdmin(entry));
  const goalsCard = buildGoalsCard(entry);
  if (goalsCard) wrap.appendChild(goalsCard);
  root.appendChild(wrap);
}

function buildStandingsAdmin(entry) {
  const gen = standingsGen;
  const box = h('div', 'gallery-admin-panel st-admin');
  box.appendChild(h('h2', null, 'Objavi tabelu – ' + gen));
  const form = h('form', 'gallery-form');

  const title = document.createElement('input');
  title.type = 'text';
  title.maxLength = 120;
  title.placeholder = 'Naslov, npr. Tabela nakon 10. kola';
  title.value = entry.title || '';
  form.appendChild(title);

  const file = document.createElement('input');
  file.type = 'file';
  file.accept = 'image/*';
  form.appendChild(file);

  form.appendChild(h('div', 'gallery-hint', entry.hasImage
    ? 'Odaberite novu sliku da zamijenite trenutnu, ili samo promijenite naslov.'
    : 'Odaberite sliku tabele za ovu generaciju.'));

  const status = h('div', 'muted');
  form.appendChild(status);

  const btns = h('div', 'st-btns');
  const save = h('button', 'btn', 'Sačuvaj');
  save.type = 'submit';
  btns.appendChild(save);
  if (entry.hasImage) {
    const del = h('button', 'btn secondary', 'Obriši tabelu');
    del.type = 'button';
    del.addEventListener('click', async () => {
      if (!confirm('Obrisati tabelu za generaciju ' + gen + '?')) return;
      try {
        await withLoader(() => fetchJson(API_BASE + '/standings?generation=' + encodeURIComponent(gen), { method: 'DELETE' }));
        await renderStandings();
      } catch (err) {
        status.textContent = err.message || 'Brisanje nije uspjelo.';
      }
    });
    btns.appendChild(del);
  }
  form.appendChild(btns);

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = file.files[0];
    if (!f && !entry.hasImage) { status.textContent = 'Odaberite sliku tabele.'; return; }
    save.disabled = true;
    status.textContent = '';
    try {
      const payload = { generation: gen, title: title.value.trim() };
      if (f) payload.image = await fileToResizedDataUrl(f, 1800, 'image/jpeg', 0.85);
      await withLoader(() => fetchJson(API_BASE + '/standings', { method: 'POST', body: JSON.stringify(payload) }), 'Spremam tabelu...');
      await renderStandings();
    } catch (err) {
      status.textContent = err.message || 'Spremanje nije uspjelo.';
      save.disabled = false;
    }
  });

  box.appendChild(form);
  return box;
}

// Golovi generacije: admin upisuje ukupno zabijene i primljene golove; sajt računa udio svakog igrača.
// Golovi igrača se uzimaju iz strijelaca utakmica te generacije (prijateljske se ne računaju, kao i na stranici Igrači).
function computeGenerationShares(gen) {
  const stats = computePlayerStats((standingsMatches || []).filter(m => m.generation === gen));
  const byKey = new Map(stats.map(p => [p.key, p]));
  const rows = [];
  // igrači kojima je u profilu upisana ova generacija (i oni bez golova)
  Object.keys(standingsMeta || {}).forEach(key => {
    const info = standingsMeta[key] || {};
    if (Array.isArray(info.generations) && info.generations.includes(gen)) {
      const st = byKey.get(key);
      rows.push({ key, name: (st && st.name) || info.name || key, goals: st ? st.goals : 0 });
      byKey.delete(key);
    }
  });
  // igrači koji su zabili u utakmicama ove generacije, a nemaju je u profilu
  byKey.forEach(st => { if (st.goals > 0) rows.push({ key: st.key, name: st.name, goals: st.goals }); });
  rows.sort((a, b) => b.goals - a.goals || a.name.localeCompare(b.name, 'bs'));
  return rows;
}

function formatPercent(n) {
  return (Math.round(n * 10) / 10).toFixed(1).replace('.', ',') + '%';
}

function buildGoalsCard(entry) {
  const hasFor = entry.goalsFor != null;
  const hasAgainst = entry.goalsAgainst != null;
  if (!hasFor && !hasAgainst) return null;

  const card = h('div', 'st-card st-goals');
  card.appendChild(h('h3', null, 'Golovi – ' + (STANDINGS_LABELS[standingsGen] || standingsGen)));

  const totals = h('div', 'st-goal-totals');
  const box = (label, value) => {
    const b = h('div', 'st-goal-box');
    b.appendChild(h('div', 'st-goal-num', value == null ? '–' : String(value)));
    b.appendChild(h('div', 'st-goal-label', label));
    return b;
  };
  totals.appendChild(box('Zabijeno', entry.goalsFor));
  totals.appendChild(box('Primljeno', entry.goalsAgainst));
  if (hasFor && hasAgainst) {
    const diff = entry.goalsFor - entry.goalsAgainst;
    totals.appendChild(box('Razlika', (diff > 0 ? '+' : '') + diff));
  }
  card.appendChild(totals);

  if (!hasFor) return card;
  const total = entry.goalsFor;
  const rows = computeGenerationShares(standingsGen);
  if (!rows.length) {
    card.appendChild(h('div', 'st-meta', 'Još nema igrača za ovu generaciju.'));
    return card;
  }

  card.appendChild(h('h4', 'st-sub', 'Udio igrača u zabijenim golovima'));
  const list = h('div', 'st-share-list');
  rows.forEach(r => {
    const pct = total > 0 ? (r.goals / total) * 100 : 0;
    const row = h('div', 'st-share-row');
    const top = h('div', 'st-share-top');
    top.appendChild(h('span', 'st-share-name', r.name));
    top.appendChild(h('span', 'st-share-val', r.goals + (total > 0 ? ' · ' + formatPercent(pct) : '')));
    row.appendChild(top);
    const bar = h('div', 'st-share-bar');
    const fill = h('div', 'st-share-fill');
    fill.style.width = Math.min(100, pct) + '%';
    bar.appendChild(fill);
    row.appendChild(bar);
    list.appendChild(row);
  });
  card.appendChild(list);

  const sum = rows.reduce((n, r) => n + r.goals, 0);
  if (total > 0 && sum !== total) {
    const note = sum < total
      ? `Upisano igračima: ${sum} od ${total} golova (${total - sum} nije dodijeljeno igraču).`
      : `Upisano igračima: ${sum}, a ukupno zabijenih je ${total}. Provjerite unos.`;
    card.appendChild(h('div', 'st-meta st-share-note', note));
  }
  return card;
}

function buildGoalsAdmin(entry) {
  const gen = standingsGen;
  const box = h('div', 'gallery-admin-panel st-admin');
  box.appendChild(h('h2', null, 'Golovi generacije – ' + gen));
  const form = h('form', 'gallery-form');

  const mk = (label, value) => {
    const wrap = h('label', 'st-goal-input');
    wrap.appendChild(h('span', null, label));
    const input = document.createElement('input');
    input.type = 'number';
    input.min = '0';
    input.max = '9999';
    input.inputMode = 'numeric';
    input.value = value == null ? '' : String(value);
    wrap.appendChild(input);
    form.appendChild(wrap);
    return input;
  };
  const forInput = mk('Zabijeno golova', entry.goalsFor);
  const againstInput = mk('Primljeno golova', entry.goalsAgainst);

  form.appendChild(h('div', 'gallery-hint', 'Procenat igrača se računa iz golova upisanih kod strijelaca utakmica ove generacije, u odnosu na ukupno zabijene golove.'));
  const status = h('div', 'muted');
  form.appendChild(status);
  const save = h('button', 'btn', 'Sačuvaj golove');
  save.type = 'submit';
  form.appendChild(save);

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const num = (el) => el.value.trim() === '' ? null : Math.max(0, parseInt(el.value, 10) || 0);
    save.disabled = true;
    status.textContent = '';
    try {
      await withLoader(() => fetchJson(API_BASE + '/standings/goals', {
        method: 'POST',
        body: JSON.stringify({ generation: gen, goalsFor: num(forInput), goalsAgainst: num(againstInput) })
      }), 'Spremam golove...');
      await renderStandings();
    } catch (err) {
      status.textContent = err.message || 'Spremanje nije uspjelo.';
      save.disabled = false;
    }
  });

  box.appendChild(form);
  return box;
}

// ---------------------------------------------------------------------------
// Obavijesti
// ---------------------------------------------------------------------------
// Upozorenje na početnoj (Obavijesti) ako obavijesti nisu dozvoljene / uključene na ovom uređaju
function updateNotifWarning() {
  const box = $('notifWarning');
  if (!box) return;
  const allowed = ('Notification' in window) && Notification.permission === 'granted';
  box.hidden = allowed;
  if (!allowed) return;
  // dozvola je data, ali je uređaj možda isključen preko "Isključi notifikacije"
  window.OneSignalDeferred = window.OneSignalDeferred || [];
  window.OneSignalDeferred.push(async function (OneSignal) {
    try {
      for (let i = 0; i < 20 && !window.ONESIGNAL_INIT_DONE; i++) await new Promise(r => setTimeout(r, 250));
      if (OneSignal.User.PushSubscription.optedIn === false) box.hidden = false;
    } catch (e) { /* ignore */ }
  });
}

async function renderHome() {
  const box = $('homeLatest');
  if (!box) return;
  try {
    const items = await fetchJson(API_BASE + '/announcements');
    if (!Array.isArray(items) || !items.length) { box.hidden = true; return; }
    const item = items[0];
    const authorName = (!item.author || String(item.author).trim().toLowerCase() === 'admin') ? 'Trener' : item.author;
    $('homeLatestMeta').textContent = `${authorName} · ${formatRelativeTime(item.ts)}`;
    $('homeLatestText').textContent = [item.title, item.content].filter(Boolean).join('\n');
    box.hidden = false;
  } catch (e) {
    box.hidden = true;
  }
}

function initHome() {
  document.querySelectorAll('.home-tile').forEach(btn => {
    btn.addEventListener('click', () => showView(btn.dataset.go));
  });
  if ($('homeLatest')) $('homeLatest').addEventListener('click', () => showView('announcements'));
}

async function renderAnnouncements() {
  const list = $('announcements');
  if (!list) return;
  updateNotifWarning();
  try {
    const items = await withLoader(() => fetchJson(API_BASE + '/announcements'));
    list.innerHTML = '';
    if (!Array.isArray(items) || !items.length) {
      list.appendChild(h('li', 'chat-empty', 'Trenutno nema novih obavijesti.'));
      return;
    }
    items.forEach(item => {
      const li = h('li', 'announcement');
      const authorName = (!item.author || String(item.author).trim().toLowerCase() === 'admin') ? 'Trener' : item.author;
      li.appendChild(h('div', 'meta', `${authorName} · ${formatRelativeTime(item.ts)}`));
      const body = h('div', '', [item.title, item.content].filter(Boolean).join('\n'));
      body.style.whiteSpace = 'pre-wrap';
      body.style.overflowWrap = 'anywhere';
      li.appendChild(body);

      if (isAdmin()) {
        const del = h('button', 'btn secondary small', 'Obriši');
        del.type = 'button';
        del.style.marginTop = '10px';
        del.addEventListener('click', async () => {
          if (!confirm('Obrisati ovu obavijest?')) return;
          try {
            await fetchJson(API_BASE + '/announcements/' + encodeURIComponent(item.id), { method: 'DELETE' });
            renderAnnouncements();
          } catch (err) {
            alert('Brisanje nije uspjelo: ' + err.message);
          }
        });
        li.appendChild(del);
      }
      list.appendChild(li);
    });
  } catch (err) {
    list.innerHTML = '';
    list.appendChild(h('li', 'chat-empty', 'Nije moguće učitati obavijesti. ' + err.message));
  }
}

// ---------------------------------------------------------------------------
// Povećanje slika (lightbox): zumiranje, pomjeranje, listanje
// ---------------------------------------------------------------------------
const lb = {
  root: null, stage: null, img: null, caption: null, counter: null, zoomLabel: null,
  prev: null, next: null,
  items: [], index: 0, scale: 1, x: 0, y: 0,
  pointers: new Map(), pinchDist: 0, moved: false, swipeStart: null, lastTap: 0
};

function lbClamp() {
  const W = lb.stage.clientWidth;
  const H = lb.stage.clientHeight;
  const maxX = Math.max(0, (lb.img.clientWidth * lb.scale - W) / 2);
  const maxY = Math.max(0, (lb.img.clientHeight * lb.scale - H) / 2);
  lb.x = Math.min(maxX, Math.max(-maxX, lb.x));
  lb.y = Math.min(maxY, Math.max(-maxY, lb.y));
}

function lbApply() {
  lbClamp();
  lb.img.style.transform = `translate(${lb.x}px, ${lb.y}px) scale(${lb.scale})`;
  lb.zoomLabel.textContent = Math.round(lb.scale * 100) + '%';
  lb.root.classList.toggle('zoomed', lb.scale > 1.01);
}

function lbZoomAt(cx, cy, newScale) {
  const rect = lb.stage.getBoundingClientRect();
  const target = Math.min(6, Math.max(1, newScale));
  const px = (cx - rect.left - rect.width / 2 - lb.x) / lb.scale;
  const py = (cy - rect.top - rect.height / 2 - lb.y) / lb.scale;
  lb.x = cx - rect.left - rect.width / 2 - px * target;
  lb.y = cy - rect.top - rect.height / 2 - py * target;
  lb.scale = target;
  if (target === 1) { lb.x = 0; lb.y = 0; }
  lbApply();
}

function lbZoomCenter(factor) {
  const rect = lb.stage.getBoundingClientRect();
  lbZoomAt(rect.left + rect.width / 2, rect.top + rect.height / 2, lb.scale * factor);
}

function lbShow(index) {
  const n = lb.items.length;
  if (!n) return;
  lb.index = (index + n) % n;
  const item = lb.items[lb.index];
  lb.scale = 1;
  lb.x = 0;
  lb.y = 0;
  lb.img.style.transform = '';
  lb.img.src = item.src;
  lb.caption.textContent = item.caption || '';
  lb.caption.style.display = item.caption ? '' : 'none';
  lb.counter.textContent = n > 1 ? `${lb.index + 1} / ${n}` : '';
  lb.prev.style.display = lb.next.style.display = n > 1 ? '' : 'none';
  lbApply();
  if (n > 1) {
    [lb.index + 1, lb.index - 1].forEach(i => { new Image().src = lb.items[(i + n) % n].src; });
  }
}

function closeLightbox() {
  if (!lb.root || lb.root.hidden) return;
  lb.root.hidden = true;
  document.body.classList.remove('lb-open');
  lb.img.removeAttribute('src');
}

function ensureLightbox() {
  if (lb.root) return;
  const mk = (cls, text, label) => {
    const b = h('button', cls, text);
    b.type = 'button';
    b.setAttribute('aria-label', label);
    return b;
  };

  const root = h('div', 'lightbox');
  root.hidden = true;
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'true');

  const stage = h('div', 'lb-stage');
  const img = document.createElement('img');
  img.className = 'lb-img';
  img.alt = '';
  img.draggable = false;
  stage.appendChild(img);

  const closeBtn = mk('lb-btn lb-close', '×', 'Zatvori');
  const prev = mk('lb-btn lb-nav lb-prev', '‹', 'Prethodna slika');
  const next = mk('lb-btn lb-nav lb-next', '›', 'Sljedeća slika');
  const counter = h('div', 'lb-counter');
  const caption = h('div', 'lb-caption');
  const zoomBar = h('div', 'lb-zoom');
  const zoomOut = mk('lb-btn', '−', 'Smanji');
  const zoomLabel = mk('lb-btn lb-zoom-label', '100%', 'Vrati na 100%');
  const zoomIn = mk('lb-btn', '+', 'Povećaj');
  zoomBar.append(zoomOut, zoomLabel, zoomIn);

  root.append(stage, closeBtn, prev, next, counter, caption, zoomBar);
  document.body.appendChild(root);
  Object.assign(lb, { root, stage, img, caption, counter, zoomLabel, prev, next });

  closeBtn.addEventListener('click', closeLightbox);
  prev.addEventListener('click', () => lbShow(lb.index - 1));
  next.addEventListener('click', () => lbShow(lb.index + 1));
  zoomIn.addEventListener('click', () => lbZoomCenter(1.4));
  zoomOut.addEventListener('click', () => lbZoomCenter(1 / 1.4));
  zoomLabel.addEventListener('click', () => { lb.scale = 1; lb.x = 0; lb.y = 0; lbApply(); });

  stage.addEventListener('wheel', (e) => {
    e.preventDefault();
    lbZoomAt(e.clientX, e.clientY, lb.scale * (e.deltaY < 0 ? 1.2 : 1 / 1.2));
  }, { passive: false });

  const pointerDistance = () => {
    const [a, b] = [...lb.pointers.values()];
    return Math.hypot(a.x - b.x, a.y - b.y);
  };

  stage.addEventListener('pointerdown', (e) => {
    stage.setPointerCapture(e.pointerId);
    lb.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    lb.moved = false;
    if (lb.pointers.size === 2) lb.pinchDist = pointerDistance();
    lb.swipeStart = lb.pointers.size === 1 ? { x: e.clientX, y: e.clientY } : null;
  });

  stage.addEventListener('pointermove', (e) => {
    const p = lb.pointers.get(e.pointerId);
    if (!p) return;
    const dx = e.clientX - p.x;
    const dy = e.clientY - p.y;
    p.x = e.clientX;
    p.y = e.clientY;

    if (lb.pointers.size === 2) {
      const [a, b] = [...lb.pointers.values()];
      const d = pointerDistance();
      if (lb.pinchDist) lbZoomAt((a.x + b.x) / 2, (a.y + b.y) / 2, lb.scale * d / lb.pinchDist);
      lb.pinchDist = d;
      lb.moved = true;
      return;
    }
    if (lb.swipeStart && Math.hypot(e.clientX - lb.swipeStart.x, e.clientY - lb.swipeStart.y) > 8) lb.moved = true;
    if (lb.scale > 1.01) {
      lb.x += dx;
      lb.y += dy;
      lbApply();
    }
  });

  const pointerEnd = (e) => {
    const start = lb.swipeStart;
    lb.pointers.delete(e.pointerId);
    lb.pinchDist = 0;
    if (!start || lb.pointers.size > 0) { lb.swipeStart = null; return; }
    lb.swipeStart = null;
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;

    if (lb.scale <= 1.01 && Math.abs(dx) > 60 && Math.abs(dy) < 60) {
      lbShow(lb.index + (dx < 0 ? 1 : -1));
      return;
    }
    if (lb.moved) return;

    // dodir / klik
    const overImage = document.elementFromPoint(e.clientX, e.clientY) === lb.img;
    if (!overImage && lb.scale <= 1.01) { closeLightbox(); return; }
    const now = Date.now();
    if (now - lb.lastTap < 300) {
      lbZoomAt(e.clientX, e.clientY, lb.scale > 1.01 ? 1 : 2.5);
      lb.lastTap = 0;
    } else {
      lb.lastTap = now;
    }
  };
  stage.addEventListener('pointerup', pointerEnd);
  stage.addEventListener('pointercancel', (e) => { lb.pointers.delete(e.pointerId); lb.pinchDist = 0; lb.swipeStart = null; });

  document.addEventListener('keydown', (e) => {
    if (lb.root.hidden) return;
    if (e.key === 'Escape') closeLightbox();
    else if (e.key === 'ArrowRight') lbShow(lb.index + 1);
    else if (e.key === 'ArrowLeft') lbShow(lb.index - 1);
    else if (e.key === '+' || e.key === '=') lbZoomCenter(1.4);
    else if (e.key === '-') lbZoomCenter(1 / 1.4);
    else if (e.key === '0') { lb.scale = 1; lb.x = 0; lb.y = 0; lbApply(); }
  });
  window.addEventListener('resize', () => { if (!lb.root.hidden) lbApply(); });
}

// items: [{ src, caption }]
function openLightbox(items, index = 0) {
  if (!items || !items.length) return;
  ensureLightbox();
  lb.items = items;
  lb.root.hidden = false;
  document.body.classList.add('lb-open');
  lbShow(index);
}

// ---------------------------------------------------------------------------
// Galerija
// ---------------------------------------------------------------------------
let galleryItems = [];

// "Prije 5 min" za novo, a za starije 18/10/2026 10:30
function formatStamp(ts) {
  if (Date.now() - Number(ts) < 24 * 3600 * 1000) return formatRelativeTime(ts);
  return `${formatDate(ts)} ${formatTime(ts)}`;
}

function galleryImageUrl(id) {
  return API_BASE + '/gallery/' + encodeURIComponent(id) + '/image';
}

function buildGalleryCard(item, index) {
  const card = h('article', 'gallery-card');

  const img = document.createElement('img');
  img.className = 'gallery-image';
  img.loading = 'lazy';
  img.alt = item.description || 'Galerija slika';
  img.src = galleryImageUrl(item.id);
  img.title = 'Kliknite za povećanje';
  img.addEventListener('click', () => openLightbox(galleryItems, index));

  const body = h('div', 'gallery-body');
  body.appendChild(h('div', 'gallery-meta', `${item.author || 'Admin'} · ${formatStamp(item.ts)}`));
  if (item.description) body.appendChild(h('p', 'gallery-description', item.description));

  // --- reakcije: jedna po korisniku ---
  const actions = h('div', 'gallery-actions');
  const likeBtn = h('button', 'gallery-action');
  const dislikeBtn = h('button', 'gallery-action');
  likeBtn.type = dislikeBtn.type = 'button';
  const paint = () => {
    likeBtn.textContent = `👍 ${item.likes}`;
    dislikeBtn.textContent = `👎 ${item.dislikes}`;
    likeBtn.classList.toggle('active', item.myReaction === 'like');
    dislikeBtn.classList.toggle('active', item.myReaction === 'dislike');
  };
  let busy = false;
  const react = async (value) => {
    if (busy) return;
    busy = true;
    const before = { likes: item.likes, dislikes: item.dislikes, my: item.myReaction };
    const next = item.myReaction === value ? '' : value;
    if (item.myReaction === 'like') item.likes--;
    if (item.myReaction === 'dislike') item.dislikes--;
    if (next === 'like') item.likes++;
    if (next === 'dislike') item.dislikes++;
    item.myReaction = next;
    paint();
    try {
      const res = await fetchJson(API_BASE + '/gallery/' + encodeURIComponent(item.id) + '/react', {
        method: 'POST',
        body: JSON.stringify({ value: next })
      });
      item.likes = res.likes;
      item.dislikes = res.dislikes;
      item.myReaction = res.myReaction || '';
    } catch (err) {
      item.likes = before.likes;
      item.dislikes = before.dislikes;
      item.myReaction = before.my;
      alert('Reakcija nije spremljena: ' + err.message);
    } finally {
      busy = false;
      paint();
    }
  };
  likeBtn.addEventListener('click', () => react('like'));
  dislikeBtn.addEventListener('click', () => react('dislike'));
  paint();
  actions.append(likeBtn, dislikeBtn);

  if (isAdmin()) {
    const del = h('button', 'gallery-action danger', 'Obriši sliku');
    del.type = 'button';
    del.addEventListener('click', async () => {
      if (!confirm('Obrisati ovu sliku (i sve komentare)?')) return;
      try {
        await fetchJson(API_BASE + '/gallery/' + encodeURIComponent(item.id), { method: 'DELETE' });
        renderGallery();
      } catch (err) {
        alert('Brisanje nije uspjelo: ' + err.message);
      }
    });
    actions.appendChild(del);
  }

  // --- komentari ---
  const commentsList = h('div', 'gallery-comments');
  const addCommentRow = (comment) => {
    const row = h('div', 'gallery-comment');
    const avatar = h('div', 'gal-avatar');
    fillAvatar(avatar, comment.user || '?');

    const content = h('div', 'gal-comment-body');
    const head = h('div', 'gal-comment-head');
    head.appendChild(h('strong', '', comment.user || 'Korisnik'));
    const when = h('span', 'gal-comment-time', formatStamp(comment.ts));
    when.title = `${formatDate(comment.ts)} ${formatTime(comment.ts)}`;
    head.appendChild(when);
    content.append(head, h('div', 'gal-comment-text', comment.text));
    row.append(avatar, content);

    const own = String(comment.user || '').toLowerCase() === currentUser().toLowerCase();
    if (isAdmin() || own) {
      const remove = h('button', 'gal-comment-del', '×');
      remove.type = 'button';
      remove.title = 'Obriši komentar';
      remove.addEventListener('click', async () => {
        if (!confirm('Obrisati komentar?')) return;
        try {
          await fetchJson(API_BASE + '/gallery/' + encodeURIComponent(item.id) + '/comments/' + encodeURIComponent(comment.id), { method: 'DELETE' });
          row.remove();
        } catch (err) {
          alert('Komentar nije obrisan: ' + err.message);
        }
      });
      row.appendChild(remove);
    }
    commentsList.appendChild(row);
  };
  (Array.isArray(item.comments) ? item.comments : []).forEach(addCommentRow);

  const commentWrap = h('div', 'gallery-comment-wrap');
  const commentInput = document.createElement('input');
  commentInput.type = 'text';
  commentInput.placeholder = 'Dodaj komentar...';
  commentInput.maxLength = 300;
  commentInput.className = 'gallery-comment-input';
  const commentBtn = h('button', 'btn secondary small', 'Komentiraj');
  commentBtn.type = 'button';
  const sendComment = async () => {
    const text = commentInput.value.trim();
    if (!text) return;
    commentBtn.disabled = true;
    try {
      const res = await fetchJson(API_BASE + '/gallery/' + encodeURIComponent(item.id) + '/comments', {
        method: 'POST',
        body: JSON.stringify({ text })
      });
      addCommentRow(res.comment);
      commentInput.value = '';
    } catch (err) {
      alert('Komentar nije objavljen: ' + err.message);
    } finally {
      commentBtn.disabled = false;
    }
  };
  commentBtn.addEventListener('click', sendComment);
  commentInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); sendComment(); }
  });
  commentWrap.append(commentInput, commentBtn);

  body.append(actions, commentWrap, commentsList);
  card.append(img, body);
  return card;
}

async function renderGallery() {
  const feed = $('galleryFeed');
  if (!feed) return;
  try {
    const items = await withLoader(() => fetchJson(API_BASE + '/gallery'));
    feed.innerHTML = '';
    const visible = (Array.isArray(items) ? items : []).filter(item => item.hasImage);
    if (!visible.length) {
      feed.appendChild(h('div', 'gallery-empty', 'Još nema slika u galeriji.'));
      galleryItems = [];
      return;
    }
    galleryItems = visible.map(item => ({ src: galleryImageUrl(item.id), caption: item.description || '' }));
    visible.forEach((item, index) => feed.appendChild(buildGalleryCard(item, index)));
  } catch (err) {
    feed.innerHTML = '';
    feed.appendChild(h('div', 'gallery-empty', 'Nije moguće učitati galeriju. ' + err.message));
  }
}

// ---------------------------------------------------------------------------
// Chat (kao na Instagramu: novo se vidi odmah, lista uvijek ide na kraj)
// ---------------------------------------------------------------------------
const chatState = { ids: new Set(), lastTs: 0, lastMsgTs: 0, lastSender: '', lastDay: '', loaded: false, loading: false, polling: false, stick: true, reply: null };

function dayKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function dayLabel(ts) {
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  if (dayKey(ts) === dayKey(Date.now())) return 'Danas';
  if (dayKey(ts) === dayKey(yesterday.getTime())) return 'Jučer';
  return formatDate(ts);
}

function chatNearBottom() {
  const list = $('chatMessages');
  return !list || list.scrollHeight - list.scrollTop - list.clientHeight < 120;
}

function chatScrollToBottom() {
  const list = $('chatMessages');
  if (!list) return;
  list.scrollTop = list.scrollHeight;
  chatState.stick = true;
  if ($('chatJump')) $('chatJump').hidden = true;
}

function resetChatState() {
  chatState.ids.clear();
  Object.assign(chatState, { lastTs: 0, lastMsgTs: 0, lastSender: '', lastDay: '', loaded: false, loading: false, polling: false, stick: true, reply: null });
  renderReplyBar();
  if ($('chatMessages')) $('chatMessages').innerHTML = '';
  if ($('chatJump')) $('chatJump').hidden = true;
  if ($('chatTyping')) $('chatTyping').textContent = '';
}

let currentVoice = null;

function formatDuration(ms) {
  const total = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  return `${Math.floor(total / 60)}:${pad2(total % 60)}`;
}

// Kratak opis poruke za citat / traku "Odgovor za ..."
function chatMessageLabel(msg) {
  if (msg.hasAudio) return '🎤 Glasovna poruka';
  if (msg.text) return msg.text.length > 80 ? msg.text.slice(0, 80) + '…' : msg.text;
  if (msg.hasImage) return '📷 Slika';
  return '';
}

function chatReplyLabel(reply) {
  if (reply.kind === 'voice') return '🎤 Glasovna poruka';
  if (reply.kind === 'image') return '📷 Slika';
  const text = String(reply.text || '');
  return text.length > 80 ? text.slice(0, 80) + '…' : text;
}

function scrollToChatMessage(id) {
  const list = $('chatMessages');
  const li = list && [...list.children].find(node => node.dataset && node.dataset.id === id);
  if (!li) return;
  li.scrollIntoView({ block: 'center', behavior: 'smooth' });
  li.classList.add('flash');
  setTimeout(() => li.classList.remove('flash'), 1600);
}

function renderReplyBar() {
  const bar = $('chatReplyBar');
  if (!bar) return;
  const reply = chatState.reply;
  bar.innerHTML = '';
  bar.hidden = !reply;
  if (!reply) return;
  const text = h('div', 'chat-reply-text');
  text.append(h('strong', '', 'Odgovor za ' + reply.sender), h('span', '', reply.preview));
  const close = h('button', 'chat-hint-remove', '×');
  close.type = 'button';
  close.title = 'Odustani od odgovora';
  close.addEventListener('click', clearChatReply);
  bar.append(text, close);
}

function setChatReply(info) {
  chatState.reply = info;
  renderReplyBar();
  if ($('chatMessage')) $('chatMessage').focus();
}

function clearChatReply() {
  chatState.reply = null;
  renderReplyBar();
}

// Glasovna poruka: ▶ / ⏸, traka napretka (može se kliknuti za premotavanje) i trajanje
function buildVoicePlayer(src, durationMs) {
  const wrap = h('div', 'voice-player');
  const btn = h('button', 'voice-btn', '▶');
  btn.type = 'button';
  btn.setAttribute('aria-label', 'Pusti glasovnu poruku');
  const track = h('div', 'voice-track');
  const fill = h('div', 'voice-fill');
  track.appendChild(fill);
  const time = h('span', 'voice-time', formatDuration(durationMs));
  wrap.append(btn, track, time);

  const audio = new Audio();
  audio.preload = 'none';
  audio.src = src;
  const total = () => (isFinite(audio.duration) && audio.duration > 0 ? audio.duration : (durationMs || 0) / 1000);

  audio.addEventListener('play', () => { btn.textContent = '⏸'; });
  audio.addEventListener('pause', () => { btn.textContent = '▶'; });
  audio.addEventListener('ended', () => {
    btn.textContent = '▶';
    fill.style.width = '0%';
    time.textContent = formatDuration(durationMs);
  });
  audio.addEventListener('timeupdate', () => {
    const t = total();
    if (t > 0) fill.style.width = Math.min(100, (audio.currentTime / t) * 100) + '%';
    time.textContent = formatDuration(audio.currentTime * 1000);
  });
  audio.addEventListener('error', () => { time.textContent = '⚠'; });

  btn.addEventListener('click', () => {
    if (!audio.paused) { audio.pause(); return; }
    if (currentVoice && currentVoice !== audio) currentVoice.pause();
    currentVoice = audio;
    audio.play().catch(() => alert('Ova glasovna poruka se ne može reproducirati na ovom uređaju.'));
  });
  track.addEventListener('click', (e) => {
    const rect = track.getBoundingClientRect();
    const t = total();
    if (rect.width && t) audio.currentTime = ((e.clientX - rect.left) / rect.width) * t;
  });
  return wrap;
}

function appendChatMessage(msg, opts = {}) {
  const list = $('chatMessages');
  if (!list) return null;
  const empty = list.querySelector('.chat-empty');
  if (empty) empty.remove();

  const mine = String(msg.sender || '').toLowerCase() === currentUser().toLowerCase();

  const day = dayKey(msg.ts);
  if (day !== chatState.lastDay) {
    list.appendChild(h('li', 'chat-day', dayLabel(msg.ts)));
    chatState.lastDay = day;
    chatState.lastSender = '';
  }
  const grouped = chatState.lastSender === msg.sender && (msg.ts - chatState.lastMsgTs) < 5 * 60 * 1000;
  chatState.lastSender = msg.sender;
  chatState.lastMsgTs = msg.ts;

  const li = h('li', 'chat-message' + (mine ? ' own-message' : '') + (grouped ? ' grouped' : '') + (opts.pending ? ' pending' : ''));
  li.dataset.id = msg.id;

  if (!mine) {
    const identity = h('div', 'chat-identity');
    const avatar = h('div', 'chat-avatar' + (grouped ? ' ghost' : ''));
    if (!grouped) fillAvatar(avatar, msg.sender || '?');
    identity.appendChild(avatar);
    li.appendChild(identity);
  }

  const body = h('div', 'chat-body');
  if (!mine && !grouped) body.appendChild(h('div', 'meta', msg.sender));

  if (msg.reply) {
    const quote = h('div', 'chat-quote');
    quote.append(h('strong', '', msg.reply.sender), h('span', '', chatReplyLabel(msg.reply)));
    quote.title = 'Idi na poruku';
    quote.addEventListener('click', () => scrollToChatMessage(msg.reply.id));
    body.appendChild(quote);
  }

  if (msg.text) body.appendChild(h('div', 'msg', msg.text));

  const audioSrc = opts.localAudio || (msg.hasAudio ? API_BASE + '/chat/' + encodeURIComponent(msg.id) + '/audio?k=' + msg.k : '');
  if (audioSrc) {
    const bubble = h('div', 'msg voice-msg');
    bubble.appendChild(buildVoicePlayer(audioSrc, msg.audioMs));
    body.appendChild(bubble);
  }

  const src = opts.localImage || (msg.hasImage ? API_BASE + '/chat/' + encodeURIComponent(msg.id) + '/image?k=' + msg.k : '');
  if (src) {
    const img = document.createElement('img');
    img.className = 'chat-message-image';
    img.alt = 'Slika u poruci';
    img.src = src;
    img.addEventListener('load', () => { if (chatState.stick) chatScrollToBottom(); });
    img.addEventListener('click', () => openLightbox([{ src, caption: msg.text || '' }], 0));
    body.appendChild(img);
  }
  body.appendChild(h('div', 'chat-time', formatTime(msg.ts)));
  li.appendChild(body);

  const replyBtn = h('button', 'chat-reply-btn', '↩');
  replyBtn.type = 'button';
  replyBtn.title = 'Odgovori';
  replyBtn.setAttribute('aria-label', 'Odgovori na poruku');
  replyBtn.addEventListener('click', () => setChatReply({ id: msg.id, sender: msg.sender, preview: chatMessageLabel(msg) }));
  li.appendChild(replyBtn);

  list.appendChild(li);
  return li;
}

function ingestChat(messages, forceScroll) {
  const wasNear = chatNearBottom();
  let added = 0;
  let addedMine = false;
  const me = currentUser().toLowerCase();
  const list = $('chatMessages');

  messages.forEach(msg => {
    chatState.lastTs = Math.max(chatState.lastTs, Number(msg.ts) || 0);
    if (chatState.ids.has(msg.id)) {
      // poruka koju smo mi poslali: potvrdi je (sklanja "šalje se")
      const li = [...list.children].find(node => node.dataset && node.dataset.id === msg.id);
      if (li && li.classList.contains('pending')) {
        li.classList.remove('pending');
        const foot = li.querySelector('.chat-time');
        if (foot) foot.textContent = formatTime(msg.ts);
      }
      return;
    }
    chatState.ids.add(msg.id);
    appendChatMessage(msg);
    added++;
    if (String(msg.sender || '').toLowerCase() === me) addedMine = true;
  });

  if (!added) return;
  if (forceScroll || wasNear || addedMine) {
    chatScrollToBottom();
  } else if ($('chatJump')) {
    $('chatJump').hidden = false;
  }
}

// "... is typing" indikator
const TYPING_TEXT = { one: 'piše', many: 'pišu', and: 'i', several: 'Nekoliko osoba piše' };
const typingState = { polling: false, lastPing: 0, sentTyping: false };

function renderTyping(names) {
  const box = $('chatTyping');
  if (!box) return;
  box.textContent = '';
  if (!names || !names.length) return;
  let label;
  if (names.length === 1) label = names[0] + ' ' + TYPING_TEXT.one;
  else if (names.length === 2) label = names[0] + ' ' + TYPING_TEXT.and + ' ' + names[1] + ' ' + TYPING_TEXT.many;
  else label = TYPING_TEXT.several;
  box.append(document.createTextNode(label));
  const dots = h('span', 'typing-dots');
  dots.append(h('i'), h('i'), h('i'));
  box.appendChild(dots);
}

async function pollTyping() {
  if (typingState.polling || !chatState.loaded || currentView !== 'chat' || document.hidden || !currentUser()) return;
  typingState.polling = true;
  try {
    const data = await fetchJson(API_BASE + '/chat/typing');
    renderTyping(Array.isArray(data.typing) ? data.typing : []);
  } catch (err) {
    console.warn('Typing (čitanje) nije uspjelo:', err && err.message ? err.message : err);
  } finally {
    typingState.polling = false;
  }
}

function pingTyping(isTyping) {
  if (!currentUser()) return;
  const now = Date.now();
  if (isTyping) {
    if (now - typingState.lastPing < 2500) return;
    typingState.lastPing = now;
    typingState.sentTyping = true;
  } else {
    if (!typingState.sentTyping) return;
    typingState.sentTyping = false;
    typingState.lastPing = 0;
  }
  fetchJson(API_BASE + '/chat/typing', { method: 'POST', body: JSON.stringify({ typing: isTyping }) })
    .catch((err) => console.warn('Typing (slanje) nije uspjelo:', err && err.message ? err.message : err));
}

async function pollChat() {
  if (chatState.polling || !chatState.loaded || currentView !== 'chat' || document.hidden) return;
  chatState.polling = true;
  try {
    const messages = await fetchJson(API_BASE + '/chat?since=' + chatState.lastTs);
    if (Array.isArray(messages)) ingestChat(messages, false);
  } catch (err) {
    console.error('Osvježavanje chata nije uspjelo:', err);
  } finally {
    chatState.polling = false;
  }
}

function stopChatRefresh() {
  pingTyping(false);
  if ($('chatTyping')) $('chatTyping').textContent = '';
  if (chatTimer) {
    clearInterval(chatTimer);
    chatTimer = null;
  }
}

async function startChatRefresh() {
  stopChatRefresh();
  const list = $('chatMessages');
  if (!list) return;

  if (!chatState.loaded) {
    if (chatState.loading) return;
    chatState.loading = true;
    try {
      const messages = await withLoader(() => fetchJson(API_BASE + '/chat'));
      resetChatState();
      chatState.loading = true;
      if (!messages.length) list.appendChild(h('li', 'chat-empty', 'Još nema poruka. Budite prvi!'));
      ingestChat(messages, true);
      chatState.loaded = true;
      requestAnimationFrame(chatScrollToBottom);
    } catch (err) {
      list.innerHTML = '';
      list.appendChild(h('li', 'chat-empty', 'Nije moguće učitati chat. ' + err.message));
      chatState.loading = false;
      return;
    }
    chatState.loading = false;
  } else {
    chatScrollToBottom();
    pollChat();
  }
  if (currentView === 'chat') chatTimer = setInterval(() => { pollChat(); pollTyping(); }, 2000);
}

async function deliverChat(payload, li) {
  li.classList.remove('failed');
  li.classList.add('pending');
  const old = li.querySelector('.chat-status');
  if (old) old.remove();
  try {
    const res = await fetchJson(API_BASE + '/chat', { method: 'POST', body: JSON.stringify(payload) });
    li.classList.remove('pending');
    const foot = li.querySelector('.chat-time');
    if (foot && res.ts) foot.textContent = formatTime(res.ts);
  } catch (err) {
    li.classList.remove('pending');
    li.classList.add('failed');
    const status = h('div', 'chat-status', 'Nije poslano · dodirnite za ponovni pokušaj');
    li.querySelector('.chat-body').appendChild(status);
    li.onclick = () => {
      li.onclick = null;
      deliverChat(payload, li);
    };
  }
}

function sendChat({ text = '', image = '', audio = null }) {
  const id = 'msg_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
  chatState.ids.add(id);
  const reply = chatState.reply
    ? { id: chatState.reply.id, sender: chatState.reply.sender, text: chatState.reply.preview, kind: 'text' }
    : null;
  const li = appendChatMessage(
    { id, sender: currentUser(), text, hasImage: !!image, hasAudio: !!audio, audioMs: audio ? audio.ms : 0, ts: Date.now(), reply },
    { pending: true, localImage: image, localAudio: audio ? audio.localUrl : '' }
  );
  chatScrollToBottom();
  clearChatReply();
  if (li) {
    deliverChat({
      id,
      sender: currentUser(),
      text,
      image,
      audio: audio ? audio.dataUrl : '',
      audioMs: audio ? audio.ms : 0,
      replyTo: reply ? reply.id : ''
    }, li);
  }
}

// ----- glasovne poruke: snimanje -----
const MAX_VOICE_MS = 60000;
const rec = { active: false, stream: null, recorder: null, chunks: [], startedAt: 0, timer: null, cancelled: false };

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Snimak nije moguće pročitati.'));
    reader.onload = () => resolve(reader.result);
    reader.readAsDataURL(blob);
  });
}

function setRecorderUi(recording) {
  if ($('chatForm')) $('chatForm').hidden = recording;
  if ($('chatRecorder')) $('chatRecorder').hidden = !recording;
  if (recording && $('chatRecTime')) $('chatRecTime').textContent = '0:00';
}

async function startRecording() {
  if (rec.active) return;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === 'undefined') {
    alert('Ovaj preglednik ne podržava snimanje glasovnih poruka.');
    return;
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (e) {
    alert('Dozvolite pristup mikrofonu u pregledniku da biste snimili glasovnu poruku.');
    return;
  }
  const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus']
    .find(t => MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(t)) || '';
  let recorder;
  try {
    // 24 kbit/s: razumljiv govor, a ~180 KB za punu minutu
    recorder = new MediaRecorder(stream, mime ? { mimeType: mime, audioBitsPerSecond: 24000 } : { audioBitsPerSecond: 24000 });
  } catch (e) {
    stream.getTracks().forEach(t => t.stop());
    alert('Snimanje glasa nije moguće na ovom uređaju.');
    return;
  }

  Object.assign(rec, { active: true, stream, recorder, chunks: [], startedAt: Date.now(), cancelled: false });
  recorder.addEventListener('dataavailable', (e) => { if (e.data && e.data.size) rec.chunks.push(e.data); });
  recorder.addEventListener('stop', onRecordingStopped);
  recorder.start();
  setRecorderUi(true);
  rec.timer = setInterval(() => {
    const elapsed = Date.now() - rec.startedAt;
    if ($('chatRecTime')) $('chatRecTime').textContent = formatDuration(elapsed);
    if (elapsed >= MAX_VOICE_MS) stopRecording(true);
  }, 200);
}

function stopRecording(send) {
  if (!rec.active) return;
  rec.cancelled = !send;
  clearInterval(rec.timer);
  rec.timer = null;
  try { rec.recorder.stop(); } catch (e) { onRecordingStopped(); }
}

async function onRecordingStopped() {
  if (!rec.active) return;
  const ms = Date.now() - rec.startedAt;
  const { cancelled, chunks, recorder, stream } = rec;
  rec.active = false;
  clearInterval(rec.timer);
  rec.timer = null;
  if (stream) stream.getTracks().forEach(t => t.stop());
  setRecorderUi(false);
  if (cancelled) return;
  if (ms < 700 || !chunks.length) {
    alert('Glasovna poruka je prekratka.');
    return;
  }
  const type = (chunks[0] && chunks[0].type) || (recorder && recorder.mimeType) || 'audio/webm';
  const blob = new Blob(chunks, { type });
  let dataUrl;
  try {
    dataUrl = await blobToDataUrl(blob);
  } catch (err) {
    alert(err.message);
    return;
  }
  if (dataUrl.length > 1400000) {
    alert('Glasovna poruka je prevelika. Pokušajte snimiti kraću.');
    return;
  }
  sendChat({ audio: { dataUrl, ms: Math.min(ms, MAX_VOICE_MS + 500), localUrl: URL.createObjectURL(blob) } });
}

function initChat() {
  const form = $('chatForm');
  const textEl = $('chatMessage');
  const imageEl = $('chatImage');
  const hint = $('chatImageHint');
  const list = $('chatMessages');
  if (!form) return;

  let pendingImage = '';

  const clearImage = () => {
    pendingImage = '';
    if (imageEl) imageEl.value = '';
    if (hint) {
      hint.hidden = true;
      hint.textContent = '';
    }
  };

  const autoGrow = () => {
    if (!textEl) return;
    textEl.style.height = 'auto';
    textEl.style.height = Math.min(textEl.scrollHeight, 120) + 'px';
  };

  if (imageEl) {
    imageEl.addEventListener('change', async () => {
      const file = imageEl.files[0];
      if (!file) return clearImage();
      try {
        pendingImage = await fileToResizedDataUrl(file, 1024, 'image/jpeg', 0.8);
      } catch (err) {
        alert(err.message);
        return clearImage();
      }
      if (hint) {
        hint.textContent = '';
        hint.hidden = false;
        const remove = h('button', 'chat-hint-remove', 'Ukloni');
        remove.type = 'button';
        remove.addEventListener('click', clearImage);
        hint.append(document.createTextNode('📷 Slika spremna: ' + file.name + ' '), remove);
      }
    });
  }

  if (textEl) {
    textEl.addEventListener('input', () => {
      autoGrow();
      pingTyping(textEl.value.trim().length > 0);
    });
    textEl.addEventListener('blur', () => pingTyping(false));
    textEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        form.requestSubmit();
      } else if (e.key === 'Escape' && chatState.reply) {
        clearChatReply();
      }
    });
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!currentUser()) return;
    const text = (textEl ? textEl.value : '').trim();
    const image = pendingImage;
    if (!text && !image) return;
    sendChat({ text, image });
    typingState.sentTyping = false;
    typingState.lastPing = 0;
    if (textEl) {
      textEl.value = '';
      autoGrow();
      textEl.focus();
    }
    clearImage();
  });

  // glasovne poruke
  if ($('chatMic')) $('chatMic').addEventListener('click', startRecording);
  if ($('chatRecCancel')) $('chatRecCancel').addEventListener('click', () => stopRecording(false));
  if ($('chatRecSend')) $('chatRecSend').addEventListener('click', () => stopRecording(true));

  if (list) {
    list.addEventListener('scroll', () => {
      chatState.stick = chatNearBottom();
      if (chatState.stick && $('chatJump')) $('chatJump').hidden = true;
    });
  }
  if ($('chatJump')) $('chatJump').addEventListener('click', chatScrollToBottom);

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && currentView === 'chat') pollChat();
  });
}

// ---------------------------------------------------------------------------
// Utakmice
// ---------------------------------------------------------------------------
async function loadMatches() {
  const data = await fetchJson(API_BASE + '/matches');
  return Array.isArray(data) ? data : [];
}

async function loadTeams() {
  // Server vraća samo kratku oznaku verzije grba po timu (mali odgovor); sliku grba
  // preglednik preuzima zasebno i pamti. Vrijednost je i dalje adresa slike ili null.
  const data = await fetchJson(API_BASE + '/teams?compact=1');
  const out = {};
  if (data && typeof data === 'object') {
    Object.keys(data).forEach(name => {
      const v = data[name];
      if (!v) { out[name] = null; return; }
      // Ako server još vraća staru verziju (cijela slika), koristi je direktno.
      out[name] = String(v).indexOf('data:') === 0
        ? v
        : API_BASE + '/teams/badge?name=' + encodeURIComponent(name) + '&v=' + encodeURIComponent(v);
    });
  }
  return out;
}

async function upsertMatch(match) {
  if (!isAdmin()) return false;
  try {
    await fetchJson(API_BASE + '/matches', { method: 'POST', body: JSON.stringify(match) });
    return true;
  } catch (err) {
    alert('Utakmica nije spremljena: ' + err.message);
    return false;
  }
}

async function deleteMatch(id) {
  if (!isAdmin()) return false;
  try {
    await fetchJson(API_BASE + '/matches/' + encodeURIComponent(id), { method: 'DELETE' });
    return true;
  } catch (err) {
    alert('Brisanje nije uspjelo: ' + err.message);
    return false;
  }
}

async function saveTeam(name, badge) {
  if (!isAdmin()) return false;
  try {
    await fetchJson(API_BASE + '/teams', { method: 'POST', body: JSON.stringify({ [name]: badge }) });
    return true;
  } catch (err) {
    alert('Tim nije spremljen: ' + err.message);
    return false;
  }
}

function teamLabel(name, teams) {
  const span = h('span');
  const badge = name === CLUB_NAME ? (teams[name] || CLUB_BADGE) : teams[name];
  if (badge) {
    const img = document.createElement('img');
    img.className = 'team-badge';
    img.alt = '';
    img.src = badge;
    span.appendChild(img);
  }
  span.appendChild(document.createTextNode(name));
  return span;
}

function showResultInputs(row, match) {
  const actions = row.querySelector('.match-actions');
  actions.innerHTML = '';
  const homeName = match.location === 'home' ? CLUB_NAME : match.opponent;
  const awayName = match.location === 'home' ? match.opponent : CLUB_NAME;

  const wrap = h('div', 'result-inputs');
  const homeInput = document.createElement('input');
  homeInput.type = 'number';
  homeInput.min = 0;
  homeInput.placeholder = homeName;
  const awayInput = document.createElement('input');
  awayInput.type = 'number';
  awayInput.min = 0;
  awayInput.placeholder = awayName;
  const save = h('button', 'small', 'Spremi');
  save.type = 'button';
  const cancel = h('button', 'small', 'Odustani');
  cancel.type = 'button';

  wrap.append(homeInput, document.createTextNode('-'), awayInput, save, cancel);
  actions.appendChild(wrap);

  save.addEventListener('click', async () => {
    const homeScore = parseInt(homeInput.value, 10);
    const awayScore = parseInt(awayInput.value, 10);
    if (Number.isNaN(homeScore) || Number.isNaN(awayScore)) return alert('Unesite oba rezultata.');
    if (await upsertMatch({ ...match, played: true, homeScore, awayScore })) renderMatches();
  });
  cancel.addEventListener('click', renderMatches);
}

// W = pobjeda Rudara, L = poraz, D = neriješeno
function matchResultBadge(m) {
  if (!m.played) return null;
  const score = clubOppScore(m);
  const kind = score.club > score.opp ? 'w' : score.club < score.opp ? 'l' : 'd';
  const info = { w: ['W', 'Pobjeda'], l: ['L', 'Poraz'], d: ['D', 'Neriješeno'] }[kind];
  const badge = h('span', 'match-result ' + kind, info[0]);
  badge.title = info[1];
  return badge;
}

function buildMatchItem(it, teams) {
  const row = h('div', 'match-item clickable');
  row.tabIndex = 0;
  row.setAttribute('role', 'button');
  row.addEventListener('click', (e) => {
    if (e.target.closest('button, input')) return;
    openMatchDetail(it.id);
  });
  row.addEventListener('keydown', (e) => {
    if (e.target === row && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      openMatchDetail(it.id);
    }
  });
  const left = document.createElement('div');
  const homeName = it.location === 'home' ? CLUB_NAME : it.opponent;
  const awayName = it.location === 'home' ? it.opponent : CLUB_NAME;

  const title = document.createElement('strong');
  title.appendChild(teamLabel(homeName, teams));
  title.appendChild(document.createTextNode(it.played ? `  ${it.homeScore} - ${it.awayScore}  ` : '  vs  '));
  title.appendChild(teamLabel(awayName, teams));

  const when = `${formatDate(it.datetime)} ${formatTime(it.datetime)}`;
  const parts = [when];
  if (!it.played) parts.push(it.location === 'home' ? 'Kući' : 'Gostujuća');
  if (it.competition) parts.push(it.competition);
  if (it.generation) parts.push(it.generation);
  if (it.friendly) parts.push('Prijateljska');
  left.append(title, h('div', 'match-meta', parts.join(' • ')));

  const actions = h('div', 'match-actions');
  if (isAdmin()) {
    if (!it.played) {
      const play = h('button', 'small', 'Unesi rezultat');
      play.type = 'button';
      play.addEventListener('click', () => showResultInputs(row, it));
      actions.appendChild(play);
    }
    const del = h('button', 'small', 'Obriši');
    del.type = 'button';
    del.addEventListener('click', async () => {
      if (!confirm('Obrisati ovu utakmicu?')) return;
      if (await deleteMatch(it.id)) renderMatches();
    });
    actions.appendChild(del);
  }

  const right = h('div', 'match-right');
  const badge = matchResultBadge(it);
  if (badge) right.appendChild(badge);
  right.appendChild(actions);
  row.append(left, right);
  return row;
}

function populateOpponentSelect(teams) {
  const sel = $('opponentSelect');
  if (!sel) return;
  const previous = sel.value;
  sel.innerHTML = '';
  const choose = h('option', '', 'Odaberi postojeći tim...');
  choose.value = '';
  sel.appendChild(choose);
  Object.keys(teams).filter(name => name !== CLUB_NAME).forEach(name => {
    const o = h('option', '', name);
    o.value = name;
    sel.appendChild(o);
  });
  const add = h('option', '', 'Dodaj novi tim...');
  add.value = '__new';
  sel.appendChild(add);
  if ([...sel.options].some(o => o.value === previous)) sel.value = previous;
}

// ---- Odbrojavanje do sljedeće utakmice ----
const COUNTDOWN_LIVE_MS = 3 * 60 * 60 * 1000; // nakon početka se 3 sata smatra da je utakmica u toku
let countdownTimer = null;

function pickCountdownMatch(upcoming, setting) {
  const now = Date.now();
  const startOf = (m) => new Date(m.datetime).getTime();
  const alive = upcoming.filter(m => startOf(m) + COUNTDOWN_LIVE_MS > now); // otkazane/zaboravljene iz prošlosti se preskaču
  if (setting && setting.matchId) {
    const chosen = upcoming.find(m => m.id === setting.matchId);
    if (chosen) return chosen;
  }
  return alive[0] || null;
}

function paintCountdown(upcoming, teams, setting) {
  const panel = $('panelUpcoming');
  if (!panel) return;
  let box = $('nextMatchHero');
  if (!box) {
    box = h('div', 'nm-wrap');
    box.id = 'nextMatchHero';
    panel.insertBefore(box, panel.firstChild);
  }
  if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = null; }
  box.innerHTML = '';

  const m = pickCountdownMatch(upcoming, setting);
  if (!m) {
    const empty = h('div', 'nm-hero nm-empty');
    empty.appendChild(h('div', 'nm-kicker', 'SLJEDEĆA UTAKMICA'));
    empty.appendChild(h('div', 'nm-empty-text', 'Još nema zakazane utakmice'));
    box.appendChild(empty);
    if (isAdmin()) box.appendChild(buildCountdownAdmin(upcoming, setting, null));
    return;
  }

  const hero = h('div', 'nm-hero');
  hero.appendChild(h('div', 'nm-glow'));
  hero.appendChild(h('div', 'nm-grain'));
  hero.appendChild(h('div', 'nm-bar nm-bar-top'));
  hero.appendChild(h('div', 'nm-bar nm-bar-bottom'));

  const inner = h('div', 'nm-inner');
  const kicker = h('div', 'nm-kicker', m.competition ? 'SLJEDEĆA UTAKMICA • ' + m.competition.toUpperCase() : 'SLJEDEĆA UTAKMICA');
  inner.appendChild(kicker);

  const homeName = m.location === 'home' ? CLUB_NAME : m.opponent;
  const awayName = m.location === 'home' ? m.opponent : CLUB_NAME;
  const side = (name) => {
    const s = h('div', 'nm-team');
    const badge = name === CLUB_NAME ? (teams[name] || CLUB_BADGE) : teams[name];
    const ring = h('div', 'nm-badge');
    if (badge) {
      const img = document.createElement('img');
      img.alt = '';
      img.src = badge;
      ring.appendChild(img);
    } else {
      ring.appendChild(h('span', 'nm-badge-ph', name.charAt(0).toUpperCase()));
    }
    s.appendChild(ring);
    s.appendChild(h('div', 'nm-team-name', name));
    return s;
  };
  const versus = h('div', 'nm-versus');
  versus.append(side(homeName), h('div', 'nm-vs', 'VS'), side(awayName));
  inner.appendChild(versus);

  const clock = h('div', 'nm-clock');
  const units = [['dana', 'DANA'], ['hours', 'SATI'], ['mins', 'MINUTA'], ['secs', 'SEKUNDI']];
  const cells = {};
  units.forEach(([key, label]) => {
    const c = h('div', 'nm-cell');
    const num = h('div', 'nm-num', '00');
    c.append(num, h('div', 'nm-unit', label));
    clock.appendChild(c);
    cells[key] = num;
  });
  const live = h('div', 'nm-live');
  live.hidden = true;
  live.append(h('span', 'nm-live-dot'), document.createTextNode('UTAKMICA JE U TOKU'));
  inner.append(clock, live);

  const when = `${formatDate(m.datetime)} • ${formatTime(m.datetime)}`;
  const info = [when, m.location === 'home' ? 'Kući' : 'Gostujuća'];
  if (m.generation) info.push(m.generation);
  if (m.friendly) info.push('Prijateljska');
  inner.appendChild(h('div', 'nm-meta', info.join('  •  ')));

  hero.appendChild(inner);
  box.appendChild(hero);
  if (isAdmin()) box.appendChild(buildCountdownAdmin(upcoming, setting, m));

  const start = new Date(m.datetime).getTime();
  const pad = (n) => String(n).padStart(2, '0');
  const tick = () => {
    if (!document.body.contains(hero)) { clearInterval(countdownTimer); countdownTimer = null; return; }
    const diff = start - Date.now();
    if (diff <= 0) {
      clock.hidden = true;
      live.hidden = diff < -COUNTDOWN_LIVE_MS;
      hero.classList.add('is-live');
      return;
    }
    clock.hidden = false;
    live.hidden = true;
    hero.classList.remove('is-live');
    const total = Math.floor(diff / 1000);
    cells.dana.textContent = pad(Math.floor(total / 86400));
    cells.hours.textContent = pad(Math.floor((total % 86400) / 3600));
    cells.mins.textContent = pad(Math.floor((total % 3600) / 60));
    cells.secs.textContent = pad(total % 60);
  };
  tick();
  countdownTimer = setInterval(tick, 1000);
}

function buildCountdownAdmin(upcoming, setting, shown) {
  const panel = h('div', 'nm-admin');
  panel.appendChild(h('div', 'nm-admin-title', 'Odbrojavanje (admin)'));
  const row = h('div', 'nm-admin-row');
  const select = document.createElement('select');
  const auto = h('option', '', 'Automatski – najbliža utakmica');
  auto.value = '';
  select.appendChild(auto);
  upcoming.forEach(m => {
    const label = `${formatDate(m.datetime)} ${formatTime(m.datetime)} – ${m.opponent}${m.generation ? ' (' + m.generation + ')' : ''}`;
    const o = h('option', '', label);
    o.value = m.id;
    select.appendChild(o);
  });
  select.value = setting && setting.matchId && upcoming.some(m => m.id === setting.matchId) ? setting.matchId : '';
  const save = h('button', 'small', 'Prikaži');
  save.type = 'button';
  save.addEventListener('click', async () => {
    save.disabled = true;
    try {
      await withLoader(() => fetchJson(API_BASE + '/countdown', {
        method: 'POST',
        body: JSON.stringify({ matchId: select.value })
      }), 'Spremam...');
      renderMatches();
    } catch (err) {
      alert('Nije spremljeno: ' + err.message);
      save.disabled = false;
    }
  });
  row.append(select, save);
  panel.appendChild(row);
  panel.appendChild(h('div', 'nm-admin-hint', 'Ako je utakmica otkazana, izaberi sljedeću ovdje ili je obriši. Na automatskom izboru se utakmice koje su prošle bez rezultata preskaču 3 sata nakon početka.'));
  return panel;
}

function fillTournamentList(items) {
  const list = $('tournamentList');
  if (!list) return;
  const names = [...new Set((items || []).map(m => m.tournament).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'bs'));
  list.innerHTML = '';
  names.forEach(n => { const o = document.createElement('option'); o.value = n; list.appendChild(o); });
}

function matchCountLabel(n) {
  const last = n % 10, last2 = n % 100;
  const word = (last === 1 && last2 !== 11) ? 'utakmica' : (last >= 2 && last <= 4 && (last2 < 12 || last2 > 14)) ? 'utakmice' : 'utakmica';
  return n + ' ' + word;
}

// Blok turnira: naslov + sve utakmice tog turnira (odigrane s rezultatom, neodigrane s terminom)
function buildTournamentGroup(g, teams, totalCount) {
  const sorted = g.matches.slice().sort((a, b) => new Date(a.datetime) - new Date(b.datetime));
  const wrap = h('div', 'tournament-group');
  const head = h('div', 'tournament-head');
  head.appendChild(h('div', 'tournament-title', '🏆 ' + g.name));
  const d1 = formatDate(sorted[0].datetime);
  const d2 = formatDate(sorted[sorted.length - 1].datetime);
  const playedCount = sorted.filter(m => m.played).length;
  const sub = [d1 === d2 ? d1 : d1 + ' – ' + d2];
  if (g.generation) sub.push(g.generation);
  sub.push(matchCountLabel(sorted.length));
  const total = totalCount || sorted.length;
  if (playedCount && playedCount < total) sub.push('odigrano ' + playedCount + '/' + total);
  head.appendChild(h('div', 'tournament-sub', sub.join(' • ')));
  wrap.appendChild(head);
  const list = h('div', 'tournament-body');
  sorted.forEach(m => list.appendChild(buildMatchItem(m, teams)));
  wrap.appendChild(list);
  return wrap;
}

async function renderMatches() {
  const upcomingList = $('upcomingList');
  const resultsList = $('resultsList');
  if (!upcomingList || !resultsList) return;
  applyRoleUi();

  let items;
  let teams;
  try {
    [items, teams] = await withLoader(() => Promise.all([loadMatches(), loadTeams()]));
  } catch (err) {
    upcomingList.innerHTML = '';
    resultsList.innerHTML = '';
    upcomingList.appendChild(h('div', 'match-meta', 'Nije moguće učitati utakmice. ' + err.message));
    return;
  }

  populateOpponentSelect(teams);
  upcomingList.innerHTML = '';
  resultsList.innerHTML = '';

  const upcoming = items.filter(m => !m.played).sort((a, b) => new Date(a.datetime) - new Date(b.datetime));

  let countdownSetting = {};
  try { countdownSetting = await fetchJson(API_BASE + '/countdown'); } catch (e) { countdownSetting = {}; }
  paintCountdown(upcoming, teams, countdownSetting || {});
  const results = items
    .filter(m => m.played && m.generation === activeGeneration)
    .sort((a, b) => new Date(b.datetime) - new Date(a.datetime));

  fillTournamentList(items);

  // Turniri: sve utakmice jednog turnira (po generaciji) idu zajedno pod naslov turnira.
  // Turnir u toku (ima neodigranih utakmica) je u "Predstojeće", završen turnir u "Rezultati".
  const groups = new Map();
  items.filter(m => m.tournament).forEach(m => {
    const key = m.tournament + '||' + (m.generation || '');
    if (!groups.has(key)) groups.set(key, { name: m.tournament, generation: m.generation || '', matches: [] });
    groups.get(key).matches.push(m);
  });
  const ts = (m) => new Date(m.datetime).getTime() || 0;
  const upEntries = upcoming.filter(m => !m.tournament).map(m => ({ t: ts(m), node: buildMatchItem(m, teams) }));
  const resEntries = results.filter(m => !m.tournament).map(m => ({ t: ts(m), node: buildMatchItem(m, teams) }));
  groups.forEach(g => {
    // Predstojeće: turnir sa svim utakmicama dok god ima neodigranih
    const next = g.matches.filter(m => !m.played).map(ts);
    if (next.length) upEntries.push({ t: Math.min(...next), node: buildTournamentGroup(g, teams) });
    // Rezultati: odigrane utakmice turnira (za odabranu generaciju) pod naslovom turnira
    const playedMatches = g.matches.filter(m => m.played);
    if (playedMatches.length && g.generation === activeGeneration) {
      resEntries.push({
        t: Math.max(...playedMatches.map(ts)),
        node: buildTournamentGroup({ ...g, matches: playedMatches }, teams, g.matches.length)
      });
    }
  });
  upEntries.sort((a, b) => a.t - b.t).forEach(e => upcomingList.appendChild(e.node));
  resEntries.sort((a, b) => b.t - a.t).forEach(e => resultsList.appendChild(e.node));

  const upCount = upEntries.length;
  const resCount = resEntries.length;

  if (!upCount) upcomingList.appendChild(h('div', 'match-meta', 'Nema predstojećih utakmica.'));
  if (!resCount) resultsList.appendChild(h('div', 'match-meta', 'Još nema rezultata za ovu generaciju.'));
}

function initMatches() {
  const form = $('matchForm');
  if (!form) return;

  // Kvačica "Prijateljska utakmica" (dodaje se iz skripte, ne treba mijenjati HTML)
  if (!$('friendlyMatch')) {
    const wrap = h('label', 'friendly-toggle');
    wrap.style.cssText = 'display:flex;align-items:center;gap:8px;margin:10px 0;cursor:pointer;';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.id = 'friendlyMatch';
    wrap.append(cb, document.createTextNode('Prijateljska utakmica (ne ulazi u statistiku igrača)'));
    const submitBtn = form.querySelector('button[type="submit"], button:not([type])');
    if (submitBtn && submitBtn.parentNode) submitBtn.parentNode.insertBefore(wrap, submitBtn);
    else form.appendChild(wrap);
  }

  const select = $('opponentSelect');
  if (select) {
    select.addEventListener('change', () => {
      const box = $('newTeam');
      if (box) box.style.display = select.value === '__new' ? 'block' : 'none';
    });
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!isAdmin()) return;

    let opponent = select.value;
    const datetime = $('datetime').value;
    if (!datetime) return alert('Unesite datum i vrijeme.');

    if (opponent === '__new' || opponent === '') {
      const newName = $('newOpponent').value.trim();
      if (!newName) return alert('Unesite naziv novog tima.');
      const badgeFile = $('newBadge').files[0];
      let badge = '';
      if (badgeFile) {
        try { badge = await fileToResizedDataUrl(badgeFile, 160, 'image/png'); } catch (err) { badge = ''; }
      }
      if (!(await saveTeam(newName, badge))) return;
      opponent = newName;
    }

    const match = {
      id: 'm_' + Date.now(),
      opponent,
      datetime,
      location: $('location').value,
      competition: $('competition').value.trim(),
      generation: $('generation').value,
      tournament: $('tournament') ? $('tournament').value.trim() : '',
      friendly: !!($('friendlyMatch') && $('friendlyMatch').checked),
      played: false
    };

    if (await upsertMatch(match)) {
      form.reset();
      $('newTeam').style.display = 'none';
      renderMatches();
    }
  });

  const clear = $('clearMatches');
  if (clear) {
    clear.addEventListener('click', () => {
      form.reset();
      $('newTeam').style.display = 'none';
    });
  }

  // Tabovi
  const tabUpcoming = $('tabUpcoming');
  const tabResults = $('tabResultsBtn');
  const panelUpcoming = $('panelUpcoming');
  const panelResults = $('panelResults');
  const showPanel = (which) => {
    const up = which === 'upcoming';
    panelUpcoming.style.display = up ? 'block' : 'none';
    panelResults.style.display = up ? 'none' : 'block';
    tabUpcoming.classList.toggle('active', up);
    tabResults.classList.toggle('active', !up);
  };
  if (tabUpcoming && tabResults && panelUpcoming && panelResults) {
    tabUpcoming.addEventListener('click', () => showPanel('upcoming'));
    tabResults.addEventListener('click', () => showPanel('results'));
  }

  // Filter generacija za rezultate
  document.querySelectorAll('.generation-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      activeGeneration = btn.dataset.generation;
      document.querySelectorAll('.generation-btn').forEach(b => b.classList.toggle('active', b === btn));
      renderMatches();
    });
  });
}

// ---------------------------------------------------------------------------
// Detalji utakmice
// ---------------------------------------------------------------------------
let currentMatchId = null;
let currentMatchTab = 'details';

function openMatchDetail(id) {
  currentMatchId = id;
  currentMatchTab = 'details';
  showView('matchDetail');
  window.scrollTo(0, 0);
}

// "club" = ORK Rudar, "opp" = protivnik (ne mijenja se kad se promijeni domaćin/gost)
function matchSides(m) {
  return m.location === 'home' ? { home: 'club', away: 'opp' } : { home: 'opp', away: 'club' };
}

function matchTeamInfo(m, teams) {
  return {
    club: { name: CLUB_NAME, badge: teams[CLUB_NAME] || CLUB_BADGE },
    opp: { name: m.opponent, badge: teams[m.opponent] || '' }
  };
}

function clubOppScore(m) {
  const homeIsClub = m.location === 'home';
  return {
    club: Number(homeIsClub ? m.homeScore : m.awayScore) || 0,
    opp: Number(homeIsClub ? m.awayScore : m.homeScore) || 0
  };
}

function mdCard(title) {
  const card = h('div', 'md-card');
  card.appendChild(h('div', 'md-card-title', title));
  card.appendChild(h('div', 'md-card-body'));
  return card;
}

function heroTeam(key, info, timeoutsUsed, showTimeouts) {
  const box = h('div', 'md-team');
  const team = info[key];
  if (team.badge) {
    const img = document.createElement('img');
    img.src = team.badge;
    img.alt = '';
    box.appendChild(img);
  } else {
    box.appendChild(h('div', 'md-team-initial', (team.name || '?').charAt(0).toUpperCase()));
  }
  box.appendChild(h('div', 'md-team-name', team.name));
  if (showTimeouts) {
    const to = h('div', 'md-timeouts');
    to.appendChild(document.createTextNode('TIMEOUTI:'));
    for (let i = 0; i < 3; i++) to.appendChild(h('span', 'md-dot' + (i < timeoutsUsed ? ' used' : '')));
    box.appendChild(to);
  }
  return box;
}

function buildMatchHero(m, teams) {
  const d = m.details || {};
  const sides = matchSides(m);
  const info = matchTeamInfo(m, teams);
  const hero = h('div', 'md-hero');

  const tags = h('div', 'md-tags');
  [m.generation, m.competition, `${formatDate(m.datetime)} · ${formatTime(m.datetime)}`]
    .filter(Boolean)
    .forEach(t => tags.appendChild(h('span', 'md-tag', t)));
  if (m.tournament) tags.appendChild(h('span', 'md-tag tourn', '🏆 ' + m.tournament));
  hero.appendChild(tags);

  const timeoutsOf = (key) => Number(key === 'club' ? d.timeoutsClub : d.timeoutsOpp) || 0;
  const halfOf = (key) => (key === 'club' ? d.halfClub : d.halfOpp);

  const line = h('div', 'md-scoreline');
  line.appendChild(heroTeam(sides.home, info, timeoutsOf(sides.home), m.played));

  const score = h('div', 'md-score');
  if (m.played) {
    score.appendChild(h('div', '', `${m.homeScore} : ${m.awayScore}`));
    const hh = halfOf(sides.home);
    const ha = halfOf(sides.away);
    if (hh != null && ha != null) score.appendChild(h('small', '', `(${hh}:${ha})`));
  } else {
    score.appendChild(h('div', '', 'vs'));
  }
  line.appendChild(score);
  line.appendChild(heroTeam(sides.away, info, timeoutsOf(sides.away), m.played));
  hero.appendChild(line);

  if (d.venue) hero.appendChild(h('div', 'md-venue', '📍 ' + d.venue));
  return hero;
}

function buildMatchInfo(m) {
  const box = h('div', 'md-info');
  [
    ['Datum', formatDate(m.datetime)],
    ['Vrijeme', formatTime(m.datetime)],
    ['Takmičenje', m.competition || '—'],
    ['Uzrast', m.generation || '—']
  ].concat(m.tournament ? [['Turnir', m.tournament]] : [])
    .concat(m.friendly ? [['Vrsta', 'Prijateljska (bez statistike)']] : []).forEach(([label, value]) => {
    const cell = document.createElement('div');
    cell.appendChild(h('label', '', label));
    cell.appendChild(h('strong', '', value));
    box.appendChild(cell);
  });
  return box;
}

function buildHalvesCard(m, d, info) {
  const card = mdCard('GOLOVI PO POLUVREMENIMA');
  const body = card.querySelector('.md-card-body');
  const final = clubOppScore(m);

  const legend = h('div', 'md-legend');
  legend.appendChild(h('span', 'club', info.club.name));
  legend.appendChild(h('span', 'opp', info.opp.name));
  body.appendChild(legend);

  if (d.halfClub == null || d.halfOpp == null) {
    body.appendChild(h('div', 'md-empty', 'Rezultat poluvremena još nije unesen.'));
    return card;
  }

  const halves = [
    { title: '1. POLUVRIJEME', club: d.halfClub, opp: d.halfOpp },
    { title: '2. POLUVRIJEME', club: Math.max(0, final.club - d.halfClub), opp: Math.max(0, final.opp - d.halfOpp) }
  ];
  const wrap = h('div', 'md-halves');
  halves.forEach(half => {
    const col = document.createElement('div');
    col.appendChild(h('div', 'md-col-title', half.title));
    const max = Math.max(half.club, half.opp, 1);
    [['club', half.club], ['opp', half.opp]].forEach(([key, value]) => {
      const row = h('div', 'md-bar-row');
      row.appendChild(h('div', 'md-bar-val', String(value)));
      const bar = h('div', 'md-bar' + (key === 'opp' ? ' opp' : ''));
      const fill = document.createElement('span');
      fill.style.width = Math.round((value / max) * 100) + '%';
      bar.appendChild(fill);
      row.appendChild(bar);
      col.appendChild(row);
    });
    wrap.appendChild(col);
  });
  body.appendChild(wrap);
  return card;
}

function buildPlayerColumns(m, info, sides, entries, renderRight, emptyText) {
  const cols = h('div', 'md-cols');
  [sides.home, sides.away].forEach(key => {
    const col = h('div', key === 'opp' ? 'opp-col' : 'club-col');
    col.appendChild(h('div', 'md-col-title', info[key].name));
    const list = entries.filter(e => e.side === key);
    if (!list.length) col.appendChild(h('div', 'md-empty', emptyText));
    list.forEach(entry => {
      const row = h('div', 'md-player');
      if (key === 'club' && entry.name) {
        row.classList.add('clickable');
        row.title = 'Statistika igrača';
        row.addEventListener('click', () => openPlayer(nameKey(entry.name)));
      }
      row.appendChild(h('span', 'md-num' + (entry.number ? '' : ' empty'), entry.number || ''));
      row.appendChild(h('span', 'md-pname', entry.name || '—'));
      renderRight(row, entry);
      col.appendChild(row);
    });
    cols.appendChild(col);
  });
  return cols;
}

function ballIcon() {
  const span = h('span', 'md-ball');
  span.setAttribute('aria-hidden', 'true');
  span.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16" xmlns="http://www.w3.org/2000/svg">'
    + '<circle cx="12" cy="12" r="10.5" fill="#ffffff" stroke="#1f2937" stroke-width="1.2"/>'
    + '<path d="M12 7.2l3.6 2.6-1.4 4.2H9.8L8.4 9.8z" fill="#1f2937"/>'
    + '<path d="M12 7.2V3M15.6 9.8l4-1.3M14.2 14l2.4 3.4M9.8 14l-2.4 3.4M8.4 9.8l-4-1.3" stroke="#1f2937" stroke-width="1.2" fill="none" stroke-linecap="round"/>'
    + '</svg>';
  return span;
}

function buildScorersCard(m, d, info, sides) {
  const card = mdCard('LISTA STRIJELACA');
  const scorers = (Array.isArray(d.scorers) ? d.scorers : []).slice().sort((a, b) => b.goals - a.goals);
  card.querySelector('.md-card-body').appendChild(
    buildPlayerColumns(m, info, sides, scorers, (row, e) => {
      const goals = h('span', 'md-goals');
      goals.title = 'Golovi';
      goals.append(h('span', 'md-val', String(e.goals)), ballIcon());
      row.appendChild(goals);
    }, 'Nema upisanih strijelaca.')
  );
  return card;
}

function buildSuspensionsCard(m, d, info, sides) {
  const card = mdCard('ISKLJUČENJA');
  const items = Array.isArray(d.suspensions) ? d.suspensions : [];
  card.querySelector('.md-card-body').appendChild(
    buildPlayerColumns(m, info, sides, items, (row, e) => {
      if (e.count) row.appendChild(h('span', 'md-val', `${e.count}× 2 min`));
      if (e.red) row.appendChild(h('span', 'md-tagmini', 'CRVENI'));
    }, 'Nema isključenja.')
  );
  return card;
}

// ----- Uređivanje detalja (samo admin) -----
function inputEl(className, type, value, placeholder, attrs = {}) {
  const el = document.createElement('input');
  el.className = className;
  el.type = type;
  if (value != null && value !== '') el.value = value;
  if (placeholder) el.placeholder = placeholder;
  Object.keys(attrs).forEach(k => el.setAttribute(k, attrs[k]));
  return el;
}

function sideSelect(info, value) {
  const sel = document.createElement('select');
  [['club', info.club.name], ['opp', info.opp.name]].forEach(([key, label]) => {
    const o = h('option', '', label);
    o.value = key;
    sel.appendChild(o);
  });
  sel.value = value === 'opp' ? 'opp' : 'club';
  return sel;
}

function timeoutSelect(value) {
  const sel = document.createElement('select');
  [0, 1, 2, 3].forEach(n => {
    const o = h('option', '', String(n));
    o.value = String(n);
    sel.appendChild(o);
  });
  sel.value = String(Number(value) || 0);
  return sel;
}

function intOrNull(v) {
  const n = parseInt(v, 10);
  return Number.isNaN(n) ? null : n;
}

function playerKey(p) {
  return `${p.number || ''}||${p.name || ''}`;
}

function playerLabel(p) {
  if (p.number && p.name) return `${p.number} · ${p.name}`;
  return p.name || (p.number ? `#${p.number}` : '');
}

// Razmak između dva imena (broj izmjena slova) - hvata tipfelere poput "Hodžić" / "Hodžićć"
function editDistance(a, b) {
  const m = a.length, n = b.length;
  if (Math.abs(m - n) > 3) return 99;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let k = 1; k <= n; k++) {
      cur[k] = Math.min(prev[k] + 1, cur[k - 1] + 1, prev[k - 1] + (a[i - 1] === b[k - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

// Nalazi red u spisku koji odgovara ranije spremljenom igraču (strijelac / isključenje).
// Ako je ime u spisku ispravljeno, stari zapis se sam veže za ispravljeno ime.
function findRosterMatch(roster, p) {
  if (!p || !(p.name || p.number)) return null;
  const exact = roster.find(r => playerKey(r) === playerKey(p));
  if (exact) return exact;
  const pk = nameKey(p.name);
  if (pk) {
    const sameName = roster.filter(r => nameKey(r.name) === pk);
    if (sameName.length === 1) return sameName[0];
  }
  if (p.number) {
    const sameNum = roster.filter(r => r.number && String(r.number) === String(p.number));
    if (sameNum.length === 1) return sameNum[0];
  }
  if (pk.length >= 5) {
    let best = null, bestDist = 3, tie = false;
    roster.forEach(r => {
      const rk = nameKey(r.name);
      if (!rk) return;
      const dist = editDistance(pk, rk);
      if (dist < bestDist) { best = r; bestDist = dist; tie = false; }
      else if (dist === bestDist && best) tie = true;
    });
    if (best && !tie) return best;
  }
  return null;
}

// Popunjava padajuću listu igrača iz spiska (samo igrači te ekipe).
// Opcija je vezana za RED u spisku (rid), pa promjena imena u spisku automatski mijenja i strijelce/isključenja.
function fillPlayerSelect(sel, side, getRoster, selected) {
  const roster = getRoster().filter(p => p.side === side);
  const current = sel.selectedOptions && sel.selectedOptions[0];

  let wanted = '';
  let orphan = null;
  if (selected) {
    const match = findRosterMatch(roster, selected);
    if (match) wanted = match.rid;
    else orphan = { number: selected.number || '', name: selected.name || '' };
  } else if (current && current.value) {
    if (current.dataset.orphan) orphan = { number: current.dataset.number || '', name: current.dataset.name || '' };
    else wanted = current.value;
  }

  sel.innerHTML = '';
  const first = h('option', '', roster.length ? '— izaberi igrača —' : 'Prvo dodaj igrače na spisak');
  first.value = '';
  sel.appendChild(first);

  roster.forEach(p => {
    const o = h('option', '', playerLabel(p));
    o.value = p.rid;
    o.dataset.number = p.number || '';
    o.dataset.name = p.name || '';
    sel.appendChild(o);
  });

  // igrač koji nije na spisku (npr. star zapis) ostaje vidljiv da se ne izgubi
  let orphanValue = '';
  if (orphan && (orphan.name || orphan.number)) {
    const o = h('option', '', playerLabel(orphan) + ' (nije na spisku)');
    orphanValue = 'orphan::' + playerKey(orphan);
    o.value = orphanValue;
    o.dataset.number = orphan.number;
    o.dataset.name = orphan.name;
    o.dataset.orphan = '1';
    sel.appendChild(o);
  }
  const target = wanted || orphanValue;
  sel.value = [...sel.options].some(o => o.value === target) ? target : '';
}

// ----- Preseti generacija (spisak igrača po generaciji) -----
// Preset generacije = igrači koji u profilu imaju tu generaciju (sprema se na server preko /players/profile,
// isto kao i "Generacije" na stranici igrača), pa radi na svim uređajima.
function titleCaseName(key) {
  return String(key || '').replace(/(^|\s)\S/g, c => c.toUpperCase());
}

function generationPreset(gen, meta, matches) {
  const stats = new Map(computePlayerStats(matches, true).map(p => [p.key, p]));
  const out = [];
  Object.keys(meta || {}).forEach(key => {
    const e = meta[key];
    if (!e || !(e.generations || []).includes(gen)) return;
    const st = stats.get(key);
    out.push({
      side: 'club',
      name: st ? st.name : (e.name || titleCaseName(key)),
      number: (st && st.number) || e.number || ''
    });
  });
  return out.sort((a, b) => (parseInt(a.number, 10) || 999) - (parseInt(b.number, 10) || 999) || a.name.localeCompare(b.name, 'bs'));
}

// Spisak postaje preset: svi igrači sa spiska dobijaju generaciju, a igrači koji su je imali a nisu na spisku je gube.
async function saveGenerationPreset(gen, players, meta) {
  const wanted = new Map();
  players.forEach(p => { const k = nameKey(p.name); if (k) wanted.set(k, p); });
  const jobs = [];

  wanted.forEach((p, key) => {
    const cur = meta[key] || {};
    const gens = cur.generations || [];
    if (gens.includes(gen) && (!p.number || cur.number === p.number)) return;
    jobs.push({ key, name: p.name, number: p.number || cur.number || '', positions: cur.positions || [], generations: gens.includes(gen) ? gens : [...gens, gen] });
  });
  Object.keys(meta).forEach(key => {
    const cur = meta[key];
    if (wanted.has(key) || !cur || !(cur.generations || []).includes(gen)) return;
    jobs.push({ key, name: cur.name || titleCaseName(key), number: cur.number || '', positions: cur.positions || [], generations: cur.generations.filter(g => g !== gen) });
  });

  await Promise.all(jobs.map(j => fetchJson(API_BASE + '/players/profile', {
    method: 'POST',
    body: JSON.stringify({ name: j.name, number: j.number, positions: j.positions, generations: j.generations })
  })));
  jobs.forEach(j => { meta[j.key] = { ...(meta[j.key] || {}), number: j.number, positions: j.positions, generations: j.generations }; });
}

function buildDetailsEditor(m, teams, allMatches, playersMeta) {
  const metaMap = playersMeta || {};
  const d = m.details || {};
  const info = matchTeamInfo(m, teams);
  const final = clubOppScore(m);
  const card = mdCard('UREDI DETALJE (ADMIN)');
  const body = card.querySelector('.md-card-body');
  body.classList.add('md-editor');

  const section = (title, hint) => {
    const box = h('div', 'md-section');
    box.appendChild(h('label', 'md-lab', title));
    if (hint) box.appendChild(h('div', 'md-hint', hint));
    body.appendChild(box);
    return box;
  };
  const sideOf = (row) => row.querySelector('.sel-side').value;

  // --- Prijateljska utakmica ---
  const friendlyBox = section('Vrsta utakmice', 'Kod prijateljske utakmice golovi, nastupi i isključenja se ne upisuju igračima u statistiku.');
  const friendlyLabel = h('label', '');
  friendlyLabel.style.cssText = 'display:flex;align-items:center;gap:8px;cursor:pointer;';
  const friendlyCb = document.createElement('input');
  friendlyCb.type = 'checkbox';
  friendlyCb.checked = !!m.friendly;
  friendlyLabel.append(friendlyCb, document.createTextNode('Prijateljska utakmica'));
  friendlyBox.appendChild(friendlyLabel);

  // --- Turnir ---
  const tournBox = section('Turnir', 'Ako je utakmica dio turnira, upiši naziv (isti naziv na svim utakmicama turnira). Golovi sa turnira se ne računaju u ukupnu statistiku igrača, ali se vide na njihovom profilu.');
  fillTournamentList(allMatches);
  const tournInput = inputEl('', 'text', m.tournament || '', 'npr. Memorijalni turnir Tuzla 2026', { list: 'tournamentList', maxlength: '80', autocomplete: 'off' });
  tournInput.style.width = '100%';
  tournBox.appendChild(tournInput);

  // --- Poluvrijeme ---
  const halfBox = section('Golovi u 1. poluvremenu');
  const halfRow = h('div', 'md-row');
  const halfClub = inputEl('in-small', 'number', d.halfClub, '', { min: 0 });
  const halfOpp = inputEl('in-small', 'number', d.halfOpp, '', { min: 0 });
  halfRow.append(h('span', 'md-empty', info.club.name + ':'), halfClub, h('span', 'md-empty', info.opp.name + ':'), halfOpp);
  halfBox.appendChild(halfRow);

  // --- Timeouti ---
  const toBox = section('Iskorišteni timeouti');
  const toRow = h('div', 'md-row');
  const toClub = timeoutSelect(d.timeoutsClub);
  const toOpp = timeoutSelect(d.timeoutsOpp);
  toRow.append(h('span', 'md-empty', info.club.name + ':'), toClub, h('span', 'md-empty', info.opp.name + ':'), toOpp);
  toBox.appendChild(toRow);

  // --- Dvorana ---
  const venueBox = section('Dvorana / mjesto (opcionalno)');
  const venue = inputEl('in-name', 'text', d.venue || '', 'npr. SKC Banovići, Banovići', { maxlength: 80 });
  venue.style.width = '100%';
  venueBox.appendChild(venue);

  // --- Spisak igrača ---
  const rosterSection = section('Spisak igrača za ovu utakmicu', 'Upiši igrače jednom. Ispod ih samo biraš kao strijelce i isključenja.');
  const rosterBox = document.createElement('div');
  rosterSection.appendChild(rosterBox);

  const getRoster = () => [...rosterBox.querySelectorAll('.md-row')]
    .map(row => ({
      rid: row.dataset.rid,
      side: sideOf(row),
      number: row.querySelector('.in-number').value.trim(),
      name: row.querySelector('.in-pname').value.trim()
    }))
    .filter(p => p.name || p.number);

  const scorerBox = document.createElement('div');
  const suspBox = document.createElement('div');
  const sumNote = h('div', 'md-sum');

  let updateSum = () => {};
  const refreshPlayerSelects = () => {
    [...scorerBox.querySelectorAll('.md-row'), ...suspBox.querySelectorAll('.md-row')].forEach(row => {
      fillPlayerSelect(row.querySelector('.sel-player'), sideOf(row), getRoster);
    });
    updateSum();
  };

  let ridCounter = 0;
  const addRosterRow = (data = {}) => {
    const row = h('div', 'md-row');
    row.dataset.rid = 'r' + (++ridCounter);
    const sel = sideSelect(info, data.side);
    sel.classList.add('sel-side');
    const num = inputEl('in-num in-number', 'text', data.number, 'br.', { maxlength: 4 });
    const name = inputEl('in-name in-pname', 'text', data.name, 'Ime i prezime', { maxlength: 60 });
    const remove = h('button', 'btn secondary small', '×');
    remove.type = 'button';
    [sel, num, name].forEach(el => el.addEventListener('change', refreshPlayerSelects));
    [num, name].forEach(el => el.addEventListener('input', refreshPlayerSelects));
    remove.addEventListener('click', () => { row.remove(); refreshPlayerSelects(); });
    row.append(sel, num, name, remove);
    rosterBox.appendChild(row);
  };
  (Array.isArray(d.roster) && d.roster.length ? d.roster : [{}]).forEach(addRosterRow);

  const rosterBtns = h('div', 'md-btns');
  const addPlayer = h('button', 'btn secondary small', '+ Dodaj igrača');
  addPlayer.type = 'button';
  addPlayer.addEventListener('click', () => addRosterRow());
  const copyRoster = h('button', 'btn secondary small', 'Učitaj spisak sa prethodne utakmice');
  copyRoster.type = 'button';
  copyRoster.addEventListener('click', () => {
    const others = (allMatches || [])
      .filter(x => x.id !== m.id && x.details && Array.isArray(x.details.roster) && x.details.roster.some(p => p.side === 'club'))
      .sort((a, b) => new Date(b.datetime) - new Date(a.datetime));
    if (!others.length) return alert('Nijedna druga utakmica još nema spisak igrača.');
    const have = new Set(getRoster().filter(p => p.side === 'club').map(playerKey));
    let added = 0;
    others[0].details.roster.filter(p => p.side === 'club').forEach(p => {
      if (!have.has(playerKey(p))) { addRosterRow(p); added++; }
    });
    // prazan početni red više nije potreban
    [...rosterBox.querySelectorAll('.md-row')].forEach(row => {
      if (!row.querySelector('.in-number').value.trim() && !row.querySelector('.in-pname').value.trim()) row.remove();
    });
    refreshPlayerSelects();
    if (!added) alert('Svi igrači sa prethodne utakmice su već na spisku.');
  });
  rosterBtns.append(addPlayer, copyRoster);
  rosterSection.appendChild(rosterBtns);

  // --- Preset po generaciji ---
  const presetBox = h('div', 'md-section');
  presetBox.appendChild(h('label', 'md-lab', 'Preset generacije'));
  presetBox.appendChild(h('div', 'md-hint', 'Dodaj igrače cijele generacije na spisak, ili trenutni spisak (naše ekipe) spremi kao preset te generacije.'));
  const presetRow = h('div', 'md-btns');
  const genSel = document.createElement('select');
  genSel.className = 'pl-filter';
  const refreshPresetOptions = () => {
    const keep = genSel.value;
    genSel.innerHTML = '';
    PLAYER_GENERATIONS.forEach(g => {
      const o = h('option', '', `${g} (${generationPreset(g, metaMap, allMatches).length})`);
      o.value = g;
      genSel.appendChild(o);
    });
    if (keep) genSel.value = keep;
  };
  refreshPresetOptions();

  const addGen = h('button', 'btn secondary small', 'Dodaj generaciju');
  addGen.type = 'button';
  addGen.addEventListener('click', () => {
    const gen = genSel.value;
    const preset = generationPreset(gen, metaMap, allMatches);
    if (!preset.length) return alert('Preset za generaciju ' + gen + ' je prazan. Složi spisak pa klikni "Spremi kao preset".');
    const have = new Set(getRoster().filter(p => p.side === 'club').map(p => nameKey(p.name)));
    let added = 0;
    preset.forEach(p => { if (!have.has(nameKey(p.name))) { addRosterRow(p); added++; } });
    [...rosterBox.querySelectorAll('.md-row')].forEach(row => {
      if (!row.querySelector('.in-number').value.trim() && !row.querySelector('.in-pname').value.trim()) row.remove();
    });
    refreshPlayerSelects();
    if (!added) alert('Svi igrači generacije ' + gen + ' su već na spisku.');
  });

  const savePreset = h('button', 'btn secondary small', 'Spremi kao preset');
  savePreset.type = 'button';
  savePreset.addEventListener('click', async () => {
    const gen = genSel.value;
    const players = getRoster().filter(p => p.side === 'club' && p.name);
    if (!players.length) return alert('Na spisku nema igrača naše ekipe.');
    if (!confirm(`Spremiti ${players.length} igrača kao preset za generaciju ${gen}?\nIgrači koji su sada u tom presetu, a nisu na spisku, bit će uklonjeni iz njega.`)) return;
    savePreset.disabled = true;
    try {
      await withLoader(() => saveGenerationPreset(gen, players, metaMap), 'Spremanje preseta...');
      refreshPresetOptions();
      alert('Preset za generaciju ' + gen + ' je spremljen.');
    } catch (err) {
      alert('Preset nije spremljen: ' + err.message);
    } finally {
      savePreset.disabled = false;
    }
  });

  presetRow.append(genSel, addGen, savePreset);
  presetBox.appendChild(presetRow);
  rosterSection.appendChild(presetBox);

  // --- Strijelci ---
  const scorerSection = section('Strijelci');
  scorerSection.appendChild(scorerBox);

  updateSum = () => {
    const sums = { club: 0, opp: 0 };
    scorerBox.querySelectorAll('.md-row').forEach(row => {
      if (!row.querySelector('.sel-player').value) return;
      sums[sideOf(row)] += parseInt(row.querySelector('.in-goals').value, 10) || 0;
    });
    sumNote.textContent = `Zbir golova strijelaca: ${info.club.name} ${sums.club}/${final.club} · ${info.opp.name} ${sums.opp}/${final.opp}`;
    sumNote.classList.toggle('bad', sums.club !== final.club || sums.opp !== final.opp);
  };

  const addScorerRow = (data = {}) => {
    const row = h('div', 'md-row');
    const side = sideSelect(info, data.side);
    side.classList.add('sel-side');
    const player = document.createElement('select');
    player.className = 'sel-player';
    const goals = inputEl('in-small in-goals', 'number', data.goals || 1, 'golovi', { min: 1, max: 99 });
    const remove = h('button', 'btn secondary small', '×');
    remove.type = 'button';
    side.addEventListener('change', () => { fillPlayerSelect(player, side.value, getRoster); updateSum(); });
    goals.addEventListener('input', updateSum);
    player.addEventListener('change', updateSum);
    remove.addEventListener('click', () => { row.remove(); updateSum(); });
    row.append(side, player, goals, remove);
    scorerBox.appendChild(row);
    fillPlayerSelect(player, side.value, getRoster, data.name || data.number ? data : null);
    updateSum();
  };
  (Array.isArray(d.scorers) && d.scorers.length ? d.scorers : [{}]).forEach(addScorerRow);

  const addScorer = h('button', 'btn secondary small', '+ Dodaj strijelca');
  addScorer.type = 'button';
  addScorer.addEventListener('click', () => addScorerRow());
  const scorerBtns = h('div', 'md-btns');
  scorerBtns.appendChild(addScorer);
  scorerSection.append(scorerBtns, sumNote);

  // --- Isključenja ---
  const suspSection = section('Isključenja');
  suspSection.appendChild(suspBox);

  const addSuspRow = (data = {}) => {
    const row = h('div', 'md-row');
    const side = sideSelect(info, data.side);
    side.classList.add('sel-side');
    const player = document.createElement('select');
    player.className = 'sel-player';
    const red = document.createElement('input');
    red.type = 'checkbox';
    red.className = 'in-red';
    red.checked = !!data.red;
    const redLabel = h('label', 'md-check');
    redLabel.append(red, document.createTextNode('Crveni'));
    const remove = h('button', 'btn secondary small', '×');
    remove.type = 'button';
    side.addEventListener('change', () => fillPlayerSelect(player, side.value, getRoster));
    remove.addEventListener('click', () => row.remove());
    row.append(
      side,
      player,
      inputEl('in-small in-count', 'number', data.count != null ? data.count : 1, '2 min', { min: 0, max: 9 }),
      h('span', 'md-empty', '× 2 min'),
      redLabel,
      remove
    );
    suspBox.appendChild(row);
    fillPlayerSelect(player, side.value, getRoster, data.name || data.number ? data : null);
  };
  (Array.isArray(d.suspensions) ? d.suspensions : []).forEach(addSuspRow);

  const addSusp = h('button', 'btn secondary small', '+ Dodaj isključenje');
  addSusp.type = 'button';
  addSusp.addEventListener('click', () => addSuspRow());
  const suspBtns = h('div', 'md-btns');
  suspBtns.appendChild(addSusp);
  suspSection.appendChild(suspBtns);

  // --- Spremanje ---
  const actions = h('div', 'md-actions');
  const save = h('button', 'btn', 'Spremi detalje');
  save.type = 'button';
  actions.appendChild(save);
  body.appendChild(actions);

  save.addEventListener('click', async () => {
    const hc = intOrNull(halfClub.value);
    const ho = intOrNull(halfOpp.value);
    if ((hc == null) !== (ho == null)) return alert('Unesite golove u 1. poluvremenu za oba tima (ili ostavite oba prazna).');
    if (hc != null && (hc > final.club || ho > final.opp)) return alert('Golovi u 1. poluvremenu ne mogu biti veći od konačnog rezultata.');

    const playerOf = (row) => {
      const opt = row.querySelector('.sel-player').selectedOptions[0];
      return opt && opt.value ? { number: opt.dataset.number || '', name: opt.dataset.name || '' } : null;
    };

    const scorers = [];
    scorerBox.querySelectorAll('.md-row').forEach(row => {
      const player = playerOf(row);
      const goals = parseInt(row.querySelector('.in-goals').value, 10) || 0;
      if (player && goals > 0) scorers.push({ side: sideOf(row), ...player, goals });
    });

    const suspensions = [];
    suspBox.querySelectorAll('.md-row').forEach(row => {
      const player = playerOf(row);
      if (player) {
        suspensions.push({
          side: sideOf(row),
          ...player,
          count: parseInt(row.querySelector('.in-count').value, 10) || 0,
          red: row.querySelector('.in-red').checked
        });
      }
    });

    const details = {
      venue: venue.value.trim(),
      halfClub: hc,
      halfOpp: ho,
      timeoutsClub: parseInt(toClub.value, 10) || 0,
      timeoutsOpp: parseInt(toOpp.value, 10) || 0,
      roster: getRoster().map(({ rid, ...p }) => p),
      scorers,
      suspensions,
      events: Array.isArray(d.events) ? d.events : []
    };

    save.disabled = true;
    const ok = await upsertMatch({ ...m, friendly: friendlyCb.checked, tournament: tournInput.value.trim(), details });
    save.disabled = false;
    if (ok) renderMatchDetail();
  });

  return card;
}

function buildRosterCard(m, d, info, sides) {
  const roster = (Array.isArray(d.roster) ? d.roster : [])
    .slice()
    .sort((a, b) => (parseInt(a.number, 10) || 999) - (parseInt(b.number, 10) || 999));
  if (!roster.length) return null;
  const card = mdCard('SPISAK IGRAČA');
  card.querySelector('.md-card-body').appendChild(
    buildPlayerColumns(m, info, sides, roster, () => {}, 'Nema igrača na spisku.')
  );
  return card;
}

// ---------------------------------------------------------------------------
// Tok utakmice (događaji po minutama)
// ---------------------------------------------------------------------------
const EVENT_TYPES = {
  goal:    { label: 'GOL',          cls: 'goal',    hasPlayer: true,  scores: true },
  goal7:   { label: '7m GOL',       cls: 'goal7',   hasPlayer: true,  scores: true },
  miss7:   { label: '7m PROMAŠAJ',  cls: 'miss7',   hasPlayer: true,  scores: false },
  yellow:  { label: 'OPOMENA',      cls: 'yellow',  hasPlayer: true,  scores: false },
  susp:    { label: 'ISKLJUČENJE',  cls: 'susp',    hasPlayer: true,  scores: false },
  red:     { label: 'CRVENI',       cls: 'red',     hasPlayer: true,  scores: false },
  timeout: { label: 'TIME-OUT',     cls: 'timeout', hasPlayer: false, scores: false }
};

const EVENT_OPTIONS = [
  ['goal', 'Gol'], ['goal7', '7m gol (penal)'], ['miss7', '7m promašaj'],
  ['yellow', 'Opomena'], ['susp', 'Isključenje (2 min)'], ['red', 'Crveni karton'], ['timeout', 'Time-out']
];

// Trajanje jednog poluvremena po generaciji (minute)
const HALF_LENGTH_BY_YEAR = { '2010': 25, '2012': 20, '2014': 15 };
const DEFAULT_HALF_LENGTH = 30;

function halfLength(m) {
  const year = String((m && m.generation) || '').slice(0, 4);
  return HALF_LENGTH_BY_YEAR[year] || DEFAULT_HALF_LENGTH;
}

// Poluvrijeme događaja: novi zapisi imaju "half"; stari se određuju po minuti
function evHalf(ev, m) {
  if (ev.type === 'half2') return 2;
  if (ev.half === 1 || ev.half === 2) return ev.half;
  return ev.minute <= halfLength(m) ? 1 : 2;
}

function sortedEvents(d, m) {
  return (Array.isArray(d.events) ? d.events : [])
    .map((e, i) => ({ e, i, h: evHalf(e, m) }))
    .sort((a, b) => (a.h - b.h)
      || ((a.e.type === 'half2' ? -1 : a.e.minute) - (b.e.type === 'half2' ? -1 : b.e.minute))
      || (a.i - b.i))
    .map(x => x.e);
}

function buildTimelineCard(m, d, info, sides) {
  const card = mdCard('TOK UTAKMICE');
  const body = card.querySelector('.md-card-body');
  const events = sortedEvents(d, m);
  if (!events.length) {
    body.appendChild(h('div', 'md-empty', 'Tok utakmice još nije unesen.'));
    return card;
  }

  const score = { club: 0, opp: 0 };
  const suspCount = new Map();
  const timeoutCount = { club: 0, opp: 0 };
  const list = h('div', 'tl-list');
  let lastHalf = 0;

  events.forEach(ev => {
    if (ev.type === 'half2') {
      if (lastHalf === 0) list.appendChild(h('div', 'tl-half', '1. POLUVRIJEME'));
      lastHalf = 2;
      list.appendChild(h('div', 'tl-half', '2. POLUVRIJEME'));
      return;
    }
    const type = EVENT_TYPES[ev.type];
    if (!type) return;
    const half = evHalf(ev, m);
    if (half !== lastHalf) {
      lastHalf = half;
      list.appendChild(h('div', 'tl-half', half === 1 ? '1. POLUVRIJEME' : '2. POLUVRIJEME'));
    }

    let badgeText = type.label;
    if (type.scores) score[ev.side]++;
    if (ev.type === 'susp') {
      const k = ev.side + '|' + nameKey(ev.name || ev.number);
      const n = (suspCount.get(k) || 0) + 1;
      suspCount.set(k, n);
      badgeText += ' ' + n;
    }
    if (ev.type === 'timeout') {
      timeoutCount[ev.side]++;
      badgeText += ' ' + timeoutCount[ev.side];
    }

    // lijevo = domaćin, desno = gost (boja ostaje vezana za ekipu)
    const row = h('div', 'tl-row ' + (ev.side === 'club' ? 'club' : 'opp') + (ev.side === sides.home ? ' left' : ' right'));
    const minute = h('span', 'tl-min', `${ev.minute}'`);
    const badge = h('span', 'tl-badge ' + type.cls, badgeText);

    const who = h('span', 'tl-who');
    if (type.hasPlayer) {
      who.appendChild(h('span', 'tl-name', ev.name || (ev.number ? '#' + ev.number : '—')));
      if (ev.number) who.appendChild(h('span', 'tl-num', ` (${ev.number})`));
    } else {
      who.appendChild(h('span', 'tl-name muted', '—'));
    }

    const parts = [minute, badge];
    if (type.scores) {
      const homeKey = sides.home;
      const awayKey = sides.away;
      parts.push(h('span', 'tl-score', `${score[homeKey]}:${score[awayKey]}`));
    }
    parts.push(who);
    if (ev.side !== sides.home) parts.reverse();
    row.append(...parts);
    list.appendChild(row);
  });

  body.appendChild(list);
  return card;
}

function buildEventsEditor(m, teams, d, onSaved) {
  const info = matchTeamInfo(m, teams);
  const card = mdCard('UREDI TOK UTAKMICE (ADMIN)');
  const body = card.querySelector('.md-card-body');
  body.classList.add('md-editor');

  const roster = (Array.isArray(d.roster) ? d.roster : []).map((p, i) => ({ ...p, rid: 'r' + i }));
  const getRoster = () => roster;

  body.appendChild(h('div', 'md-hint', roster.length
    ? `Dodaj događaje po minutama. Kad počne 2. poluvrijeme klikni "Početak 2. poluvremena" i minute upisuješ ponovo od 0. Igrača biraš sa spiska igrača ove utakmice.`
    : 'Prvo upiši spisak igrača u tabu DETALJI (Uredi detalje), pa onda biraj igrače ovdje. Time-out ne traži igrača.'));

  const box = document.createElement('div');
  body.appendChild(box);

  const syncRow = (row) => {
    const type = EVENT_TYPES[row.querySelector('.sel-type').value];
    row.querySelector('.sel-player').style.display = type && type.hasPlayer ? '' : 'none';
  };

  const addRow = (data = {}, before = null) => {
    const row = h('div', 'md-row tl-edit-row');
    row.dataset.id = data.id || ('e' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5));

    const minute = inputEl('in-small in-minute', 'number', data.minute != null ? data.minute : '', "min", { min: 0, max: 90 });
    const side = sideSelect(info, data.side);
    side.classList.add('sel-side');
    const type = document.createElement('select');
    type.className = 'sel-type';
    EVENT_OPTIONS.forEach(([val, label]) => { const o = h('option', '', label); o.value = val; type.appendChild(o); });
    type.value = EVENT_TYPES[data.type] ? data.type : 'goal';
    const player = document.createElement('select');
    player.className = 'sel-player';
    const remove = h('button', 'btn secondary small', '×');
    remove.type = 'button';

    side.addEventListener('change', () => fillPlayerSelect(player, side.value, getRoster));
    type.addEventListener('change', () => syncRow(row));
    remove.addEventListener('click', () => row.remove());

    row.append(minute, side, type, player, remove);
    if (before) box.insertBefore(row, before); else box.appendChild(row);
    fillPlayerSelect(player, side.value, getRoster, data.name || data.number ? data : null);
    syncRow(row);
  };

  // Razdjelnik "2. POLUVRIJEME": svi događaji ispod njega su u 2. poluvremenu
  let marker = null;
  const syncMarkerUi = () => {
    startHalf2.style.display = marker ? 'none' : '';
    addFirst.style.display = marker ? '' : 'none';
    add.textContent = marker ? '+ Dodaj događaj (2. poluvrijeme)' : '+ Dodaj događaj';
  };
  const addMarker = (data = {}) => {
    if (marker) return;
    const row = h('div', 'md-row tl-half-row');
    row.dataset.id = data.id || ('e' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5));
    const label = h('span', 'tl-half-label', '2. POLUVRIJEME počinje ovdje (minute opet od 0)');
    const remove = h('button', 'btn secondary small', '×');
    remove.type = 'button';
    remove.addEventListener('click', () => { row.remove(); marker = null; syncMarkerUi(); });
    row.append(label, remove);
    box.appendChild(row);
    marker = row;
    syncMarkerUi();
  };


  const lastMinuteIn = (rows) => {
    const last = rows.length ? parseInt(rows[rows.length - 1].querySelector('.in-minute').value, 10) : NaN;
    return Number.isNaN(last) ? '' : last;
  };
  const btns = h('div', 'md-btns');
  const addFirst = h('button', 'btn secondary small', '+ Dodaj događaj (1. poluvrijeme)');
  addFirst.type = 'button';
  addFirst.addEventListener('click', () => {
    const rows = [...box.querySelectorAll('.tl-edit-row')];
    const firstHalf = marker ? rows.filter(r => r.compareDocumentPosition(marker) & Node.DOCUMENT_POSITION_FOLLOWING) : rows;
    addRow({ minute: lastMinuteIn(firstHalf) }, marker);
  });
  const add = h('button', 'btn secondary small', '+ Dodaj događaj');
  add.type = 'button';
  add.addEventListener('click', () => {
    const rows = [...box.querySelectorAll('.tl-edit-row')];
    const current = marker ? rows.filter(r => marker.compareDocumentPosition(r) & Node.DOCUMENT_POSITION_FOLLOWING) : rows;
    addRow({ minute: current.length ? lastMinuteIn(current) : (marker ? 0 : '') });
  });
  const startHalf2 = h('button', 'btn small', 'Početak 2. poluvremena');
  startHalf2.type = 'button';
  startHalf2.addEventListener('click', () => addMarker());
  btns.append(addFirst, add, startHalf2);
  body.appendChild(btns);

  let loadedHalf2 = false;
  sortedEvents(d, m).forEach(ev => {
    if (ev.type === 'half2') { addMarker(ev); loadedHalf2 = true; return; }
    if (!loadedHalf2 && evHalf(ev, m) === 2) { addMarker(); loadedHalf2 = true; }
    addRow(ev);
  });
  syncMarkerUi();

  const actions = h('div', 'md-actions');
  const save = h('button', 'btn', 'Spremi tok utakmice');
  save.type = 'button';
  actions.appendChild(save);
  body.appendChild(actions);

  save.addEventListener('click', async () => {
    const events = [];
    let curHalf = 1;
    for (const row of box.querySelectorAll('.tl-edit-row, .tl-half-row')) {
      if (row.classList.contains('tl-half-row')) {
        curHalf = 2;
        events.push({ id: row.dataset.id, minute: 0, half: 2, side: 'club', type: 'half2', number: '', name: '' });
        continue;
      }
      const minute = parseInt(row.querySelector('.in-minute').value, 10);
      const typeKey = row.querySelector('.sel-type').value;
      const type = EVENT_TYPES[typeKey];
      const opt = row.querySelector('.sel-player').selectedOptions[0];
      const hasPlayer = !!(opt && opt.value);
      if (Number.isNaN(minute)) return alert('Svaki događaj mora imati minutu (0–90).');
      if (type.hasPlayer && !hasPlayer) return alert('Izaberi igrača za događaj: ' + type.label + ' (' + minute + "').");
      events.push({
        id: row.dataset.id,
        minute,
        half: curHalf,
        side: row.querySelector('.sel-side').value,
        type: typeKey,
        number: type.hasPlayer ? (opt.dataset.number || '') : '',
        name: type.hasPlayer ? (opt.dataset.name || '') : ''
      });
    }
    save.disabled = true;
    const ok = await upsertMatch({ ...m, details: { ...d, events } });
    save.disabled = false;
    if (ok) onSaved();
  });

  return card;
}

// ---------------------------------------------------------------------------
// Statistika utakmice (time-outi + tabela igrača po ekipama)
// ---------------------------------------------------------------------------
function matchPlayerStats(m, d) {
  const out = { club: new Map(), opp: new Map() };
  const keyOf = (p) => nameKey(p.name) || (p.number ? '#' + p.number : '');
  const ensure = (side, p) => {
    const map = out[side];
    let key = keyOf(p);
    if (!key) return null;
    if (!map.has(key) && p.number) {
      // isti broj, drugačije ime (npr. ispravljen tipfeler) -> isti igrač
      for (const [k, rec] of map) if (rec.number && String(rec.number) === String(p.number) && !rec.fromEvent) { key = k; break; }
    }
    if (!map.has(key)) map.set(key, { name: p.name || '', number: p.number || '', goals: 0, yellow: 0, susp: 0, red: 0, fromEvent: true });
    return map.get(key);
  };

  (Array.isArray(d.roster) ? d.roster : []).forEach(p => {
    const rec = ensure(p.side === 'opp' ? 'opp' : 'club', p);
    if (rec) rec.fromEvent = false;
  });

  const events = Array.isArray(d.events) ? d.events : [];
  if (events.length) {
    // tok utakmice je izvor istine kad postoji
    events.forEach(ev => {
      const t = EVENT_TYPES[ev.type];
      if (!t || !t.hasPlayer) return;
      const rec = ensure(ev.side, ev);
      if (!rec) return;
      if (ev.type === 'goal' || ev.type === 'goal7') rec.goals++;
      else if (ev.type === 'yellow') rec.yellow++;
      else if (ev.type === 'susp') rec.susp++;
      else if (ev.type === 'red') rec.red++;
    });
  } else {
    (Array.isArray(d.scorers) ? d.scorers : []).forEach(e => {
      const rec = ensure(e.side, e);
      if (rec) rec.goals += Number(e.goals) || 0;
    });
    (Array.isArray(d.suspensions) ? d.suspensions : []).forEach(e => {
      const rec = ensure(e.side, e);
      if (!rec) return;
      rec.susp += Number(e.count) || 0;
      if (e.red) rec.red += 1;
    });
  }

  const sortFn = (a, b) => (parseInt(a.number, 10) || 999) - (parseInt(b.number, 10) || 999) || a.name.localeCompare(b.name, 'bs');
  return { club: [...out.club.values()].sort(sortFn), opp: [...out.opp.values()].sort(sortFn) };
}

function buildTimeoutsCard(m, d, info, sides) {
  const card = mdCard('TIME-OUTI PO EKIPAMA');
  const body = card.querySelector('.md-card-body');
  const events = sortedEvents(d, m).filter(e => e.type === 'timeout');
  const wrap = h('div', 'st-to-wrap');

  [sides.home, sides.away].forEach(key => {
    const col = h('div', 'st-to-col');
    col.appendChild(h('div', 'st-to-team ' + key, info[key].name));
    let list = events.filter(e => e.side === key);
    if (!list.length) {
      const n = Number(key === 'club' ? d.timeoutsClub : d.timeoutsOpp) || 0;
      list = Array.from({ length: n }, () => null);
    }
    if (!list.length) col.appendChild(h('div', 'md-empty', 'Nije uzet time-out.'));
    list.forEach((e, i) => {
      const row = h('div', 'st-to-row');
      row.appendChild(h('strong', '', 'TO' + (i + 1)));
      if (e) row.appendChild(h('span', '', `${evHalf(e, m)}. P · ${e.minute}'`));
      col.appendChild(row);
    });
    wrap.appendChild(col);
  });
  body.appendChild(wrap);
  return card;
}

// Stilovi taba STATISTIKA (ubacuju se iz skripte, ne ovise o style.css)
(function injectStatsStyles() {
  if (document.getElementById('stats-tab-styles')) return;
  const st = document.createElement('style');
  st.id = 'stats-tab-styles';
  st.textContent = `
.md-panel .st-to-wrap{display:grid;grid-template-columns:1fr 1fr;gap:18px}
.md-panel .st-to-team{font-size:12px;font-weight:800;letter-spacing:.06em;text-transform:uppercase;margin:0 0 6px}
.md-panel .st-to-team.club{color:var(--accent)}
.md-panel .st-to-team.opp{color:#60a5fa}
.md-panel .st-to-row{display:flex;justify-content:space-between;align-items:center;gap:10px;min-height:36px;padding:0 2px;border-bottom:1px solid var(--line);font-size:13px}
.md-panel .st-to-row:last-child{border-bottom:none}
.md-panel .st-to-row strong{font-weight:800;color:var(--text)}
.md-panel .st-to-row span{color:var(--muted);font-size:12px;white-space:nowrap}
.md-panel .st-grid{display:grid;grid-template-columns:1fr 1fr;gap:14px;align-items:start}
.md-panel .st-grid .md-card{margin-bottom:0}
.md-panel .st-grid .md-card-body{padding:0}
.md-panel .st-grid .md-card-title.opp{color:#60a5fa;background:linear-gradient(90deg,rgba(96,165,250,0.18),transparent)}
.md-panel .st-scroll{overflow-x:auto}
.md-panel .st-table{width:100%;border-collapse:collapse;font-size:13px;font-variant-numeric:tabular-nums}
.md-panel .st-table th{height:34px;padding:0 8px;font-size:10px;font-weight:800;letter-spacing:.08em;color:var(--muted);text-align:center;white-space:nowrap;border-bottom:1px solid var(--line);background:rgba(255,255,255,0.02)}
.md-panel .st-table td{height:36px;padding:0 8px;text-align:center;border-bottom:1px solid var(--line);vertical-align:middle}
.md-panel .st-table tbody tr:last-child td{border-bottom:none}
.md-panel .st-table th:first-child,.md-panel .st-table td.num{width:42px;padding-left:14px;text-align:left;color:var(--muted);font-weight:600}
.md-panel .st-table th.left,.md-panel .st-table td.left{text-align:left}
.md-panel .st-table td.pname{font-weight:700;color:var(--text);white-space:nowrap}
.md-panel .st-table td.val{font-weight:800;color:var(--text)}
.md-panel .st-table td.val.zero{color:var(--muted);opacity:.4;font-weight:400}
.md-panel .st-table td.yellow{color:#facc15}
.md-panel .st-table td.susp{color:#fdba74}
.md-panel .st-table td.red{color:#fca5a5}
.md-panel .st-table tr.clickable{cursor:pointer;transition:background .15s ease}
.md-panel .st-table tr.clickable:hover,.md-panel .st-table tr.clickable:focus-visible{background:rgba(74,222,128,0.09);outline:none}
.md-panel .st-table tr.clickable:hover td.pname,.md-panel .st-table tr.clickable:focus-visible td.pname{color:var(--accent-3)}
@media (max-width:760px){.md-panel .st-grid{grid-template-columns:1fr}.md-panel .st-to-wrap{gap:12px}}
`;
  document.head.appendChild(st);
})();

function buildTeamStatsCard(key, info, rows) {
  const card = mdCard(info[key].name.toUpperCase());
  card.querySelector('.md-card-title').classList.add('st-title', key);
  const body = card.querySelector('.md-card-body');
  if (!rows.length) {
    body.appendChild(h('div', 'md-empty', 'Nema igrača na spisku.'));
    return card;
  }
  const table = h('table', 'st-table');
  const head = document.createElement('tr');
  ['#', 'IGRAČ', 'GOLOVI', 'OPOMENE', 'ISKLJUČENJA'].forEach((t, i) => {
    head.appendChild(h('th', i === 1 ? 'left' : '', t));
  });
  const thead = document.createElement('thead');
  thead.appendChild(head);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  rows.forEach(r => {
    const tr = document.createElement('tr');
    if (key === 'club' && r.name) {
      tr.classList.add('clickable');
      tr.title = 'Statistika igrača';
      tr.tabIndex = 0;
      const go = () => openPlayer(nameKey(r.name));
      tr.addEventListener('click', go);
      tr.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } });
    }
    tr.appendChild(h('td', 'num', r.number || ''));
    tr.appendChild(h('td', 'left pname', r.name || '—'));
    const cell = (v, cls) => tr.appendChild(h('td', 'val' + (v ? ' ' + cls : ' zero'), String(v)));
    cell(r.goals, 'goals');
    cell(r.yellow, 'yellow');
    const suspCell = cell(r.susp, 'susp');
    // mali crveni kartonćić pored broja isključenja (po jedan za svaki crveni karton)
    for (let i = 0; i < (r.red || 0); i++) {
      const card = document.createElement('span');
      card.title = 'Crveni karton';
      card.style.cssText = 'display:inline-block;width:8px;height:11px;margin-left:6px;vertical-align:-1px;border-radius:2px;background:#ef4444;box-shadow:0 0 0 1px rgba(0,0,0,0.25)';
      suspCell.appendChild(card);
    }
    tbody.appendChild(tr);
  });
  table.appendChild(tbody);
  const scroll = h('div', 'st-scroll');
  scroll.appendChild(table);
  body.appendChild(scroll);
  return card;
}

function buildStatsPanel(m, d, info, sides) {
  const frag = document.createDocumentFragment();
  frag.appendChild(buildTimeoutsCard(m, d, info, sides));
  const stats = matchPlayerStats(m, d);
  const grid = h('div', 'st-grid');
  [sides.home, sides.away].forEach(key => grid.appendChild(buildTeamStatsCard(key, info, stats[key])));
  frag.appendChild(grid);
  return frag;
}

function buildMatchTabs(active, onChange) {
  const bar = h('div', 'md-tabs');
  [['details', 'DETALJI'], ['stats', 'STATISTIKA'], ['flow', 'TOK UTAKMICE']].forEach(([key, label]) => {
    const btn = h('button', 'md-tab' + (key === active ? ' active' : ''), label);
    btn.type = 'button';
    btn.dataset.tab = key;
    btn.addEventListener('click', () => onChange(key));
    bar.appendChild(btn);
  });
  return bar;
}

async function renderMatchDetail() {
  const body = $('matchDetailBody');
  if (!body) return;
  body.innerHTML = '';

  let items;
  let teams;
  let playersMeta;
  try {
    [items, teams, playersMeta] = await withLoader(() => Promise.all([loadMatches(), loadTeams(), loadPlayersMeta()]));
  } catch (err) {
    body.innerHTML = '';
    body.appendChild(h('div', 'md-note', 'Nije moguće učitati utakmicu. ' + err.message));
    return;
  }

  const m = items.find(x => String(x.id) === String(currentMatchId));
  body.innerHTML = '';
  if (!m) {
    body.appendChild(h('div', 'md-note', 'Utakmica nije pronađena (možda je obrisana).'));
    return;
  }

  const d = m.details || {};
  const info = matchTeamInfo(m, teams);
  const sides = matchSides(m);

  body.appendChild(buildMatchHero(m, teams));
  if (!m.played) body.appendChild(buildMatchInfo(m));

  if (m.played) {
    const panel = h('div', 'md-panel');
    const showTab = (key) => {
      currentMatchTab = key;
      tabs.querySelectorAll('.md-tab').forEach(b => b.classList.toggle('active', b.dataset.tab === key));
      panel.innerHTML = '';
      if (key === 'stats') {
        panel.appendChild(buildStatsPanel(m, d, info, sides));
        return;
      }
      if (key === 'flow') {
        panel.appendChild(buildTimelineCard(m, d, info, sides));
        if (isAdmin()) panel.appendChild(buildEventsEditor(m, teams, d, renderMatchDetail));
        return;
      }
      panel.appendChild(buildMatchInfo(m));
      const grid = h('div', 'md-grid');
      grid.appendChild(buildHalvesCard(m, d, info));
      grid.appendChild(buildScorersCard(m, d, info, sides));
      panel.appendChild(grid);
      if (isAdmin()) panel.appendChild(buildDetailsEditor(m, teams, items, playersMeta));
    };
    const tabs = buildMatchTabs(currentMatchTab, showTab);
    body.appendChild(tabs);
    body.appendChild(panel);
    showTab(currentMatchTab);
  } else {
    body.appendChild(h('div', 'md-note', 'Strijelci, timeouti i isključenja bit će dostupni nakon što se upiše rezultat utakmice.'));
  }
}

// ---------------------------------------------------------------------------
// Igrači (lista i stranica igrača)
// ---------------------------------------------------------------------------
let currentPlayerKey = null;

function nameKey(name) {
  return String(name || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function openPlayer(key) {
  currentPlayerKey = key;
  showView('player');
  window.scrollTo(0, 0);
}

// Statistika se računa iz podataka utakmica (spisak, strijelci, isključenja). Igrač se prepoznaje po imenu.
function computePlayerStats(matches, includeFriendly, includeTournament) {
  const players = new Map();

  const touch = (entry, m) => {
    const key = nameKey(entry.name);
    if (!key) return null;
    let rec = players.get(key);
    if (!rec) {
      rec = { key, name: String(entry.name).trim().replace(/\s+/g, ' '), number: '', latest: 0, games: new Map() };
      players.set(key, rec);
    }
    const ts = new Date(m.datetime).getTime() || 0;
    if (ts >= rec.latest) {
      rec.latest = ts;
      rec.name = String(entry.name).trim().replace(/\s+/g, ' ');
      if (entry.number) rec.number = entry.number;
    }
    let game = rec.games.get(m.id);
    if (!game) {
      game = { match: m, goals: 0, susp: 0, red: 0, tournament: !!m.tournament };
      rec.games.set(m.id, game);
    }
    return game;
  };

  // Prijateljske utakmice se ne računaju u statistiku igrača (kao da se nisu ni igrale).
  // Turnirske utakmice ulaze u games (vidljive na profilu), ali se u ukupne brojeve (utakmice, golovi...)
  // računaju samo kad je includeTournament = true.
  (matches || []).filter(m => m.played && m.details && (includeFriendly || !m.friendly || m.tournament)).forEach(m => {
    const d = m.details;
    const clubOnly = (list) => (Array.isArray(list) ? list : []).filter(p => p.side === 'club');
    clubOnly(d.roster).forEach(p => touch(p, m));
    clubOnly(d.scorers).forEach(p => {
      const g = touch(p, m);
      if (g) g.goals += Number(p.goals) || 0;
    });
    clubOnly(d.suspensions).forEach(p => {
      const g = touch(p, m);
      if (g) {
        g.susp += Number(p.count) || 0;
        if (p.red) g.red += 1;
      }
    });
  });

  return [...players.values()].map(rec => {
    const games = [...rec.games.values()].sort((a, b) => new Date(b.match.datetime) - new Date(a.match.datetime));
    const counted = includeTournament ? games : games.filter(g => !g.tournament);
    const goals = counted.reduce((n, g) => n + g.goals, 0);
    return {
      key: rec.key,
      name: rec.name,
      number: rec.number,
      games,
      played: counted.length,
      goals,
      avg: counted.length ? goals / counted.length : 0,
      susp: counted.reduce((n, g) => n + g.susp, 0),
      red: counted.reduce((n, g) => n + g.red, 0)
    };
  });
}

function formatAvg(n) {
  return n.toFixed(1).replace('.', ',');
}

async function loadPlayersMeta() {
  try {
    const data = await fetchJson(API_BASE + '/players');
    return data && typeof data === 'object' ? data : {};
  } catch (e) {
    return {};
  }
}

let playersData = null;
let playersGenFilter = '';

function drawPlayersList(box) {
  const { matches, meta } = playersData;
  const infoOf = (pl) => meta[pl.key] || {};
  box.innerHTML = '';

  let players = computePlayerStats(matches);
  if (!players.length) {
    box.appendChild(h('div', 'md-note', 'Još nema igrača. Igrači se pojavljuju kad admin upiše spisak igrača u detaljima odigrane utakmice.'));
    return;
  }

  // filter po generaciji
  const filterRow = h('div', 'pl-filter-row');
  filterRow.appendChild(h('span', 'pl-filter-label', 'Generacija:'));
  const select = document.createElement('select');
  select.className = 'pl-filter';
  [['', 'Sve generacije'], ...PLAYER_GENERATIONS.map(g => [g, g])].forEach(([value, label]) => {
    const option = h('option', '', label);
    option.value = value;
    select.appendChild(option);
  });
  select.value = playersGenFilter;
  select.addEventListener('change', () => {
    playersGenFilter = select.value;
    drawPlayersList(box);
  });
  filterRow.appendChild(select);
  box.appendChild(filterRow);

  if (playersGenFilter) {
    players = players.filter(pl => (infoOf(pl).generations || []).includes(playersGenFilter));
  }
  players.sort((a, b) => b.goals - a.goals || b.played - a.played || a.name.localeCompare(b.name, 'bs'));

  if (!players.length) {
    box.appendChild(h('div', 'md-note', 'Nema igrača za odabranu generaciju. Admin može dodati generaciju na stranici igrača.'));
    return;
  }

  const head = h('div', 'pl-head');
  ['#', 'Igrač', 'Utk.', 'Golovi', 'Prosjek', 'Isklj.'].forEach((label, i) => {
    head.appendChild(h('span', i === 4 ? 'pl-hide-sm' : '', label));
  });
  box.appendChild(head);

  players.forEach((pl, index) => {
    const row = h('div', 'pl-row');
    row.tabIndex = 0;
    row.setAttribute('role', 'button');
    row.addEventListener('click', () => openPlayer(pl.key));
    row.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openPlayer(pl.key); }
    });

    row.appendChild(h('span', 'pl-rank', String(index + 1)));
    const nameCell = h('span', 'pl-name-cell');
    if (pl.number) nameCell.appendChild(h('span', 'md-num', pl.number));
    const nameBox = h('span', 'pl-name-box');
    nameBox.appendChild(h('span', 'pl-name-text', pl.name));
    const positions = infoOf(pl).positions || [];
    if (positions.length) nameBox.appendChild(h('span', 'pl-sub', positions.join(' · ')));
    nameCell.appendChild(nameBox);
    row.appendChild(nameCell);
    row.appendChild(h('span', 'pl-cell', String(pl.played)));
    row.appendChild(h('span', 'pl-cell goals', String(pl.goals)));
    row.appendChild(h('span', 'pl-cell pl-hide-sm', formatAvg(pl.avg)));
    row.appendChild(h('span', 'pl-cell', String(pl.susp)));
    box.appendChild(row);
  });
}

async function renderPlayersList() {
  const box = $('playersList');
  if (!box) return;
  try {
    const [matches, meta] = await withLoader(() => Promise.all([loadMatches(), loadPlayersMeta()]));
    playersData = { matches, meta };
  } catch (err) {
    box.innerHTML = '';
    box.appendChild(h('div', 'md-note', 'Nije moguće učitati igrače. ' + err.message));
    return;
  }
  drawPlayersList(box);
}

function anonymousAvatar() {
  const span = h('span', 'pl-anon');
  span.setAttribute('aria-hidden', 'true');
  span.innerHTML = '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" fill="currentColor">'
    + '<circle cx="12" cy="8" r="4.2"/><path d="M3.5 21.5c0-4.7 3.8-8.5 8.5-8.5s8.5 3.8 8.5 8.5z"/></svg>';
  return span;
}

function buildPlayerAvatar(name, metaEntry) {
  const wrap = h('div', 'pl-avatar');
  if (metaEntry && metaEntry.hasPhoto) {
    const img = document.createElement('img');
    img.alt = name;
    img.src = API_BASE + '/players/photo?name=' + encodeURIComponent(name) + '&v=' + (metaEntry.updated || 0) + '&k=' + metaEntry.k;
    img.addEventListener('error', () => {
      wrap.innerHTML = '';
      wrap.appendChild(anonymousAvatar());
    });
    wrap.appendChild(img);
  } else {
    wrap.appendChild(anonymousAvatar());
  }
  return wrap;
}

function buildPlayerMatchRow(game) {
  const m = game.match;
  const row = h('div', 'pl-match');
  row.tabIndex = 0;
  row.setAttribute('role', 'button');
  row.addEventListener('click', () => openMatchDetail(m.id));
  row.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openMatchDetail(m.id); }
  });

  const homeName = m.location === 'home' ? CLUB_NAME : m.opponent;
  const awayName = m.location === 'home' ? m.opponent : CLUB_NAME;
  const left = document.createElement('div');
  left.appendChild(h('strong', '', `${homeName} ${m.homeScore} : ${m.awayScore} ${awayName}`));
  left.appendChild(h('div', 'match-meta', [formatDate(m.datetime), m.competition].filter(Boolean).join(' • ')));

  const right = h('div', 'pl-stats');
  const badge = matchResultBadge(m);
  if (badge) right.appendChild(badge);
  const goals = h('span', 'md-goals');
  goals.title = 'Golovi';
  goals.append(h('span', 'md-val', String(game.goals)), ballIcon());
  right.appendChild(goals);
  if (game.susp) right.appendChild(h('span', 'md-tagmini pl-susp', `${game.susp}× 2 min`));
  if (game.red) right.appendChild(h('span', 'md-tagmini', 'CRVENI'));

  row.append(left, right);
  return row;
}

// Admin: pozicije i generacije igrača
function buildPlayerProfileEditor(pl, metaEntry) {
  const card = mdCard('UREDI POZICIJE I GENERACIJE (ADMIN)');
  const body = card.querySelector('.md-card-body');
  body.classList.add('md-editor');

  const group = (title, options, selected) => {
    const box = h('div', 'md-section');
    box.appendChild(h('label', 'md-lab', title));
    const grid = h('div', 'pl-checks');
    const all = [...options, ...selected.filter(x => !options.includes(x))];
    const inputs = all.map(value => {
      const label = h('label', 'md-check pl-check');
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.value = value;
      input.checked = selected.includes(value);
      label.append(input, document.createTextNode(value));
      grid.appendChild(label);
      return input;
    });
    box.appendChild(grid);
    body.appendChild(box);
    return inputs;
  };

  const posInputs = group('Pozicije (može više)', PLAYER_POSITIONS, (metaEntry && metaEntry.positions) || []);
  const genInputs = group('Generacije (može više)', PLAYER_GENERATIONS, (metaEntry && metaEntry.generations) || []);

  const actions = h('div', 'md-actions');
  const save = h('button', 'btn', 'Spremi');
  save.type = 'button';
  actions.appendChild(save);
  body.appendChild(actions);

  save.addEventListener('click', async () => {
    save.disabled = true;
    try {
      await withLoader(() => fetchJson(API_BASE + '/players/profile', {
        method: 'POST',
        body: JSON.stringify({
          name: pl.name,
          positions: posInputs.filter(i => i.checked).map(i => i.value),
          generations: genInputs.filter(i => i.checked).map(i => i.value)
        })
      }), 'Spremanje...');
      renderPlayerPage();
    } catch (err) {
      alert('Nije spremljeno: ' + err.message);
    } finally {
      save.disabled = false;
    }
  });
  return card;
}

async function renderPlayerPage() {
  const body = $('playerBody');
  if (!body) return;
  body.innerHTML = '';

  let matches;
  let meta;
  try {
    [matches, meta] = await withLoader(() => Promise.all([loadMatches(), loadPlayersMeta()]));
  } catch (err) {
    body.appendChild(h('div', 'md-note', 'Nije moguće učitati igrača. ' + err.message));
    return;
  }

  const pl = computePlayerStats(matches).find(p => p.key === currentPlayerKey);
  if (!pl) {
    body.appendChild(h('div', 'md-note', 'Igrač nije pronađen.'));
    return;
  }
  const metaEntry = meta[pl.key];
  const hasPhoto = !!(metaEntry && metaEntry.hasPhoto);

  // Gornji dio: slika (ili anonimna ikonica) i ime
  const hero = h('div', 'md-hero pl-hero');
  hero.appendChild(buildPlayerAvatar(pl.name, metaEntry));
  hero.appendChild(h('div', 'pl-name', pl.name));
  const tags = h('div', 'md-tags');
  tags.appendChild(h('span', 'md-tag', CLUB_NAME));
  if (pl.number) tags.appendChild(h('span', 'md-tag', 'Broj ' + pl.number));
  ((metaEntry && metaEntry.positions) || []).forEach(p => tags.appendChild(h('span', 'md-tag pos', p)));
  ((metaEntry && metaEntry.generations) || []).forEach(g => tags.appendChild(h('span', 'md-tag gen', g)));
  hero.appendChild(tags);

  if (isAdmin()) {
    const controls = h('div', 'pl-controls');
    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.accept = 'image/*';
    fileInput.style.display = 'none';

    const upload = h('button', 'btn small', hasPhoto ? 'Promijeni sliku' : 'Dodaj sliku');
    upload.type = 'button';
    upload.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', async () => {
      const file = fileInput.files[0];
      if (!file) return;
      try {
        const photo = await fileToResizedDataUrl(file, 480, 'image/jpeg', 0.85);
        await withLoader(
          () => fetchJson(API_BASE + '/players/photo', { method: 'POST', body: JSON.stringify({ name: pl.name, photo }) }),
          'Spremanje slike...'
        );
        renderPlayerPage();
      } catch (err) {
        alert('Slika nije spremljena: ' + err.message);
      }
    });
    controls.append(upload, fileInput);

    if (hasPhoto) {
      const remove = h('button', 'btn secondary small', 'Ukloni sliku');
      remove.type = 'button';
      remove.addEventListener('click', async () => {
        if (!confirm('Ukloniti sliku ovog igrača?')) return;
        try {
          await withLoader(
            () => fetchJson(API_BASE + '/players/photo?name=' + encodeURIComponent(pl.name), { method: 'DELETE' }),
            'Uklanjanje slike...'
          );
          renderPlayerPage();
        } catch (err) {
          alert('Slika nije uklonjena: ' + err.message);
        }
      });
      controls.appendChild(remove);
    }
    hero.appendChild(controls);
  }
  body.appendChild(hero);

  // Statistika
  const stats = h('div', 'md-info');
  [
    ['Utakmice', String(pl.played)],
    ['Golovi', String(pl.goals)],
    ['Prosjek golova', formatAvg(pl.avg)],
    ['Isključenja', String(pl.susp) + (pl.red ? ` (+${pl.red} crveni)` : '')]
  ].forEach(([label, value]) => {
    const cell = document.createElement('div');
    cell.appendChild(h('label', '', label));
    cell.appendChild(h('strong', '', value));
    stats.appendChild(cell);
  });
  body.appendChild(stats);

  // Po generacijama: prvo najmlađa generacija, pa starije; utakmice bez generacije na kraju
  const order = [...PLAYER_GENERATIONS].reverse();
  const groups = new Map();
  pl.games.filter(game => !game.tournament).forEach(game => {
    const gen = game.match.generation || '';
    if (!groups.has(gen)) groups.set(gen, []);
    groups.get(gen).push(game);
  });
  const rank = (gen) => {
    if (!gen) return 999;
    const i = order.indexOf(gen);
    return i === -1 ? 500 : i;
  };
  [...groups.keys()].sort((a, b) => rank(a) - rank(b)).forEach(gen => {
    const games = groups.get(gen);
    const goals = games.reduce((n, g) => n + g.goals, 0);
    const susp = games.reduce((n, g) => n + g.susp, 0);
    const red = games.reduce((n, g) => n + g.red, 0);

    const card = mdCard(gen ? 'GENERACIJA ' + (STANDINGS_LABELS[gen] || gen).toUpperCase() : 'BEZ GENERACIJE');
    const cardBody = card.querySelector('.md-card-body');

    const genStats = h('div', 'md-info pl-gen-stats');
    [
      ['Utakmice', String(games.length)],
      ['Golovi', String(goals)],
      ['Prosjek golova', formatAvg(games.length ? goals / games.length : 0)],
      ['Isključenja', String(susp) + (red ? ` (+${red} crveni)` : '')]
    ].forEach(([label, value]) => {
      const cell = document.createElement('div');
      cell.appendChild(h('label', '', label));
      cell.appendChild(h('strong', '', value));
      genStats.appendChild(cell);
    });
    cardBody.appendChild(genStats);

    games.forEach(game => cardBody.appendChild(buildPlayerMatchRow(game)));
    body.appendChild(card);
  });

  // Turniri: posebna kartica po turniru (golovi se ovdje vide, ali se ne računaju u ukupnu statistiku)
  const tourneys = new Map();
  pl.games.filter(game => game.tournament).forEach(game => {
    const key = game.match.tournament + '||' + (game.match.generation || '');
    if (!tourneys.has(key)) tourneys.set(key, { name: game.match.tournament, gen: game.match.generation || '', games: [] });
    tourneys.get(key).games.push(game);
  });
  const lastTs = (t) => Math.max(...t.games.map(g => new Date(g.match.datetime).getTime() || 0));
  [...tourneys.values()].sort((a, b) => lastTs(b) - lastTs(a)).forEach(t => {
    const goals = t.games.reduce((n, g) => n + g.goals, 0);
    const susp = t.games.reduce((n, g) => n + g.susp, 0);
    const red = t.games.reduce((n, g) => n + g.red, 0);

    const card = mdCard('TURNIR: ' + t.name.toUpperCase() + (t.gen ? ' • ' + (STANDINGS_LABELS[t.gen] || t.gen) : ''));
    card.classList.add('tournament');
    const cardBody = card.querySelector('.md-card-body');
    cardBody.appendChild(h('div', 'md-hint', 'Golovi sa turnira se ne računaju u ukupnu statistiku igrača.'));

    const tStats = h('div', 'md-info pl-gen-stats');
    [
      ['Utakmice', String(t.games.length)],
      ['Golovi', String(goals)],
      ['Prosjek golova', formatAvg(t.games.length ? goals / t.games.length : 0)],
      ['Isključenja', String(susp) + (red ? ` (+${red} crveni)` : '')]
    ].forEach(([label, value]) => {
      const cell = document.createElement('div');
      cell.appendChild(h('label', '', label));
      cell.appendChild(h('strong', '', value));
      tStats.appendChild(cell);
    });
    cardBody.appendChild(tStats);

    t.games.forEach(game => cardBody.appendChild(buildPlayerMatchRow(game)));
    body.appendChild(card);
  });
  if (isAdmin()) body.appendChild(buildPlayerProfileEditor(pl, metaEntry));
}

// ---------------------------------------------------------------------------
// Pokretanje
// ---------------------------------------------------------------------------
document.addEventListener('DOMContentLoaded', () => {
  // Prijava / registracija
  if ($('loginTabBtn')) $('loginTabBtn').addEventListener('click', () => setAuthMode('login'));
  if ($('signupTabBtn')) $('signupTabBtn').addEventListener('click', () => setAuthMode('signup'));

  if ($('guestBtn')) $('guestBtn').addEventListener('click', enterAsGuest);
  if ($('continueBtn')) $('continueBtn').addEventListener('click', continueAsRemembered);
  if ($('otherAccountBtn')) $('otherAccountBtn').addEventListener('click', () => showAuthForm(''));
  if ($('forgetBtn')) $('forgetBtn').addEventListener('click', () => { forgetUser(); showAuthStart(); });

  const authForm = $('authForm');
  if (authForm) {
    authForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const username = $('authName').value.trim();
      const password = $('authPass').value.trim();
      if (!username || !password) return setAuthHint('Unesite ime i lozinku.', true);

      const submitBtn = $('authSubmitBtn');
      if (submitBtn) submitBtn.disabled = true;
      setAuthHint('', false);
      showLoader(true, 'Povezivanje sa serverom...');
      try {
        if (authMode === 'signup') {
          await fetchJson(API_BASE + '/auth/register', {
            method: 'POST',
            body: JSON.stringify({ username, password })
          });
        }
        const res = await fetchJson(API_BASE + '/auth/login', {
          method: 'POST',
          body: JSON.stringify({ username, password })
        });
        if (!res.ok || !res.user) throw new Error('Prijava nije uspjela.');
        authForm.reset();
        setToken(res.token);
        await onLoggedIn(res.user);
      } catch (err) {
        setAuthHint(err.message, true);
      } finally {
        if (submitBtn) submitBtn.disabled = false;
        showLoader(false);
      }
    });
  }

  // Meni
  const menuBtn = $('menuBtn');
  const menuList = $('menuList');
  if (menuBtn && menuList) {
    menuBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = menuList.classList.toggle('show');
      menuBtn.setAttribute('aria-expanded', String(open));
    });
    document.addEventListener('click', (e) => {
      if (!menuList.contains(e.target) && e.target !== menuBtn) closeMenu();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && menuList.classList.contains('show')) { closeMenu(); menuBtn.focus(); }
    });
  }
  const nav = { homeBtn: 'home', announcementsBtn: 'announcements', chatBtn: 'chat', galleryBtn: 'gallery', terminiBtn: 'termini', matchesBtn: 'matches', playersBtn: 'players', settingsBtn: 'settings', attendanceBtn: 'attendance' };
  Object.keys(nav).forEach(id => {
    const btn = $(id);
    if (btn) btn.addEventListener('click', () => showView(nav[id]));
  });
  if ($('logoutBtn')) $('logoutBtn').addEventListener('click', logOut);
  if ($('notifBtn')) $('notifBtn').addEventListener('click', enablePushNotifications);
  initAttendanceUI();
  initStandingsUI();
  if ($('notifWarningLink')) $('notifWarningLink').addEventListener('click', () => showView('settings'));
  if ($('notifOffBtn')) $('notifOffBtn').addEventListener('click', disablePushNotifications);
  if ($('notifResetBtn')) $('notifResetBtn').addEventListener('click', resetPushNotifications);
  resumePushReset();

  // Avatar
  const avatar = $('avatar');
  const upload = $('profileUpload');
  if (avatar && upload) {
    avatar.addEventListener('click', () => upload.click());
    avatar.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); upload.click(); }
    });
    upload.addEventListener('change', async () => {
      const file = upload.files[0];
      if (!file) return;
      try {
        await saveAvatar(await fileToResizedDataUrl(file, 192));
      } catch (err) {
        alert('Slika profila nije spremljena: ' + err.message);
      }
      upload.value = '';
    });
  }
  if ($('removeAvatarBtn')) {
    $('removeAvatarBtn').addEventListener('click', async () => {
      try { await saveAvatar(''); } catch (err) { alert('Nije moguće ukloniti sliku: ' + err.message); }
    });
  }

  // Obavijesti (admin)
  const annForm = $('announcementForm');
  if (annForm) {
    annForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!isAdmin()) return;
      const content = $('message').value.trim();
      if (!content) return;
      try {
        await fetchJson(API_BASE + '/announcements', {
          method: 'POST',
          body: JSON.stringify({ title: '', content, author: currentUser(), ts: Date.now() })
        });
        annForm.reset();
        renderAnnouncements();
      } catch (err) {
        alert('Obavijest nije objavljena: ' + err.message);
      }
    });
  }
  if ($('clearBtn')) $('clearBtn').addEventListener('click', () => { if ($('message')) $('message').value = ''; });

  // Galerija (admin): moze se odabrati vise slika odjednom
  const galForm = $('galleryForm');
  if (galForm) {
    galForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!isAdmin()) return;
      const files = [...$('galleryImage').files];
      if (!files.length) return;
      const description = ($('galleryDescription').value || '').trim();
      const btn = galForm.querySelector('button[type="submit"]');
      if (btn) btn.disabled = true;

      const base = Date.now();
      let saved = 0;
      showLoader(true, `Spremanje slike 1/${files.length}...`);
      try {
        for (let i = 0; i < files.length; i++) {
          if ($('globalLoaderText')) $('globalLoaderText').textContent = `Spremanje slike ${i + 1}/${files.length}...`;
          const image = await fileToResizedDataUrl(files[i], 1600, 'image/jpeg', 0.85);
          await fetchJson(API_BASE + '/gallery', {
            method: 'POST',
            body: JSON.stringify({
              id: 'gal_' + base + '_' + i,
              image,
              description,
              author: currentUser(),
              // prva odabrana slika je na vrhu
              ts: base + (files.length - i)
            })
          });
          saved++;
        }
      } catch (err) {
        alert(`Spremljeno slika: ${saved} od ${files.length}. Greška: ${err.message}`);
      } finally {
        showLoader(false);
        if (btn) btn.disabled = false;
        galForm.reset();
        renderGallery();
      }
    });
  }

  // Klik na naziv kluba -> Obavijesti
  const brand = document.querySelector('.app-header .brand');
  if (brand) {
    brand.setAttribute('role', 'button');
    brand.tabIndex = 0;
    brand.addEventListener('click', () => { if (currentUser() || isGuest()) showView('home'); });
    brand.addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' || e.key === ' ') && (currentUser() || isGuest())) { e.preventDefault(); showView('home'); }
    });
  }

  // Povratak sa detalja utakmice
  if ($('matchDetailBack')) $('matchDetailBack').addEventListener('click', () => backTo('matches'));
  if ($('playerBack')) $('playerBack').addEventListener('click', () => backTo('players'));

  window.addEventListener('popstate', () => {
    window.__navDepth = Math.max(0, (window.__navDepth || 0) - 1);
    if (currentUser() || isGuest()) openRouteFromHash(false);
  });

  initHome();
  initChat();
  initMatches();
  setAuthMode('login');

  // Početno stanje: ako je korisnik već prijavljen u ovom tabu, nastavi; inače traži prijavu
  // Stara prijava bez tokena ne vrijedi
  if (currentUser() && !currentToken()) setCurrentUser('');
  const user = currentUser();
  if (user) {
    lockApp(false);
    updateHeaderAvatar();
    applyRoleUi();
    fetchAvatar(user).then(src => { myAvatar = src; updateHeaderAvatar(); });
    openRouteFromHash(true);
  } else if (isGuest()) {
    enterAsGuest();
  } else {
    applyRoleUi();
    updateHeaderAvatar();
    lockApp(true);
    showAuthStart();
  }
});
