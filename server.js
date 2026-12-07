// server.js — AI Collective backend (port 8000)
// Captures newsletter signups + "Tell us what you want AI to do" intake.
// Stores every signup to CSV on disk (never lose a lead) and emails a
// notification via Resend. Runs standalone on the droplet with a real
// RESEND_API_KEY, or behind Computer's custom-cred proxy in dev.
const express = require('express');
const fs = require('fs');
const path = require('path');
const app = express();
app.use(express.json({ limit: '256kb' }));

// --- Storage: append-only CSVs on disk ---
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) {}
const SUBS_CSV = path.join(DATA_DIR, 'subscribers.csv');
const INTAKE_CSV = path.join(DATA_DIR, 'intake.csv');
if (!fs.existsSync(SUBS_CSV)) fs.writeFileSync(SUBS_CSV, 'timestamp,email,source,ip\n');
if (!fs.existsSync(INTAKE_CSV)) fs.writeFileSync(INTAKE_CSV, 'timestamp,name,email,business,describe,newsletter,ip\n');

function csvCell(s = '') {
  const v = String(s).replace(/\r?\n/g, ' ').replace(/"/g, '""');
  return `"${v}"`;
}
function appendCsv(file, cells) {
  try { fs.appendFileSync(file, cells.map(csvCell).join(',') + '\n'); return true; }
  catch (e) { console.error('[store] write failed', e); return false; }
}

// --- Resend config ---
const CRED_URL = process.env.CUSTOM_CRED_API_RESEND_COM_URL || '';
const CRED_TOKEN = process.env.CUSTOM_CRED_API_RESEND_COM_TOKEN || '';
const USE_CRED_PROXY = !!(CRED_URL && CRED_TOKEN);
const RESEND_API_KEY = process.env.RESEND_API_KEY || '';
const CAN_SEND = USE_CRED_PROXY || !!RESEND_API_KEY;
const TO_EMAIL = process.env.INTAKE_TO_EMAIL || 'joelwfm@gmail.com';
const FROM_EMAIL = process.env.INTAKE_FROM_EMAIL || 'The AI Collective <info@aicollective.biz>';
if (USE_CRED_PROXY) console.log('[server] using custom-cred pass-through for Resend');
if (RESEND_API_KEY) console.log('[server] using direct Resend API key');
if (!CAN_SEND) console.log('[server] no send credential — capturing to CSV only');

// CORS
app.use((req, res, next) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

function esc(s = '') {
  return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}
function clientIp(req) {
  return (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '';
}
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

// ===== Bot protection =====
// 1. Cloudflare Turnstile: the browser sends a single-use token, which we
//    redeem at Siteverify. Fail closed: missing token, failed check, wrong
//    action, unexpected hostname, network error or missing config => reject.
// 2. Honeypot: a hidden field people never fill in.
// 3. Reserved / test email domains that cannot receive mail.
const TURNSTILE_SECRET = (process.env.TURNSTILE_SECRET || '').trim();
const TURNSTILE_HOSTNAMES = new Set(
  (process.env.TURNSTILE_HOSTNAMES || '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean),
);
if (!TURNSTILE_SECRET) console.warn('[server] TURNSTILE_SECRET missing — form submissions will be rejected');
if (TURNSTILE_HOSTNAMES.size === 0) console.warn('[server] TURNSTILE_HOSTNAMES missing — form submissions will be rejected');

const VERIFY_ERROR = "We couldn't verify this request. Please refresh the page and try again.";
const RESERVED_EMAIL_ERROR = 'Please use a real email address we can reply to.';

function turnstileRemoteIp(req) {
  // Behind Cloudflare + Caddy: CF-Connecting-IP is the visitor.
  return String(req.headers['cf-connecting-ip'] || '').trim() || clientIp(req);
}

async function verifyTurnstile(req, expectedAction) {
  const body = req.body || {};
  const token = body['cf-turnstile-response'];
  if (typeof token !== 'string' || token.length === 0 || token.length > 2048) return false;
  if (!TURNSTILE_SECRET || TURNSTILE_HOSTNAMES.size === 0) return false;
  let result;
  try {
    const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      signal: AbortSignal.timeout(10_000),
      body: new URLSearchParams({
        secret: TURNSTILE_SECRET,
        response: token,
        remoteip: turnstileRemoteIp(req),
      }),
    });
    if (!r.ok) throw new Error(`siteverify ${r.status}`);
    result = await r.json();
  } catch (err) {
    console.error('[turnstile] siteverify request failed:', err && err.message);
    return false;
  }
  const hostname = String((result && result.hostname) || '').toLowerCase();
  if (!result || result.success !== true || result.action !== expectedAction || !TURNSTILE_HOSTNAMES.has(hostname)) {
    console.log('[turnstile] rejected', JSON.stringify({
      success: !!(result && result.success),
      action: result && result.action,
      hostname,
      errors: result && result['error-codes'],
    }));
    return false;
  }
  return true;
}

function honeypotFilled(req) {
  const v = req.body && req.body.aic_hp;
  if (v === undefined || v === null) return false;
  return String(v).trim().length > 0;
}

// RFC 2606 / RFC 6761 reserved names: example.com/.org/.net, .test, .invalid,
// .example, localhost. Subdomains of these are reserved too.
const RESERVED_DOMAINS = ['example.com', 'example.org', 'example.net', 'test', 'invalid', 'example', 'localhost'];
function isReservedEmailDomain(email) {
  const at = String(email).lastIndexOf('@');
  if (at < 0) return false;
  const domain = String(email).slice(at + 1).trim().toLowerCase().replace(/\.+$/, '');
  return RESERVED_DOMAINS.some((r) => domain === r || domain.endsWith('.' + r));
}

// Returns an HTTP status + error message if the request should be rejected
// before any capture or email, otherwise null.
async function botCheck(req, expectedAction) {
  if (honeypotFilled(req)) {
    console.log('[bot] honeypot filled on', req.path);
    return { status: 400, error: VERIFY_ERROR };
  }
  if (!(await verifyTurnstile(req, expectedAction))) {
    return { status: 403, error: VERIFY_ERROR };
  }
  return null;
}

async function sendEmail({ to, subject, html, text, replyTo }) {
  if (!CAN_SEND) { console.log('[email] (no cred) would send:', subject); return { ok: true, mock: true }; }
  const headers = { 'Content-Type': 'application/json' };
  let endpoint;
  if (USE_CRED_PROXY) {
    endpoint = `${CRED_URL.replace(/\/$/, '')}/emails`;
    headers['x-api-key'] = CRED_TOKEN;
  } else {
    endpoint = 'https://api.resend.com/emails';
    headers['Authorization'] = `Bearer ${RESEND_API_KEY}`;
  }
  const body = { from: FROM_EMAIL, to: [to], subject, html, text };
  if (replyTo) body.reply_to = replyTo;
  const r = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(body) });
  if (!r.ok) { const d = await r.text(); console.error('[email] Resend error', r.status, d); return { ok: false }; }
  return { ok: true };
}

