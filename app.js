(() => {
  'use strict';

  const BUILD = Number('__BUILD__') || 0;      // stamped in by the build
  const REPO = 'gauravguleria/gong-timer';
  const KEY = 'gong-timer-v4';
  const OLD_KEY = 'gong-timer-v3';
  const MAX_PARTS = 6;
  const MAX_STRIKES = 12;
  const MAX_SAVED = 30;
  const MAX_RECENT = 5;
  const MINP = 15;              // shortest allowed part, seconds
  const LOOKAHEAD_MS = 20000;   // browser fallback: schedule audio this far ahead
  const RING_CIRC = 2 * Math.PI * 88;
  const WHEEL_ITEM_H = 44;      // must match .wheel-item height in styles.css
  const COPIES = 9, MID = 4;    // wheels repeat their numbers so they loop forever

  const DEFAULTS = {
    total: 15 * 60,
    parts: [{ secs: 15 * 60, strikes: 1 }],
    volume: 100,
    gap: 6,
    logOn: true,
    keepScreen: true,
    forceVolume: true,
    saved: [],
    recent: [],
  };

  // Native Android helper (alarms + foreground service). Absent in a normal browser.
  // The Android bridge has no registerPlugin(); plugins are called through nativePromise().
  let native = null;
  let nativeInfo = 'not in the Android app';
  try {
    const cap = window.Capacitor;
    if (cap && typeof cap.nativePromise === 'function' && cap.isNativePlatform && cap.isNativePlatform()) {
      const call = (method) => (opts) => cap.nativePromise('Gong', method, opts || {});
      native = {};
      ['start', 'stop', 'setVolume', 'keepAwake', 'batteryStatus', 'requestBatteryExemption',
        'openAppSettings', 'log', 'getLog', 'clearLog', 'test', 'status', 'setLogging'].forEach((m) => { native[m] = call(m); });
      nativeInfo = 'connected';
    } else if (cap) {
      nativeInfo = `Capacitor found but nativePromise=${typeof cap.nativePromise}, native=${cap.isNativePlatform ? cap.isNativePlatform() : 'n/a'}`;
    }
  } catch (e) { native = null; nativeInfo = `error: ${e && e.message}`; }

  const $ = (id) => document.getElementById(id);
  const els = {
    pickerWrap: $('pickerWrap'), dial: $('dial'), progress: $('progress'),
    status: $('status'), countdown: $('countdown'), next: $('nextInfo'),
    fab: $('fab'), partsBtn: $('partsBtn'), partsSummary: $('partsSummary'),
    savedList: $('savedList'), recentList: $('recentList'), recentHead: $('recentHead'), addSaved: $('addSavedBtn'),
    menuBtn: $('menuBtn'), menuDot: $('menuDot'), scrim: $('scrim'), drawer: $('drawer'), sheet: $('sheet'),
    versionText: $('versionText'), updateItem: $('updateItem'), updateState: $('updateState'), updateDownload: $('updateDownload'),
    partChips: $('partChips'), parts: $('parts'), totals: $('totalInfo'),
    volume: $('volume'), volOut: $('volOut'), gap: $('gap'), gapOut: $('gapOut'),
    forceOpts: $('forceOpts'),
    test: $('testBtn'), logOpts: $('logOpts'), toast: $('toast'), toastText: $('toastText'), toastUndo: $('toastUndo'), screenOpts: $('screenOpts'),
    logText: $('logText'), logCopy: $('logCopy'), logClear: $('logClear'),
    bgStatus: $('bgStatus'), batteryBtn: $('batteryBtn'), appSettingsBtn: $('appSettingsBtn'),
    saveName: $('saveName'), saveInfo: $('saveInfo'), saveConfirm: $('saveConfirm'),
    wheels: {
      h: document.querySelector('.wheel[data-unit="h"]'),
      m: document.querySelector('.wheel[data-unit="m"]'),
      s: document.querySelector('.wheel[data-unit="s"]'),
    },
  };

  els.progress.style.strokeDasharray = RING_CIRC;

  let state = load();
  let pick = { h: 0, m: 15, s: 0 };
  let audio = null;     // browser audio: { ctx, master, sample, ready }
  let session = null;   // { out, plan, startAt, queued, fired, timerId, useNative }
  let wakeLock = null;
  let starting = false;
  let doneTimer = null;
  let latest = null;    // { build, url } of the newest release

  // ---------- storage ----------
  function clampNum(v, lo, hi, def) {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def;
  }
  function load() {
    let saved = null;
    try {
      saved = JSON.parse(localStorage.getItem(KEY) || localStorage.getItem(OLD_KEY));
    } catch (_) { /* ignore */ }
    const s = { ...structuredClone(DEFAULTS), ...(saved || {}) };
    const clean = (parts) => (Array.isArray(parts) ? parts : []).slice(0, MAX_PARTS).map((p) => ({
      secs: Math.max(0, Math.floor(p.secs) || 0),
      strikes: Math.min(MAX_STRIKES, Math.max(1, p.strikes || 1)),
    }));
    s.parts = clean(s.parts);
    if (!s.parts.length) s.parts = structuredClone(DEFAULTS.parts);
    const sum = s.parts.reduce((t, p) => t + p.secs, 0);
    if (!(s.total > 0) || sum !== s.total) {
      s.total = sum || DEFAULTS.total;
      if (!sum) s.parts = structuredClone(DEFAULTS.parts);
    }
    s.saved = (Array.isArray(s.saved) ? s.saved : []).slice(0, MAX_SAVED).map((x) => ({
      id: x.id, name: String(x.name || 'Session').slice(0, 24), total: x.total, parts: clean(x.parts),
    })).filter((x) => x.parts.length);
    delete s.repeat;   // removed: it silently multiplied the whole session
    s.volume = clampNum(s.volume, 10, 300, 100);
    s.gap = clampNum(s.gap, 2, 15, 6);
    s.logOn = s.logOn !== false;
    if (!s.session || !Array.isArray(s.session.plan) || !s.session.plan.length) s.session = null;
    s.recent = (Array.isArray(s.recent) ? s.recent : []).slice(0, MAX_RECENT).map((x) => ({
      total: x.total, parts: clean(x.parts),
    })).filter((x) => x.parts.length);
    return s;
  }
  function save() {
    try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (_) { /* ignore */ }
  }

  // ---------- helpers ----------
  const isRunning = () => session !== null;
  const pad = (n) => String(n).padStart(2, '0');
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  function fmt(ms) {
    const s = Math.max(0, Math.ceil(ms / 1000));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    return h ? `${h}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
  }
  const fmtSecs = (secs) => fmt(secs * 1000);
  const fmtLong = (secs) => `${pad(Math.floor(secs / 3600))}:${pad(Math.floor((secs % 3600) / 60))}:${pad(secs % 60)}`;
  const pickSecs = () => pick.h * 3600 + pick.m * 60 + pick.s;
  const maxParts = () => Math.max(1, Math.min(MAX_PARTS, Math.floor(state.total / MINP)));
  const sig = (parts) => JSON.stringify(parts.map((p) => [p.secs, p.strikes]));
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const totalGongs = (parts) => parts.reduce((t, p) => t + p.strikes, 0);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // e.g. "15:00 ×1" or "30:00 ×1 · 45:00 ×2": when each part's gongs ring, counted from Start
  function scheduleText(parts) {
    let t = 0;
    return parts.map((p) => { t += p.secs; return `${fmtSecs(t)} ×${p.strikes}`; }).join(' · ');
  }

  // Every strike as milliseconds from Start. A part's gongs ring when its time is up.
  function buildPlan() {
    const hits = [];
    let t = 0;
    for (const p of state.parts) {
      t += p.secs * 1000;
      for (let k = 0; k < p.strikes; k++) hits.push(t + k * state.gap * 1000);
    }
    return hits.sort((a, b) => a - b);
  }

  // Same strikes, grouped per part (each group becomes one alarm on the phone).
  function buildGroups() {
    const groups = [];
    let t = 0;
    for (const p of state.parts) {
      t += p.secs * 1000;
      groups.push(Array.from({ length: p.strikes }, (_, k) => t + k * state.gap * 1000));
    }
    return groups;
  }

  // ---------- splitting the total ----------
  const sumBefore = (i) => state.parts.slice(0, i).reduce((t, p) => t + p.secs, 0);
  const maxFor = (i) => state.total - sumBefore(i) - (state.parts.length - 1 - i) * MINP;

  function normalize() {
    const n = state.parts.length;
    for (let i = 0; i < n - 1; i++) {
      state.parts[i].secs = clamp(state.parts[i].secs, MINP, Math.max(MINP, maxFor(i)));
    }
    state.parts[n - 1].secs = state.total - sumBefore(n - 1);
  }

  function equalSplit(n) {
    const old = state.parts;
    let base = Math.floor(state.total / n / MINP) * MINP;
    if (base < MINP || base * (n - 1) > state.total - MINP) base = Math.floor(state.total / n);
    state.parts = Array.from({ length: n }, (_, i) => ({
      secs: base,
      strikes: old[i] ? old[i].strikes : old[old.length - 1].strikes,
    }));
    normalize();
  }

  function setTotal(t) {
    const oldTotal = state.total;
    state.total = t;
    const n = Math.min(state.parts.length, maxParts());
    if (t === 0) { state.parts = state.parts.slice(0, 1); state.parts[0].secs = 0; return; }
    state.parts = state.parts.slice(0, n);
    if (oldTotal > 0) {
      const ratio = t / oldTotal;   // keep the same proportions when the total changes
      state.parts.forEach((p) => { p.secs = Math.max(MINP, Math.round((p.secs * ratio) / MINP) * MINP); });
    } else {
      state.parts.forEach((p) => { p.secs = Math.floor(t / n); });
    }
    normalize();
  }

  // ---------- audio (browser: used for the test gong and when not in the Android app) ----------
  function getAudio() {
    if (!audio) {
      const AC = window.AudioContext || window.webkitAudioContext;
      const ctx = new AC();
      const master = ctx.createGain();
      const limiter = ctx.createDynamicsCompressor();
      limiter.threshold.value = -4;
      limiter.knee.value = 2;
      limiter.ratio.value = 12;
      limiter.attack.value = 0.002;
      limiter.release.value = 0.3;
      master.connect(limiter);
      limiter.connect(ctx.destination);
      audio = { ctx, master, sample: null, ready: null };
      audio.ready = loadSample(ctx).then((buf) => { audio.sample = buf; return buf; });
    }
    if (audio.ctx.state === 'suspended') audio.ctx.resume().catch(() => {});
    audio.master.gain.setTargetAtTime(state.volume / 100, audio.ctx.currentTime, 0.02);
    return audio;
  }

  async function loadSample(ctx) {
    try {
      const res = await fetch('sounds/gong.mp3', { cache: 'no-cache' });
      if (!res.ok) return null;
      return await ctx.decodeAudioData(await res.arrayBuffer());
    } catch (_) {
      return null;
    }
  }

  function strike(a, when, out) {
    if (!a.sample) return;
    const src = a.ctx.createBufferSource();
    src.buffer = a.sample;
    src.connect(out);
    src.start(when);
  }

  async function testGong() {
    if (native) { native.test({ volume: state.volume, force: state.forceVolume }).catch(() => {}); return; }
    const a = getAudio();
    await a.ready;
    if (!a.sample) return;
    const out = a.ctx.createGain();
    out.connect(a.master);
    strike(a, a.ctx.currentTime + 0.05, out);
    setTimeout(() => out.disconnect(), 24000);
  }

  // ---------- session ----------
  async function start() {
    if (isRunning() || starting || state.total === 0) return;
    clearTimeout(toastTimer); els.toast.hidden = true;
    const plan = buildPlan();
    if (!plan.length) return;

    clearTimeout(doneTimer);
    starting = true;
    let useNative = false;
    let out = null;
    try {
      if (native) {
        try {
          const r = await native.start({ groups: buildGroups(), total: plan[plan.length - 1], volume: state.volume, force: state.forceVolume });
          useNative = true;
          if (r && r.serviceError) setBg(`Alarms set. Keep-alive service failed: ${r.serviceError}`);
        } catch (e) {
          useNative = false;
          alert(`Background ringing could not start (${(e && e.message) || e}). The gong will only ring while the app is open.`);
        }
      }
      if (!useNative) {
        const a = getAudio();
        await a.ready;
        if (!a.sample) { alert('Gong sound file was not found.'); return; }
        out = a.ctx.createGain();
        out.connect(a.master);
      }
    } finally {
      starting = false;
    }

    rememberRecent();
    logApp(`start pressed: total ${state.total}s, ${state.parts.length} part(s), ${plan.length} gong(s), native=${useNative}`);
    // the clock starts only now, after audio is ready, so the first number shown is the full time
    session = { out, plan, startAt: Date.now(), queued: 0, fired: 0, timerId: null, useNative };
    session.timerId = setInterval(tick, 200);
    persistSession();

    setMode(true);
    document.body.classList.add('is-running');
    renderFab();
    keepAwake(true);
    tick();
  }

  function stop() {
    if (!isRunning()) return;
    logApp('stop pressed');
    clearInterval(session.timerId);
    if (session.useNative && native) native.stop().catch(() => {});
    if (session.out) session.out.disconnect();   // silences anything still ringing
    session = null;
    persistSession();
    finishUi(false);
  }

  function finish() {
    logApp('session finished');
    clearInterval(session.timerId);
    session = null;             // the last gong rings out; only the timer stops
    persistSession();
    finishUi(true);
  }

  // The session is saved, so if Android closes the app mid-session it comes back still running.
  function persistSession() {
    state.session = session && session.useNative ? { startAt: session.startAt, plan: session.plan } : null;
    save();
  }

  function resumeSession(saved) {
    const now = Date.now();
    session = {
      out: null, plan: saved.plan, startAt: saved.startAt, queued: saved.plan.length,
      fired: saved.plan.filter((t) => saved.startAt + t <= now).length, timerId: null, useNative: true,
    };
    session.timerId = setInterval(tick, 200);
    setMode(true);
    document.body.classList.add('is-running');
    renderFab();
    keepAwake(true);
    logApp(`session resumed after app restart, ${session.fired}/${session.plan.length} gongs already rung`);
    tick();
  }

  // Stopped from the notification (or ended while the app was closed): tidy up the screen.
  function endedElsewhere() {
    if (!session) return;
    logApp('session was stopped outside the app');
    clearInterval(session.timerId);
    session = null;
    persistSession();
    finishUi(false);
  }

  async function syncWithNative() {
    if (!native) return;
    const saved = state.session;
    let active = false;
    try { active = !!(await native.status()).active; } catch (_) { return; }
    if (isRunning()) { if (session.useNative && !active) endedElsewhere(); return; }
    if (saved && active) resumeSession(saved);
    else if (saved) { state.session = null; save(); }
  }

  function setMode(running) {
    els.pickerWrap.hidden = running;
    els.dial.hidden = !running;
    if (!running) renderPicker();
  }

  function finishUi(completed) {
    document.body.classList.remove('is-running');
    keepAwake(false);
    els.dial.classList.remove('hit');
    if (completed) {
      els.status.textContent = 'Complete';
      els.countdown.textContent = '00:00';
      els.next.textContent = 'Session finished';
      els.progress.style.strokeDashoffset = 0;
      doneTimer = setTimeout(() => { if (!isRunning()) setMode(false); }, 3500);
    } else {
      setMode(false);
    }
    renderFab();
    renderAll();
  }

  function tick() {
    if (!session) return;
    const now = Date.now();
    const { plan, startAt, out } = session;

    if (!session.useNative) {
      const a = audio;
      while (session.queued < plan.length && startAt + plan[session.queued] <= now + LOOKAHEAD_MS) {
        const delay = Math.max(0.01, (startAt + plan[session.queued] - now) / 1000);
        strike(a, a.ctx.currentTime + delay, out);
        session.queued++;
      }
    }

    let fired = false;
    while (session.fired < plan.length && startAt + plan[session.fired] <= now) {
      session.fired++;
      fired = true;
    }
    if (fired) flash();

    if (session.fired >= plan.length) { finish(); return; }

    const total = plan[plan.length - 1];
    const progress = total > 0 ? clamp((now - startAt) / total, 0, 1) : 1;
    els.progress.style.strokeDashoffset = RING_CIRC * (1 - progress);

    els.status.textContent = session.fired === 0 ? 'First gong in' : 'Next gong in';
    els.countdown.textContent = fmt(startAt + plan[session.fired] - now);
    els.next.textContent = `Gong ${session.fired + 1} of ${plan.length}`;
  }

  function flash() {
    els.dial.classList.remove('hit');
    void els.dial.offsetWidth;
    els.dial.classList.add('hit');
  }

  // Screen: "on" keeps it awake while running; "off" lets it sleep (gongs still ring).
  async function keepAwake(on) {
    const want = on && state.keepScreen;
    if (native) native.keepAwake({ on: want }).catch(() => {});
    try {
      if (want) {
        if ('wakeLock' in navigator && document.visibilityState === 'visible') {
          if (wakeLock) await wakeLock.release().catch(() => {});
          wakeLock = await navigator.wakeLock.request('screen');
        }
      } else if (wakeLock) {
        const lock = wakeLock;
        wakeLock = null;
        await lock.release();
      }
    } catch (_) { /* optional */ }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (isRunning()) { logApp(`app visible again, ${session.fired}/${session.plan.length} gongs counted`); keepAwake(true); tick(); }
    syncWithNative();
    if (audio && audio.ctx.state === 'suspended') audio.ctx.resume().catch(() => {});
  });

  // ---------- time wheels (loop forever) ----------
  const wheelSetters = {};
  function buildWheel(unit, max) {
    const wheel = els.wheels[unit];
    const list = wheel.querySelector('.wheel-list');
    const n = max + 1;
    list.innerHTML = Array.from({ length: COPIES * n }, (_, i) =>
      `<div class="wheel-item">${pad(i % n)}</div>`).join('');
    const items = [...list.children];
    let value = -1;
    let settle = null;
    const mark = (v) => items.forEach((el, i) => el.classList.toggle('on', i % n === v));

    list.addEventListener('scroll', () => {
      const idx = Math.round(list.scrollTop / WHEEL_ITEM_H);
      const v = ((idx % n) + n) % n;
      if (v !== value) {
        value = v;
        mark(v);
        pick[unit] = v;
        onWheelChange();
      }
      clearTimeout(settle);
      settle = setTimeout(() => {
        const i = Math.round(list.scrollTop / WHEEL_ITEM_H);
        if (i < n * 2 || i >= n * (COPIES - 2)) list.scrollTop = (MID * n + v) * WHEEL_ITEM_H;
      }, 150);
    }, { passive: true });

    wheelSetters[unit] = (v) => {
      value = v;
      mark(v);
      list.scrollTop = (MID * n + v) * WHEEL_ITEM_H;
    };
  }
  buildWheel('h', 23);
  buildWheel('m', 59);
  buildWheel('s', 59);

  function renderPicker() {
    pick = { h: Math.floor(state.total / 3600), m: Math.floor((state.total % 3600) / 60), s: state.total % 60 };
    wheelSetters.h(pick.h);
    wheelSetters.m(pick.m);
    wheelSetters.s(pick.s);
  }

  function onWheelChange() {
    if (isRunning()) return;
    const t = pickSecs();
    if (t === state.total) return;
    setTotal(t);
    save();
    renderAll();
  }

  // ---------- parts editor (inside the sheet) ----------
  function renderPartChips() {
    const max = maxParts();
    els.partChips.innerHTML = Array.from({ length: MAX_PARTS }, (_, i) => {
      const n = i + 1;
      const on = n === state.parts.length;
      return `<button class="chip-n${on ? ' on' : ''}" type="button" role="radio" aria-checked="${on}" data-n="${n}" ${n > max ? 'disabled' : ''}>${n}</button>`;
    }).join('');
  }

  els.partChips.addEventListener('click', (e) => {
    const btn = e.target.closest('.chip-n');
    if (!btn || btn.disabled || isRunning()) return;
    const n = Number(btn.dataset.n);
    if (n === state.parts.length) return;
    equalSplit(n);
    save();
    renderPartChips();
    renderParts();
    renderSummary();
  });

  function renderParts() {
    const n = state.parts.length;
    els.parts.innerHTML = state.parts.map((p, i) => {
      const last = i === n - 1;
      const timeLine = n === 1
        ? `<div class="line"><span class="lbl">Rings after</span><strong class="pt" data-i="${i}"></strong></div>`
        : last
          ? `<div class="line"><span class="lbl">Part ${i + 1} · rest</span><strong class="pt" data-i="${i}"></strong></div>`
          : `<div class="line"><span class="lbl">Part ${i + 1}</span><strong class="pt" data-i="${i}"></strong></div>
             <div class="line slider-line">
               <button class="step" data-act="tdec" type="button" aria-label="One minute less">−</button>
               <input class="pslider" data-i="${i}" type="range" min="${MINP}" step="${MINP}">
               <button class="step" data-act="tinc" type="button" aria-label="One minute more">+</button>
             </div>`;
      return `
      <li class="row" data-i="${i}">
        <span class="badge">${i + 1}</span>
        <div class="row-main">
          ${timeLine}
          <div class="line">
            <button class="step" data-act="dec" type="button" aria-label="One fewer gong">−</button>
            <span class="dots" aria-label="${p.strikes} gongs">${'<i></i>'.repeat(p.strikes)}</span>
            <button class="step" data-act="inc" type="button" aria-label="One more gong">+</button>
            <span class="unit">${plural(p.strikes, 'gong')}</span>
          </div>
        </div>
      </li>`;
    }).join('');
    updatePartTimes();
  }

  function updatePartTimes() {
    els.parts.querySelectorAll('.pt').forEach((el) => {
      el.textContent = fmtSecs(state.parts[Number(el.dataset.i)].secs);
    });
    els.parts.querySelectorAll('.pslider').forEach((el) => {
      const i = Number(el.dataset.i);
      el.max = Math.max(MINP, maxFor(i));
      el.value = state.parts[i].secs;
    });
    renderSummary();
  }

  els.parts.addEventListener('input', (e) => {
    const el = e.target.closest('.pslider');
    if (!el || isRunning()) return;
    state.parts[Number(el.dataset.i)].secs = Number(el.value);
    normalize();
    save();
    updatePartTimes();
  });

  els.parts.addEventListener('click', (e) => {
    if (isRunning()) return;
    const btn = e.target.closest('button[data-act]');
    const li = e.target.closest('li[data-i]');
    if (!btn || !li) return;
    const p = state.parts[Number(li.dataset.i)];
    switch (btn.dataset.act) {
      case 'tdec': p.secs -= 60; normalize(); save(); updatePartTimes(); return;
      case 'tinc': p.secs += 60; normalize(); save(); updatePartTimes(); return;
      case 'inc': p.strikes = Math.min(MAX_STRIKES, p.strikes + 1); break;
      case 'dec': p.strikes = Math.max(1, p.strikes - 1); break;
    }
    save();
    renderParts();
  });

  // ---------- summary + saved / recent lists ----------
  function renderSummary() {
    els.partsSummary.textContent = state.total ? `Gongs at ${scheduleText(state.parts)}` : 'Set a time above';
    const plan = buildPlan();
    const total = plan.length ? plan[plan.length - 1] : 0;
    els.totals.textContent = plan.length ? `${fmt(total)} · ${plural(plan.length, 'gong')}` : '';
    renderLists();
  }

  function itemRow(item, kind, i) {
    const current = item.total === state.total && sig(item.parts) === sig(state.parts);
    const title = kind === 'saved' ? item.name : fmtLong(item.total);
    const star = kind === 'recent' ? '<button class="mini" data-act="star" type="button" aria-label="Save">☆</button>' : '';
    return `<li class="item${current ? ' current' : ''}" data-kind="${kind}" data-i="${i}">
      <button class="item-main" data-act="use" type="button">
        <span class="item-name">${esc(title)}</span>
        <span class="item-sub">Gongs at ${esc(scheduleText(item.parts))}</span>
      </button>
      ${kind === 'saved' ? `<span class="item-time">${fmtLong(item.total)}</span>` : ''}
      ${star}
      <button class="mini del" data-act="del" type="button" aria-label="Delete">
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M5 7h14M10 11v6M14 11v6M7 7l1 12h8l1-12M9 7V4h6v3" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </button>
    </li>`;
  }

  function renderLists() {
    els.savedList.innerHTML = state.saved.length
      ? state.saved.map((x, i) => itemRow(x, 'saved', i)).join('')
      : '<li class="empty">Tap Add to save the current session.</li>';
    const recent = state.recent.filter((r) => !state.saved.some((s) => s.total === r.total && sig(s.parts) === sig(r.parts)));
    els.recentHead.hidden = recent.length === 0;
    els.recentList.innerHTML = recent.map((x) => itemRow(x, 'recent', state.recent.indexOf(x))).join('');
  }

  function applyItem(item) {
    state.total = item.total;
    state.parts = structuredClone(item.parts);
    save();
    renderPicker();
    renderAll();
  }

  function rememberRecent() {
    const entry = { total: state.total, parts: structuredClone(state.parts) };
    state.recent = [entry, ...state.recent.filter((r) => !(r.total === entry.total && sig(r.parts) === sig(entry.parts)))].slice(0, MAX_RECENT);
    save();
  }

  document.querySelector('.lists').addEventListener('click', (e) => {
    if (isRunning()) return;
    const li = e.target.closest('li.item');
    const btn = e.target.closest('[data-act]');
    if (!li || !btn) return;
    const list = li.dataset.kind === 'saved' ? state.saved : state.recent;
    const item = list[Number(li.dataset.i)];
    if (!item) return;
    switch (btn.dataset.act) {
      case 'use': applyItem(item); break;
      case 'del': {
        const idx = Number(li.dataset.i);
        const [removed] = list.splice(idx, 1);
        save();
        renderLists();
        showUndo(`Deleted ${li.dataset.kind === 'saved' ? `"${removed.name}"` : 'recent session'}`, () => {
          list.splice(Math.min(idx, list.length), 0, removed);
          save();
          renderLists();
        });
        break;
      }
      case 'star': openSave(item); break;
    }
  });

  // ---------- undo toast ----------
  let undoFn = null;
  let toastTimer = null;
  function showUndo(text, fn) {
    undoFn = fn;
    els.toastText.textContent = text;
    els.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { els.toast.hidden = true; undoFn = null; }, 5000);
  }
  els.toastUndo.addEventListener('click', () => {
    if (undoFn) undoFn();
    undoFn = null;
    els.toast.hidden = true;
  });

  // ---------- save dialog ----------
  let toSave = null;
  function openSave(item) {
    toSave = item || { total: state.total, parts: structuredClone(state.parts) };
    els.saveInfo.textContent = `${fmtLong(toSave.total)} · gongs at ${scheduleText(toSave.parts)}`;
    els.saveName.value = '';
    openSheet('save');
    setTimeout(() => els.saveName.focus(), 250);
  }
  els.addSaved.addEventListener('click', () => { if (!isRunning()) openSave(null); });
  els.saveConfirm.addEventListener('click', () => {
    if (!toSave) return;
    const name = els.saveName.value.trim() || `Session ${state.saved.length + 1}`;
    state.saved.unshift({ id: Date.now(), name, total: toSave.total, parts: structuredClone(toSave.parts) });
    state.saved = state.saved.slice(0, MAX_SAVED);
    toSave = null;
    save();
    closeAll();
    renderLists();
  });

  // ---------- menu, sheet ----------
  function showScrim(on) { els.scrim.hidden = !on; }
  function openDrawer() { closeSheet(); els.drawer.hidden = false; showScrim(true); }
  function closeDrawer() { els.drawer.hidden = true; }
  function openSheet(name) {
    closeDrawer();
    els.sheet.querySelectorAll('[data-panel]').forEach((p) => { p.hidden = p.dataset.panel !== name; });
    if (name === 'parts') { renderPartChips(); renderParts(); }
    if (name === 'settings') refreshBg();
    if (name === 'log') loadLog();
    els.sheet.hidden = false;
    showScrim(true);
  }
  function closeSheet() { els.sheet.hidden = true; }
  function closeAll() { closeDrawer(); closeSheet(); showScrim(false); }

  els.menuBtn.addEventListener('click', openDrawer);
  els.scrim.addEventListener('click', closeAll);
  els.partsBtn.addEventListener('click', () => { if (!isRunning()) openSheet('parts'); });
  document.addEventListener('click', (e) => {
    const open = e.target.closest('[data-open]');
    if (open) openSheet(open.dataset.open);
    if (e.target.closest('[data-close]')) closeAll();
  });

  // ---------- settings ----------
  function renderSound() {
    els.volume.value = state.volume;
    els.volOut.textContent = `${state.volume}%`;
    els.gap.value = state.gap;
    els.gapOut.textContent = `${state.gap} s`;
    els.logOpts.querySelectorAll('button').forEach((b) => {
      const on = (b.dataset.log === 'on') === state.logOn;
      b.classList.toggle('on', on);
      b.setAttribute('aria-checked', String(on));
    });
    els.forceOpts.querySelectorAll('button').forEach((b) => {
      const on = (b.dataset.force === 'on') === state.forceVolume;
      b.classList.toggle('on', on);
      b.setAttribute('aria-checked', String(on));
    });
    els.screenOpts.querySelectorAll('button').forEach((b) => {
      const on = (b.dataset.screen === 'on') === state.keepScreen;
      b.classList.toggle('on', on);
      b.setAttribute('aria-checked', String(on));
    });
  }

  els.volume.addEventListener('input', () => {
    state.volume = Number(els.volume.value);
    els.volOut.textContent = `${state.volume}%`;
    if (audio) audio.master.gain.setTargetAtTime(state.volume / 100, audio.ctx.currentTime, 0.02);
    if (native) native.setVolume({ volume: state.volume }).catch(() => {});
    save();
  });
  els.gap.addEventListener('input', () => {
    state.gap = Number(els.gap.value);
    els.gapOut.textContent = `${state.gap} s`;
    save();
    renderSummary();
  });
  els.logOpts.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-log]');
    if (!b) return;
    const on = b.dataset.log === 'on';
    if (!on) logApp('logging turned off');
    state.logOn = on;
    save();
    if (native) native.setLogging({ on }).catch(() => {});
    if (on) logApp('logging turned on');
    renderSound();
  });
  els.forceOpts.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-force]');
    if (!b) return;
    state.forceVolume = b.dataset.force === 'on';
    save();
    renderSound();
  });
  els.screenOpts.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-screen]');
    if (!b) return;
    state.keepScreen = b.dataset.screen === 'on';
    save();
    renderSound();
    if (isRunning()) keepAwake(true);
  });
  els.test.addEventListener('click', testGong);

  // ---------- session log ----------
  const JSLOG_KEY = 'gong-jslog';
  function logApp(msg) {
    if (!state.logOn) return;
    try {
      const lines = JSON.parse(localStorage.getItem(JSLOG_KEY) || '[]');
      const d = new Date();
      lines.push(`${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}  app: ${msg}`);
      localStorage.setItem(JSLOG_KEY, JSON.stringify(lines.slice(-150)));
    } catch (_) { /* ignore */ }
    if (native) native.log({ msg }).catch(() => {});
  }
  async function loadLog() {
    const nat = native ? ((await native.getLog().catch(() => ({ text: '(could not read native log)' }))).text || '') : '';
    let js = '';
    try { js = JSON.parse(localStorage.getItem(JSLOG_KEY) || '[]').join('\n'); } catch (_) { /* ignore */ }
    els.logText.value = `[v${BUILD}] Android connection: ${nativeInfo}\n\n--- native (alarms) ---\n${nat || '(empty)'}\n\n--- app screen ---\n${js || '(empty)'}`;
    els.logText.scrollTop = els.logText.scrollHeight;
  }
  els.logCopy.addEventListener('click', async () => {
    const text = els.logText.value;
    try { await navigator.clipboard.writeText(text); }
    catch (_) { els.logText.select(); document.execCommand('copy'); }
    els.logCopy.textContent = 'Copied';
    setTimeout(() => { els.logCopy.textContent = 'Copy'; }, 1500);
  });
  els.logClear.addEventListener('click', async () => {
    if (native) await native.clearLog().catch(() => {});
    loadLog();
  });

  // ---------- background ringing ----------
  function setBg(text) { els.bgStatus.textContent = text; }
  async function refreshBg() {
    if (!native) { setBg(`Background ringing is NOT active (${nativeInfo}).`); els.batteryBtn.hidden = true; els.appSettingsBtn.hidden = true; return; }
    els.batteryBtn.hidden = false; els.appSettingsBtn.hidden = false;
    try {
      const r = await native.batteryStatus();
      setBg(r.unrestricted
        ? 'Ready: gongs are set as alarms and ring with the screen off. Battery: unrestricted.'
        : 'Gongs ring with the screen off. For best reliability, allow this app to run in the background.');
      els.batteryBtn.hidden = !!r.unrestricted;
    } catch (_) { setBg('Gongs ring with the screen off.'); }
  }
  els.batteryBtn.addEventListener('click', () => { if (native) native.requestBatteryExemption().catch(() => {}); });
  els.appSettingsBtn.addEventListener('click', () => { if (native) native.openAppSettings().catch(() => {}); });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refreshBg(); });

  // ---------- updates ----------
  function setUpdateUi(text, available) {
    els.updateState.textContent = text;
    els.menuDot.hidden = !available;
    els.updateDownload.hidden = !available;
  }

  async function checkUpdate(manual) {
    if (manual) setUpdateUi('Checking…', false);
    try {
      const res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, { cache: 'no-store' });
      if (!res.ok) throw new Error(String(res.status));
      const j = await res.json();
      const build = parseInt(String(j.tag_name).replace(/\D/g, ''), 10);
      const asset = (j.assets || []).find((a) => /\.apk$/i.test(a.name));
      latest = { build, url: asset ? asset.browser_download_url : j.html_url };
      if (BUILD > 0 && build > BUILD) setUpdateUi(`v${build} available`, true);
      else setUpdateUi(manual ? 'Up to date' : '', false);
    } catch (_) {
      if (manual) setUpdateUi('Could not check', false);
    }
  }
  els.updateItem.addEventListener('click', () => checkUpdate(true));
  els.updateDownload.addEventListener('click', () => { if (latest) window.location.href = latest.url; });
  els.versionText.textContent = BUILD ? `Version ${BUILD}` : 'Web version';

  // ---------- fab ----------
  const ICON_PLAY = '<svg viewBox="0 0 24 24" width="30" height="30" aria-hidden="true"><path d="M8 5.5v13l11-6.5z" fill="currentColor"/></svg>';
  const ICON_STOP = '<svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true"><rect x="6.5" y="6.5" width="11" height="11" rx="2" fill="currentColor"/></svg>';
  function renderFab() {
    const running = isRunning();
    els.fab.innerHTML = running ? ICON_STOP : ICON_PLAY;
    els.fab.setAttribute('aria-label', running ? 'Stop' : 'Start');
    els.fab.classList.toggle('stop', running);
    els.fab.disabled = !running && state.total === 0;
  }
  els.fab.addEventListener('click', () => { if (isRunning()) stop(); else start(); });

  // tap the finished dial to get the wheels back right away
  els.dial.addEventListener('click', () => { if (!isRunning()) { clearTimeout(doneTimer); setMode(false); } });

  function renderAll() {
    renderSummary();
    renderFab();
    if (!els.sheet.hidden) { renderPartChips(); renderParts(); }
  }

  // ---------- boot ----------
  renderSound();
  getAudio();            // start loading the gong right away
  renderPicker();
  renderAll();
  setMode(false);
  checkUpdate(false);
  if (native) native.setLogging({ on: state.logOn }).catch(() => {});
  syncWithNative();
  logApp(`app opened, v${BUILD}, Android connection: ${nativeInfo}`);

  if ('serviceWorker' in navigator && !native) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    });
  }
})();
