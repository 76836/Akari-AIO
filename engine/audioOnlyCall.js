/**
 * Akari-AIO Audio Only call UI (opt-in overlay).
 * localStorage: aio_audioOnlyCall=1 enables; aio_callMuteWhileSpeaking=1 pauses listen during TTS.
 * sessionStorage aio_callSessionEnded=1 after hang-up (this tab only).
 */
(function () {
  'use strict';

  function ls(k) {
    try { return localStorage.getItem(k); } catch (_) { return null; }
  }
  function ss(k, v) {
    try {
      if (arguments.length > 1) {
        if (v == null) sessionStorage.removeItem(k);
        else sessionStorage.setItem(k, v);
        return;
      }
      return sessionStorage.getItem(k);
    } catch (_) { return null; }
  }

  var state = {
    mute: false,      // user mic ignored
    hold: false,      // pause call (no listen, optional no TTS)
    deafen: false,    // suppress Akari audio
    ended: false,
    connected: false,
    loadFailed: false,
    secs: 0,
    tick: null,
    speaking: false,
    origSpeak: null,
    onAc5Started: null,
    onAc5Failed: null
  };

  function muteWhileSpeaking() {
    return ls('aio_callMuteWhileSpeaking') === '1' || ls('aio_callMuteWhileSpeaking') === 'true';
  }

  function canListen() {
    if (state.ended || state.mute || state.hold) return false;
    if (muteWhileSpeaking() && state.speaking) return false;
    return true;
  }

  function emitListenGate() {
    try {
      window.dispatchEvent(new CustomEvent('akari:call-listen-gate', {
        detail: { allow: canListen(), mute: state.mute, hold: state.hold, deafen: state.deafen, speaking: state.speaking }
      }));
    } catch (_) {}
  }

  function injectStyle() {
    if (document.getElementById('aio-call-style')) return;
    var st = document.createElement('style');
    st.id = 'aio-call-style';
    st.textContent = [
      'html.aio-call-active, html.aio-call-active body{overflow:hidden!important}',
      'html.aio-call-active #chat-box, html.aio-call-active #chat-history-sidebar, html.aio-call-active #hist-backdrop,',
      'html.aio-call-active #notificationArea, html.aio-call-active #window-layer, html.aio-call-active #legacy-anchor,',
      'html.aio-call-active #screensaver-container, html.aio-call-active .controls, html.aio-call-active #box,',
      'html.aio-call-active #micbutton{visibility:hidden!important;pointer-events:none!important}',
      'html.aio-call-active #avatar{opacity:0!important;pointer-events:none!important}',
      '#aio-call-root{position:fixed;inset:0;z-index:200000;display:flex;align-items:center;justify-content:center;',
      'background:#000;color:#fff;font-family:Inter,ui-sans-serif,system-ui,sans-serif}',
      '#aio-call-root .phone{width:min(100vw,430px);height:min(100svh,900px);min-height:560px;position:relative;',
      'overflow:hidden;background:#000;display:flex;flex-direction:column;',
      'clip-path:polygon(0 0,calc(100% - 28px) 0,100% 28px,100% 100%,28px 100%,0 calc(100% - 28px))}',
      '#aio-call-root .phone::before{content:"";position:absolute;inset:0;z-index:20;pointer-events:none;',
      'background:linear-gradient(-135deg,rgba(255,255,255,.35) 0,rgba(255,255,255,.35) 21px,transparent 21.5px) top right/32px 32px no-repeat,',
      'linear-gradient(45deg,rgba(255,255,255,.35) 0,rgba(255,255,255,.35) 21px,transparent 21.5px) bottom left/32px 32px no-repeat}',
      '#aio-call-root .stage{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:24px 27px 14px;min-height:0}',
      '#aio-call-root .timer-wrap{margin-bottom:18px}',
      '#aio-call-root .timer{display:inline-block;padding:6px 16px;font:600 13px/1 ui-monospace,monospace;letter-spacing:.16em;',
      'color:#fff;background:#0a0a0d;clip-path:polygon(0 0,calc(100% - 9px) 0,100% 9px,100% 100%,9px 100%,0 calc(100% - 9px));',
      'box-shadow:inset 0 0 0 1px rgba(255,255,255,.24);position:relative}',
      '#aio-call-root .timer::before{content:"";position:absolute;inset:0;pointer-events:none;',
      'background:linear-gradient(-135deg,rgba(255,255,255,.65) 0,rgba(255,255,255,.65) 7px,transparent 7.5px) top right/11px 11px no-repeat,',
      'linear-gradient(45deg,rgba(255,255,255,.65) 0,rgba(255,255,255,.65) 7px,transparent 7.5px) bottom left/11px 11px no-repeat}',
      '#aio-call-root .centerpiece{position:relative;text-align:center;padding:1px;width:100%;',
      'background:linear-gradient(135deg,rgba(255,255,255,.65),rgba(255,255,255,.18) 38%,rgba(255,255,255,.18) 62%,rgba(255,255,255,.65));',
      'clip-path:polygon(0 0,calc(100% - 34px) 0,100% 34px,100% 100%,34px 100%,0 calc(100% - 34px));',
      'filter:drop-shadow(0 0 24px rgba(184,138,255,.08))}',
      '#aio-call-root .centerpiece-inner{position:relative;padding:20px 18px 18px;display:flex;flex-direction:column;align-items:center;',
      'background:#070709;clip-path:polygon(0 0,calc(100% - 34px) 0,100% 34px,100% 100%,34px 100%,0 calc(100% - 34px))}',
      '#aio-call-root .centerpiece-inner::before{content:"";position:absolute;inset:7px;pointer-events:none;border:1px solid rgba(255,255,255,.1);',
      'clip-path:polygon(0 0,calc(100% - 28px) 0,100% 28px,100% 100%,28px 100%,0 calc(100% - 28px))}',
      '#aio-call-root .centerpiece-inner::after{content:"";position:absolute;inset:0;pointer-events:none;',
      'background:linear-gradient(-135deg,rgba(255,255,255,.88) 0,rgba(255,255,255,.88) 25px,transparent 25.5px) top right/36px 36px no-repeat,',
      'linear-gradient(45deg,rgba(255,255,255,.88) 0,rgba(255,255,255,.88) 25px,transparent 25.5px) bottom left/36px 36px no-repeat}',
      '#aio-call-root .hud-top{width:100%;display:flex;justify-content:space-between;align-items:center;padding:0 18px 0 4px;margin-bottom:20px;',
      'color:#9a9aa6;font:10px ui-monospace,monospace;letter-spacing:.18em}',
      '#aio-call-root .hud-dot{display:inline-block;width:6px;height:6px;background:#b88aff;box-shadow:0 0 8px #b88aff;margin-right:7px;vertical-align:1px}',
      '#aio-call-root .pfp-wrap{position:relative;margin-bottom:20px;filter:drop-shadow(0 8px 20px rgba(0,0,0,.75))}',
      '#aio-call-root .pfp{width:124px;height:124px;padding:1.5px;position:relative;',
      'background:linear-gradient(135deg,rgba(255,255,255,.85),rgba(255,255,255,.22) 38%,rgba(184,138,255,.45) 65%,rgba(255,255,255,.85));',
      'clip-path:polygon(0 0,calc(100% - 20px) 0,100% 20px,100% 100%,20px 100%,0 calc(100% - 20px))}',
      '#aio-call-root .pfp-inner{width:100%;height:100%;position:relative;overflow:hidden;background:#0a0a0d;',
      'clip-path:polygon(0 0,calc(100% - 20px) 0,100% 20px,100% 100%,20px 100%,0 calc(100% - 20px))}',
      '#aio-call-root .pfp-inner img{width:100%;height:100%;object-fit:cover;object-position:center 32%;display:block;filter:saturate(.85) contrast(1.05);transition:filter .25s}',
      '#aio-call-root .pfp-inner::after{content:"";position:absolute;inset:0;pointer-events:none;',
      'background:linear-gradient(180deg,transparent 60%,rgba(0,0,0,.35)),',
      'linear-gradient(-135deg,rgba(255,255,255,.9) 0,rgba(255,255,255,.9) 15px,transparent 15.5px) top right/24px 24px no-repeat,',
      'linear-gradient(45deg,rgba(255,255,255,.9) 0,rgba(255,255,255,.9) 15px,transparent 15.5px) bottom left/24px 24px no-repeat}',
      '#aio-call-root .name-label{font:700 clamp(24px,7vw,30px)/1.05 ui-monospace,monospace;letter-spacing:.14em;color:#fff}',
      '#aio-call-root .audio-sub{margin-top:9px;font:500 11px/1 ui-monospace,monospace;letter-spacing:.24em;color:#9a9aa6}',
      '#aio-call-root .hud-bottom{width:100%;display:flex;justify-content:space-between;padding:0 4px 0 18px;margin-top:22px;color:#787884;font:9px ui-monospace,monospace;letter-spacing:.16em}',
      '#aio-call-root .bottom{flex:0 0 auto;padding:6px 26px max(28px,env(safe-area-inset-bottom))}',
      '#aio-call-root .aio-call-controls{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;align-items:center;justify-items:center}',
      '#aio-call-root .control{border:0;background:transparent;color:#fff;display:flex;flex-direction:column;align-items:center;cursor:pointer;padding:0}',
      '#aio-call-root .disk{width:58px;height:58px;display:grid;place-items:center;padding:1px;',
      'background:linear-gradient(135deg,rgba(255,255,255,.42),rgba(255,255,255,.14));',
      'clip-path:polygon(0 0,calc(100% - 14px) 0,100% 14px,100% 100%,14px 100%,0 calc(100% - 14px));transition:.18s}',
      '#aio-call-root .disk-inner{width:100%;height:100%;display:grid;place-items:center;background:#0a0a0c;',
      'clip-path:polygon(0 0,calc(100% - 14px) 0,100% 14px,100% 100%,14px 100%,0 calc(100% - 14px));transition:.18s}',
      '#aio-call-root .disk svg{width:22px;height:22px;stroke:currentColor;fill:none;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}',
      '#aio-call-root .control:active .disk{transform:scale(.94)}',
      '#aio-call-root .control.active .disk{background:linear-gradient(135deg,#e0b5ff,#b88aff);color:#fff}',
      '#aio-call-root .control.active .disk-inner{background:rgba(128,82,190,.42)}',
      '#aio-call-root .control.end .disk{background:linear-gradient(135deg,#f08bb5,#b2386c);color:#fff}',
      '#aio-call-root .control.end .disk-inner{background:#7a1f45}',
      '#aio-call-root:not(.connected) .timer-wrap{display:none}',
      '#aio-call-root:not(.connected) #aio-call-mute,#aio-call-root:not(.connected) #aio-call-hold,#aio-call-root:not(.connected) #aio-call-deafen{display:none}',
      '#aio-call-root:not(.connected) .aio-call-controls{grid-template-columns:1fr}',
      '#aio-call-root .phone.ended .aio-call-controls{opacity:.35;pointer-events:none}',
      '#aio-call-root .phone.ended .timer{color:#e28bb4;box-shadow:inset 0 0 0 1px rgba(226,139,180,.45)}',
      '#aio-call-root .phone.ended .hud-dot{background:#e28bb4;box-shadow:0 0 8px #e28bb4}',
      '#aio-call-root .phone.ended .pfp-inner img{filter:saturate(.2) brightness(.68)}',
      '#aio-call-root .call-status{margin-top:10px;font:10px ui-monospace,monospace;letter-spacing:.12em;color:#8f8f99;min-height:1.2em}'
    ].join('');
    document.head.appendChild(st);
  }

  function mount() {
    injectStyle();
    document.documentElement.classList.add('aio-call-active');
    var root = document.createElement('div');
    root.id = 'aio-call-root';
    root.innerHTML =
      '<div class="phone" id="aio-call-phone">' +
      '<div class="stage">' +
      '<div class="timer-wrap"><div class="timer" id="aio-call-timer">00:00</div></div>' +
      '<div class="centerpiece"><div class="centerpiece-inner">' +
      '<div class="hud-top"><span><span class="hud-dot" id="aio-call-dot"></span>LIVE</span><span id="aio-call-hud">OPEN MIC</span></div>' +
      '<div class="pfp-wrap"><div class="pfp"><div class="pfp-inner">' +
      '<img src="./images/akari-call-pfp.jpg" alt="Akari">' +
      '</div></div></div>' +
      '<div class="name-label">Akari</div>' +
      '<div class="audio-sub">AUDIO ONLY</div>' +
      '<div class="call-status" id="aio-call-status">Connecting…</div>' +
      '<div class="hud-bottom"><span>AIO</span><span>CALL</span></div>' +
      '</div></div></div>' +
      '<footer class="bottom"><nav class="aio-call-controls" aria-label="Call controls">' +
      '<button class="control" id="aio-call-mute" aria-pressed="false" aria-label="Mute">' +
      '<span class="disk"><span class="disk-inner"><svg viewBox="0 0 24 24"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11.5v1a6.5 6.5 0 0 0 11.1 4.6M18.5 11.5v1M12 19v3M9 22h6M4 4l16 16"/></svg></span></span></button>' +
      '<button class="control" id="aio-call-hold" aria-pressed="false" aria-label="Hold">' +
      '<span class="disk"><span class="disk-inner"><svg viewBox="0 0 24 24"><path d="M8 5v14M16 5v14"/></svg></span></span></button>' +
      '<button class="control" id="aio-call-deafen" aria-pressed="false" aria-label="Deafen">' +
      '<span class="disk"><span class="disk-inner"><svg viewBox="0 0 24 24"><path d="M3 13v-2a9 9 0 0 1 18 0v2M3 13h4v7H5a2 2 0 0 1-2-2zM21 13h-4v7h2a2 2 0 0 0 2-2zM4 4l16 16"/></svg></span></span></button>' +
      '<button class="control end" id="aio-call-end" aria-label="End call">' +
      '<span class="disk"><span class="disk-inner"><svg viewBox="0 0 24 24"><path d="M4 15c4.5-4 11.5-4 16 0l-2.5 4-4-2v-2h-5v2l-4 2z"/></svg></span></span></button>' +
      '</nav></footer></div>';
    document.body.appendChild(root);

    var timerEl = document.getElementById('aio-call-timer');

    function setToggle(btn, on) {
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', String(on));
    }
    function updateHud() {
      var hud = document.getElementById('aio-call-hud');
      var st = document.getElementById('aio-call-status');
      var parts = [];
      if (state.mute) parts.push('MUTED');
      if (state.hold) parts.push('HOLD');
      if (state.deafen) parts.push('DEAFEN');
      if (hud) hud.textContent = parts.length ? parts.join(' · ') : 'OPEN MIC';
      if (st) {
        if (state.ended) st.textContent = 'Call ended';
        else if (!state.connected) st.textContent = state.loadFailed ? 'Audio Console failed to load' : 'Connecting…';
        else if (state.hold) st.textContent = 'On hold';
        else if (state.mute) st.textContent = 'Mic muted';
        else if (state.speaking && muteWhileSpeaking()) st.textContent = 'Akari speaking…';
        else st.textContent = 'Listening';
      }
      emitListenGate();
    }

    function markAc5Started() {
      markCallConnected();
      updateHud();
    }

    function markAc5Failed() {
      if (state.ended) return;
      state.loadFailed = true;
      updateHud();
    }

    state.onAc5Started = markAc5Started;
    state.onAc5Failed = markAc5Failed;
    window.addEventListener('ac5:started', state.onAc5Started);
    window.addEventListener('ac5:failed', state.onAc5Failed);

    document.getElementById('aio-call-mute').addEventListener('click', function () {
      state.mute = !state.mute;
      setToggle(this, state.mute);
      updateHud();
    });
    document.getElementById('aio-call-hold').addEventListener('click', function () {
      state.hold = !state.hold;
      setToggle(this, state.hold);
      if (state.hold) {
        try { if (window.interruptTTS) window.interruptTTS(); } catch (_) {}
      }
      updateHud();
    });
    document.getElementById('aio-call-deafen').addEventListener('click', function () {
      state.deafen = !state.deafen;
      setToggle(this, state.deafen);
      if (state.deafen) {
        try { if (window.interruptTTS) window.interruptTTS(); } catch (_) {}
      }
      updateHud();
    });
    document.getElementById('aio-call-end').addEventListener('click', endCall);

    window.addEventListener('akari:tts-start', function () {
      state.speaking = true;
      updateHud();
    });
    window.addEventListener('akari:tts-end', function () {
      state.speaking = false;
      updateHud();
    });

    // Wrap speak for deafen
    function installSpeakWrap() {
      if (typeof window.speak !== 'function') return false;
      if (window.speak.__aioCallWrapped) return true;
      state.origSpeak = window.speak;
      window.speak = function () {
        if (state.deafen || state.hold || state.ended) return;
        return state.origSpeak.apply(this, arguments);
      };
      window.speak.__aioCallWrapped = true;
      // preserve ac5 wrapper flag if present on original
      if (state.origSpeak.__ac5Wrapped) window.speak.__ac5Wrapped = true;
      return true;
    }
    if (!installSpeakWrap()) {
      var tries = 0;
      var iv = setInterval(function () {
        tries++;
        if (installSpeakWrap() || tries > 80) clearInterval(iv);
      }, 250);
    }

    // Drop transcripts while muted/hold/speaking-gated
    window.addEventListener('transcriptionComplete', function (e) {
      if (!canListen()) {
        try { e.stopImmediatePropagation(); } catch (_) {}
      }
    }, true);

    if (window.__ac5Adapter && typeof window.__ac5Adapter.ready === 'function' && window.__ac5Adapter.ready()) {
      markAc5Started();
    }
    updateHud();
    window.AkariCallUI = window.AkariCallUI || {};
    window.AkariCallUI.end = endCall;
    window.AkariCallUI.canListen = canListen;
    window.AkariCallUI.state = state;
    window.AkariCallUI.launch = launchCall;
  }

  function endCall() {
    if (state.ended) return;
    state.ended = true;
    clearInterval(state.tick);
    ss('aio_callSessionEnded', '1');
    emitListenGate();
    if (state.onAc5Started) window.removeEventListener('ac5:started', state.onAc5Started);
    if (state.onAc5Failed) window.removeEventListener('ac5:failed', state.onAc5Failed);
    var phone = document.getElementById('aio-call-phone');
    if (phone) phone.classList.add('ended');
    var st = document.getElementById('aio-call-status');
    if (st) st.textContent = 'Call ended — returning…';
    // Restore normal UI; ACv5 keeps running (wake mode on next full reload with flag still on
    // only re-enters call after a full reload without session end).
    setTimeout(function () {
      document.documentElement.classList.remove('aio-call-active');
      var root = document.getElementById('aio-call-root');
      if (root) root.remove();
      try {
        localStorage.setItem('ac5_callMode', '0');
      } catch (_) {}
      try {
        window.dispatchEvent(new CustomEvent('akari:call-ended'));
      } catch (_) {}
      // Recreate ACv5 in normal wake mode without reloading the app UI.
      try {
        var adapter = window.__ac5Adapter;
        if (adapter && typeof adapter.restart === 'function') {
          Promise.resolve(adapter.restart()).catch(function (e) {
            console.error('[AudioOnlyCall] ACv5 restart failed', e);
          });
        }
      } catch (e) {
        console.error('[AudioOnlyCall] ACv5 restart failed', e);
      }
    }, 700);
  }

  function setConnectingUi() {
    state.connected = false;
    state.loadFailed = false;
    state.secs = 0;
    if (state.tick) {
      clearInterval(state.tick);
      state.tick = null;
    }
    var root = document.getElementById('aio-call-root');
    if (root) root.classList.remove('connected');
    var timerEl = document.getElementById('aio-call-timer');
    if (timerEl) timerEl.textContent = '00:00';
    var st = document.getElementById('aio-call-status');
    if (st) st.textContent = 'Connecting…';
    var hud = document.getElementById('aio-call-hud');
    if (hud) hud.textContent = 'CONNECTING';
  }

  function startCallTimer() {
    if (state.tick || state.ended) return;
    var timerEl = document.getElementById('aio-call-timer');
    state.tick = setInterval(function () {
      if (state.hold || state.ended || !state.connected) return;
      state.secs += 1;
      var m = String(Math.floor(state.secs / 60)).padStart(2, '0');
      var s = String(state.secs % 60).padStart(2, '0');
      if (timerEl) timerEl.textContent = m + ':' + s;
    }, 1000);
  }

  function markCallConnected() {
    if (state.ended) return;
    state.connected = true;
    state.loadFailed = false;
    var root = document.getElementById('aio-call-root');
    if (root) root.classList.add('connected');
    startCallTimer();
    var st = document.getElementById('aio-call-status');
    if (st) {
      if (state.hold) st.textContent = 'On hold';
      else if (state.mute) st.textContent = 'Mic muted';
      else st.textContent = 'Listening';
    }
    var hud = document.getElementById('aio-call-hud');
    if (hud) {
      var parts = [];
      if (state.mute) parts.push('MUTED');
      if (state.hold) parts.push('HOLD');
      if (state.deafen) parts.push('DEAFEN');
      hud.textContent = parts.length ? parts.join(' · ') : 'OPEN MIC';
    }
    emitListenGate();
    try {
      window.dispatchEvent(new CustomEvent('akari:manual-listen', { detail: { source: 'call-connected' } }));
    } catch (_) {}
  }

  function waitForAc5Ready(timeoutMs) {
    timeoutMs = timeoutMs || 120000;
    return new Promise(function (resolve, reject) {
      try {
        if (window.__ac5Adapter && typeof window.__ac5Adapter.ready === 'function' && window.__ac5Adapter.ready()) {
          resolve();
          return;
        }
      } catch (_) {}
      var done = false;
      var timer = null;
      function cleanup() {
        window.removeEventListener('ac5:started', onOk);
        window.removeEventListener('ac5:failed', onFail);
        if (timer) clearTimeout(timer);
      }
      function onOk() {
        if (done) return;
        done = true;
        cleanup();
        resolve();
      }
      function onFail(e) {
        if (done) return;
        done = true;
        cleanup();
        reject(new Error((e && e.detail) || 'Audio Console failed'));
      }
      window.addEventListener('ac5:started', onOk);
      window.addEventListener('ac5:failed', onFail);
      timer = setTimeout(function () {
        try {
          if (window.__ac5Adapter && typeof window.__ac5Adapter.ready === 'function' && window.__ac5Adapter.ready()) onOk();
          else onFail({ detail: 'Audio Console timeout' });
        } catch (_) {
          onFail({ detail: 'Audio Console timeout' });
        }
      }, timeoutMs);
    });
  }

  function launchCall() {
    try { sessionStorage.removeItem('aio_callSessionEnded'); } catch (_) {}
    try { localStorage.setItem('ac5_callMode', '1'); } catch (_) {}

    state.ended = false;
    state.mute = false;
    state.hold = false;
    state.deafen = false;
    state.speaking = false;

    // Ensure overlay exists (same DOM as cold start)
    if (!document.getElementById('aio-call-root')) {
      if (document.body) mount();
      else {
        document.addEventListener('DOMContentLoaded', function () {
          mount();
          launchCall();
        });
        return;
      }
    } else {
      document.documentElement.classList.add('aio-call-active');
      var phone = document.getElementById('aio-call-phone');
      if (phone) phone.classList.remove('ended');
      ['aio-call-mute', 'aio-call-hold', 'aio-call-deafen'].forEach(function (id) {
        var b = document.getElementById(id);
        if (b) { b.classList.remove('active'); b.setAttribute('aria-pressed', 'false'); }
      });
    }

    // Match initial load: Connecting… until ACv5 is ready; timer stays hidden/zeroed
    setConnectingUi();
    emitListenGate();

    var boot = Promise.resolve();
    try {
      var adapter = window.__ac5Adapter;
      // Rebuild console in call-mode policy when possible (same as first load with the setting on)
      if (adapter && typeof adapter.restart === 'function') {
        boot = Promise.resolve(adapter.restart());
      }
    } catch (e) {
      console.warn('[AudioOnlyCall] restart before call failed', e);
    }

    boot.then(function () {
      return waitForAc5Ready();
    }).then(function () {
      if (state.ended) return;
      markCallConnected();
    }).catch(function (err) {
      if (state.ended) return;
      state.loadFailed = true;
      var st = document.getElementById('aio-call-status');
      if (st) st.textContent = 'Audio Console failed to load';
      console.error('[AudioOnlyCall] wait for AC failed', err);
    });
  }

  window.AkariCallUI = window.AkariCallUI || {};
  window.AkariCallUI.launch = launchCall;
  window.AkariCallUI.end = function () {
    if (typeof endCall === 'function') endCall();
  };

  // Auto-enter only when setting is on and this tab has not hung up
  var auto = (ls('aio_audioOnlyCall') === '1' || ls('aio_audioOnlyCall') === 'true')
    && ss('aio_callSessionEnded') !== '1';
  if (auto) {
    try { localStorage.setItem('ac5_callMode', '1'); } catch (_) {}
    if (document.body) mount();
    else document.addEventListener('DOMContentLoaded', mount);
  }
})();