// ===== Newsletter subscribe =====
app.post('/api/subscribe', async (req, res) => {
  const email = String((req.body && req.body.email) || '').trim();
  const source = String((req.body && req.body.source) || 'site').trim().slice(0, 40);
  if (!EMAIL_RE.test(email)) return res.status(400).json({ ok: false, error: 'Please enter a valid email.' });
  if (isReservedEmailDomain(email)) return res.status(400).json({ ok: false, error: RESERVED_EMAIL_ERROR });
  const blocked = await botCheck(req, 'newsletter');
  if (blocked) return res.status(blocked.status).json({ ok: false, error: blocked.error });

  const ts = new Date().toISOString();
  appendCsv(SUBS_CSV, [ts, email, source, clientIp(req)]);   // capture FIRST — never lose it
  console.log('[subscribe]', email, source);

  // Notify you (best-effort; capture already saved)
  sendEmail({
    to: TO_EMAIL,
    subject: `New subscriber: ${email}`,
    html: `<div style="font-family:system-ui,sans-serif"><h2 style="color:#ff2d95;margin:0 0 6px">New newsletter subscriber</h2><p style="font-size:15px"><strong>${esc(email)}</strong></p><p style="color:#888;font-size:13px">Source: ${esc(source)} · ${esc(ts)}</p></div>`,
    text: `New subscriber: ${email} (source: ${source}, ${ts})`,
  }).catch(() => {});

  return res.json({ ok: true });
});

