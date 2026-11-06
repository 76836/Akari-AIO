/**
 * AIO thinking signal (marimba loop)
 * Start: when "Akari is thinking..." typing status is shown
 * Stop: when Piper / speak begins playing
 * Independent of Audio Console version — does not touch wake scripts.
 */
(function () {
  'use strict';
  if (window.__aioThinkingSignalInstalled) return;
  window.__aioThinkingSignalInstalled = true;

  function enabled() {
    try {
      var v = localStorage.getItem('aio_thinkingSignal');
      return v === '1' || v === 'true';
    } catch (_) {
      return false;
    }
  }

  var ctx = null;
  var master = null;
  var timer = null;
  var gen = 0;
  var active = false;

  function midi(n) {
    return 440 * Math.pow(2, (n - 69) / 12);
  }

  function ensure() {
    if (ctx) return ctx;
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    ctx = new AC();
    master = ctx.createGain();
    master.gain.value = 0;
    master.connect(ctx.destination);
    return ctx;
  }

  function kill() {
    gen++;
    active = false;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (ctx && master) {
      try {
        master.gain.cancelScheduledValues(ctx.currentTime);
        master.gain.setValueAtTime(0, ctx.currentTime);
      } catch (_) {}
      try {
        master.disconnect();
      } catch (_) {}
      master = ctx.createGain();
      master.gain.value = 0;
      master.connect(ctx.destination);
    }
  }

  function note(c, dest, t, o) {
    var osc = c.createOscillator();
    var g = c.createGain();
    var f = c.createBiquadFilter();
    osc.type = o.type || 'sine';
    osc.frequency.setValueAtTime(o.f, t);
    f.type = 'lowpass';
    f.frequency.setValueAtTime(o.lp || 5000, t);
    var vol = (o.vol || 0.5) * 0.55;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, vol), t + (o.a || 0.005));
    g.gain.exponentialRampToValueAtTime(0.0001, t + (o.dur || 0.3));
    osc.connect(f);
    f.connect(g);
    g.connect(dest);
    osc.start(t);
    osc.stop(t + (o.dur || 0.3) + 0.05);
  }

  function start() {
    if (!enabled()) return;
    if (active) return;
    kill();
    active = true;
    var my = gen;
    var c = ensure();
    if (!c) return;
    var go = function () {
      if (my !== gen || !active) return;
      if (!master) return;
      try {
        master.gain.setValueAtTime(0.65, c.currentTime);
      } catch (_) {}
      // lowMarimba-style loop
      var m = [0, 7, 3, 10, 7, 12, 3, 7];
      var i = 0;
      var nextT = c.currentTime + 0.08;
      function tick() {
        if (my !== gen || !active) return;
        var now = c.currentTime;
        while (nextT < now + 0.12) {
          var f = midi(33 + m[i % 8] + (i % 32 >= 16 ? 5 : 0));
          note(c, master, nextT, { f: f, dur: 0.5, vol: 0.7, a: 0.003 });
          note(c, master, nextT, { type: 'triangle', f: f * 2, dur: 0.25, vol: 0.2, a: 0.002, lp: 1500 });
          note(c, master, nextT, { f: f * 6, dur: 0.05, vol: 0.06, a: 0.001 });
          nextT += i % 8 === 7 ? 0.55 : 0.2;
          i++;
        }
        timer = setTimeout(tick, 50);
      }
      tick();
      console.log('[thinkingSignal] on');
    };
    if (c.state === 'running') go();
    else c.resume().then(go).catch(function () {});
  }

  function stop(ms) {
    if (!active && !ctx) return;
    if (ms === 0) {
      kill();
      return;
    }
    var c = ctx;
    var my = gen;
    active = false;
    var dur = (ms != null ? ms : 500) / 1000;
    if (c && master) {
      try {
        var t0 = c.currentTime;
        master.gain.cancelScheduledValues(t0);
        master.gain.setValueAtTime(Math.max(0.0001, master.gain.value || 0.65), t0);
        master.gain.linearRampToValueAtTime(0.0001, t0 + dur);
      } catch (_) {}
      setTimeout(function () {
        if (my === gen) kill();
      }, (ms != null ? ms : 500) + 50);
    } else {
      kill();
    }
    console.log('[thinkingSignal] off');
  }

  function unlock() {
    var c = ensure();
    if (c && c.state !== 'running') c.resume().catch(function () {});
  }
  ['pointerdown', 'click', 'keydown', 'touchstart'].forEach(function (ev) {
    window.addEventListener(ev, unlock, { passive: true, capture: true });
  });

  window.AioThinkingSignal = { start: start, stop: stop, kill: kill };

  // Start when status shows typing / thinking
  window.addEventListener('akari:typing', function (e) {
    var name = e && e.detail && e.detail.name;
    if (name) start();
    else stop(400);
  });

  // Stop when spoken reply begins (Piper / any TTS)
  window.addEventListener('akari:tts-start', function () {
    stop(600);
  });
  window.addEventListener('akari:tts-end', function () {
    /* thinking should already be stopped; no-op */
  });

  function wrapSpeak() {
    if (typeof window.speak !== 'function' || window.speak.__aioSignalWrapped) {
      return typeof window.speak === 'function';
    }
    var orig = window.speak;
    window.speak = function () {
      try {
        window.dispatchEvent(new CustomEvent('akari:tts-start'));
      } catch (_) {}
      stop(600);
      return orig.apply(this, arguments);
    };
    window.speak.__aioSignalWrapped = true;
    return true;
  }
  if (!wrapSpeak()) {
    var tries = 0;
    var iv = setInterval(function () {
      if (wrapSpeak() || ++tries > 40) clearInterval(iv);
    }, 500);
  }

  // PiperTTS-int8 may expose window.tts.speak
  function wrapTts() {
    if (!window.tts || typeof window.tts.speak !== 'function' || window.tts.speak.__aioSignalWrapped) {
      return !!(window.tts && window.tts.speak);
    }
    var o = window.tts.speak.bind(window.tts);
    window.tts.speak = function () {
      try {
        window.dispatchEvent(new CustomEvent('akari:tts-start'));
      } catch (_) {}
      stop(600);
      return o.apply(null, arguments);
    };
    window.tts.speak.__aioSignalWrapped = true;
    return true;
  }
  var ttries = 0;
  var tiv = setInterval(function () {
    if (wrapTts() || ++ttries > 60) clearInterval(tiv);
  }, 500);
})();
