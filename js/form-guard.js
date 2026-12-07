/* The AI Collective — Cloudflare Turnstile helper for the site's forms.
   The newsletter form (homepage), the slide-in newsletter popup and the
   AI Solutions intake form all post JSON to the Node API, so each one renders
   its Turnstile widget explicitly and sends the token as
   "cf-turnstile-response". Each widget is reset after every attempt because
   Turnstile tokens are single-use. */
(function () {
  // Public Turnstile sitekey (safe to commit). The matching secret lives only
  // in the API service environment on the server.
  var SITEKEY = '0x4AAAAAAGkzFf1ZNUt89sVb';

  var readyQueue = [];
  var ready = false;

  function flush() {
    if (ready) return;
    if (!(window.turnstile && typeof window.turnstile.render === 'function')) return;
    ready = true;
    var q = readyQueue;
    readyQueue = [];
    q.forEach(function (fn) { try { fn(); } catch (e) {} });
  }

  // Called by the Turnstile script (?onload=aicTurnstileReady).
  window.aicTurnstileReady = flush;

  // Fallback if the onload callback fired before this file ran.
  var poll = setInterval(function () {
    flush();
    if (ready) clearInterval(poll);
  }, 200);
  setTimeout(function () { clearInterval(poll); }, 30000);

  function whenReady(fn) {
    if (ready) { fn(); return; }
    readyQueue.push(fn);
    flush();
  }

  function theme() {
    var t = document.documentElement.getAttribute('data-theme');
    return t === 'light' || t === 'dark' ? t : 'auto';
  }

  // Renders a widget into `el`. Returns a handle:
  //   getToken() -> string ('' if not solved yet)
  //   reset()    -> ask for a fresh token
  function render(el, action) {
    var handle = { id: null, pendingReset: false };
    if (!el || !SITEKEY) {
      handle.getToken = function () { return ''; };
      handle.reset = function () {};
      return handle;
    }
    whenReady(function () {
      try {
        handle.id = window.turnstile.render(el, {
          sitekey: SITEKEY,
          action: action,
          theme: theme(),
          size: 'flexible',
        });
        if (handle.pendingReset) { handle.pendingReset = false; reset(); }
      } catch (e) {}
    });
    function reset() {
      if (handle.id === null) { handle.pendingReset = true; return; }
      try { window.turnstile.reset(handle.id); } catch (e) {}
    }
    handle.getToken = function () {
      if (handle.id === null) return '';
      try { return window.turnstile.getResponse(handle.id) || ''; } catch (e) { return ''; }
    };
    handle.reset = reset;
    return handle;
  }

  function honeypotValue(form) {
    var hp = form && form.querySelector('input[name="aic_hp"]');
    return hp ? hp.value : '';
  }

  window.AICFormGuard = {
    sitekey: SITEKEY,
    render: render,
    honeypotValue: honeypotValue,
    VERIFY_MSG: "We couldn't verify this request. Please wait a moment for the security check to finish, then try again.",
  };
})();