// ===== Intake form =====
app.post('/api/intake', async (req, res) => {
  const { name = '', email = '', business = '', describe = '', consent = false } = req.body || {};
  if (!describe.trim() || describe.trim().length < 10)
    return res.status(400).json({ ok: false, error: 'Please describe what you want AI to do (at least a sentence).' });
  if (!EMAIL_RE.test(email.trim()))
    return res.status(400).json({ ok: false, error: 'Please enter a valid email so we can reply.' });
  if (isReservedEmailDomain(email.trim()))
    return res.status(400).json({ ok: false, error: RESERVED_EMAIL_ERROR });
  const blocked = await botCheck(req, 'intake');
  if (blocked) return res.status(blocked.status).json({ ok: false, error: blocked.error });

  const ts = new Date().toISOString();
  appendCsv(INTAKE_CSV, [ts, name, email, business, describe, consent ? 'yes' : 'no', clientIp(req)]);
  if (consent) appendCsv(SUBS_CSV, [ts, email.trim(), 'intake-optin', clientIp(req)]);

  const submittedAt = new Date().toLocaleString('en-CA', { timeZone: 'America/Regina' });
  const html = `
    <div style="font-family:system-ui,sans-serif;max-width:600px;margin:0 auto">
      <h2 style="color:#ff2d95;margin:0 0 4px">New AI Collective request</h2>
      <p style="color:#666;margin:0 0 20px;font-size:13px">Submitted ${esc(submittedAt)} (Regina time)</p>
      <table style="width:100%;border-collapse:collapse;font-size:14px">
        <tr><td style="padding:8px 0;color:#888;width:120px">Name</td><td style="padding:8px 0"><strong>${esc(name) || '—'}</strong></td></tr>
        <tr><td style="padding:8px 0;color:#888">Email</td><td style="padding:8px 0"><a href="mailto:${esc(email)}">${esc(email)}</a></td></tr>
        <tr><td style="padding:8px 0;color:#888">Business</td><td style="padding:8px 0">${esc(business) || '—'}</td></tr>
        <tr><td style="padding:8px 0;color:#888;vertical-align:top">Newsletter</td><td style="padding:8px 0">${consent ? 'Yes — opted in' : 'No'}</td></tr>
      </table>
      <h3 style="margin:22px 0 6px;color:#111">What they want AI to do</h3>
      <div style="white-space:pre-wrap;background:#f6f4fb;border-left:3px solid #00b3cc;padding:14px 16px;border-radius:8px;font-size:14px;line-height:1.6;color:#222">${esc(describe)}</div>
      <p style="color:#aaa;font-size:12px;margin-top:24px">Sent from the aicollective.biz intake form · Reply directly to reach ${esc(email)}.</p>
    </div>`;
  const text = `New AI Collective request (${submittedAt} Regina)\n\nName: ${name || '—'}\nEmail: ${email}\nBusiness: ${business || '—'}\nNewsletter opt-in: ${consent ? 'Yes' : 'No'}\n\nWhat they want AI to do:\n${describe}`;

  const r = await sendEmail({ to: TO_EMAIL, subject: `AI request from ${name || business || email}`, html, text, replyTo: email }).catch(() => ({ ok: false }));
  // Capture already saved to CSV, so always succeed for the visitor.
  return res.json({ ok: true, emailed: !!r.ok });
});

app.get('/api/health', (req, res) => res.json({ ok: true, canSend: CAN_SEND, subs: fs.existsSync(SUBS_CSV) }));

// Read-only subscriber count + list for the notification checker.
// Protected by NOTIFY_TOKEN, which MUST be set in the service environment.
// There is deliberately no fallback: if the token is missing or too short the
// endpoint is disabled (fails closed) rather than guarded by a guessable value.
// Send the token as "Authorization: Bearer <token>" (preferred, stays out of
// access logs) or, for the existing checker, as ?token=<token>.
const crypto = require('crypto');
const NOTIFY_TOKEN = (process.env.NOTIFY_TOKEN || '').trim();
const NOTIFY_ENABLED = NOTIFY_TOKEN.length >= 24;
if (!NOTIFY_ENABLED) console.warn('[server] NOTIFY_TOKEN missing or shorter than 24 chars — /api/subscribers is disabled');
function tokenMatches(given) {
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(NOTIFY_TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
app.get('/api/subscribers', (req, res) => {
  if (!NOTIFY_ENABLED) return res.status(503).json({ ok: false, error: 'disabled' });
  const auth = String(req.headers.authorization || '');
  const given = auth.startsWith('Bearer ') ? auth.slice(7).trim() : (req.query.token || '');
  if (!tokenMatches(given)) return res.status(403).json({ ok: false });
  let rows = [];
  try {
    const raw = fs.readFileSync(SUBS_CSV, 'utf8').trim().split('\n');
    rows = raw.slice(1).filter(Boolean).map(line => {
      const m = line.match(/^"([^"]*)","([^"]*)","([^"]*)","([^"]*)"/);
      return m ? { timestamp: m[1], email: m[2], source: m[3] } : null;
    }).filter(Boolean);
  } catch (e) {}
  res.json({ ok: true, count: rows.length, subscribers: rows });
});

const PORT = process.env.PORT || 8000;
if (require.main === module) {
  app.listen(PORT, '0.0.0.0', () => console.log('AI Collective server listening on ' + PORT));
}
module.exports = app;
