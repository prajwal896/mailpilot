import dotenv from 'dotenv';
import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MongoClient } from 'mongodb';

const here = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(here, '.env') });
const { PORT = 5000, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, APP_PASSWORD, MONGODB_URI } = process.env;
const CLIENT_URL = process.env.CLIENT_URL || '';
const REDIRECT = process.env.GOOGLE_REDIRECT_URI || `http://localhost:${PORT}/auth/google/callback`;
const sleep = (ms) => new Promise((s) => setTimeout(s, ms));

/* ---------- MongoDB (data survives redeploys) ---------- */
if (!MONGODB_URI) { console.error('MONGODB_URI is missing. Add it to backend/.env or your host environment variables.'); process.exit(1); }
const mongo = new MongoClient(MONGODB_URI);
await mongo.connect();
// DB name stays "mailpilot" even though the app is now MailForU, so existing data is kept.
const M = mongo.db(process.env.MONGODB_DB || 'mailpilot');
const strip = ({ _id, ...r }) => r;
const db = { accounts: [], emails: {}, styles: {} };
db.accounts = (await M.collection('accounts').find().toArray()).map(strip);
(await M.collection('emails').find().toArray()).forEach((d) => { db.emails[d._id] = strip(d); });
(await M.collection('styles').find().toArray()).forEach((d) => { db.styles[d._id] = d.text; });
console.log(`MongoDB connected: ${db.accounts.length} accounts, ${Object.keys(db.emails).length} emails`);
const bulk = (col, docs, key) => (docs.length ? M.collection(col).bulkWrite(docs.map((d) => ({ replaceOne: { filter: { _id: d[key] }, replacement: d, upsert: true } }))) : null);
const saveAcc = (a) => bulk('accounts', [{ email: a.email, refresh: a.refresh }], 'email'); // access tokens are never stored
const saveEmails = (l) => bulk('emails', l, 'id');
const KEY = Buffer.from(process.env.TOKEN_ENCRYPTION_KEY || '0'.repeat(64), 'hex');
const enc = (t) => {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const d = Buffer.concat([c.update(t, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), d].map((b) => b.toString('base64')).join('.');
};
const dec = (s) => {
  const [iv, tag, d] = s.split('.').map((x) => Buffer.from(x, 'base64'));
  const c = crypto.createDecipheriv('aes-256-gcm', KEY, iv);
  c.setAuthTag(tag);
  return Buffer.concat([c.update(d), c.final()]).toString('utf8');
};

/* ---------- Google OAuth + Gmail REST ---------- */
const SCOPES = 'openid email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.compose';
async function tokenReq(p) {
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_CLIENT_SECRET, ...p }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error_description || j.error);
  return j;
}
async function token(acc) {
  if (acc.access && Date.now() < acc.expiry) return acc.access;
  const j = await tokenReq({ grant_type: 'refresh_token', refresh_token: dec(acc.refresh) });
  acc.access = j.access_token;
  acc.expiry = Date.now() + (j.expires_in - 60) * 1000;
  return acc.access;
}
async function gmail(acc, p, opts = {}) {
  const r = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/' + p, {
    ...opts,
    headers: { Authorization: 'Bearer ' + (await token(acc)), 'Content-Type': 'application/json' },
  });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error?.message || 'Gmail error');
  return j;
}
const b64 = (s) => Buffer.from(s, 'base64url').toString('utf8');
function bodyOf(payload) {
  let text = '', html = '';
  (function walk(x) {
    if (x.mimeType === 'text/plain' && x.body?.data) text += b64(x.body.data);
    else if (x.mimeType === 'text/html' && x.body?.data) html += b64(x.body.data);
    (x.parts || []).forEach(walk);
  })(payload);
  return (text || html.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ')).trim();
}
const hdr = (m, n) => m.payload.headers.find((h) => h.name.toLowerCase() === n)?.value || '';
const parse = (m, account) => ({
  id: account + ':' + m.id, account, threadId: m.threadId, from: hdr(m, 'from'), subject: hdr(m, 'subject') || '(no subject)',
  messageId: hdr(m, 'message-id'), date: +m.internalDate, snippet: m.snippet || '', body: bodyOf(m.payload).slice(0, 6000),
});
const dayAfter = (d) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + 1); return x.toISOString().slice(0, 10); };
async function fetchNew(acc, { from, to } = {}) {
  // Default: latest 30 inbox emails. With a date range: up to 100 emails in that range.
  let q = 'in:inbox';
  if (from) q += ` after:${from.replaceAll('-', '/')}`;
  if (to) q += ` before:${dayAfter(to).replaceAll('-', '/')}`; // Gmail "before" is exclusive, so add a day to include the end date
  const max = from || to ? 100 : 30;
  const l = await gmail(acc, `messages?maxResults=${max}&q=${encodeURIComponent(q)}`);
  const ids = (l.messages || []).map((m) => m.id).filter((id) => !db.emails[acc.email + ':' + id]);
  const out = [];
  for (let i = 0; i < ids.length; i += 10) { // chunked so Gmail quota is not hit by 100 parallel calls
    out.push(...await Promise.all(ids.slice(i, i + 10).map((id) => gmail(acc, `messages/${id}?format=full`).then((m) => parse(m, acc.email)))));
  }
  return out;
}

/* ---------- Gemini (multi-key rotation, so rate limits do not stop the app) ---------- */
// Set GEMINI_API_KEYS to a comma-separated list of keys (ideally from different
// Google Cloud projects, since free quota is per project). GEMINI_API_KEY also works.
const GEMINI_KEYS = [...new Set([...(process.env.GEMINI_API_KEYS || '').split(','), process.env.GEMINI_API_KEY]
  .map((s) => (s || '').trim()).filter(Boolean))];
if (!GEMINI_KEYS.length) console.error('Warning: no Gemini API key set (GEMINI_API_KEYS or GEMINI_API_KEY). AI features will fail.');
console.log(`Gemini keys loaded: ${GEMINI_KEYS.length}`);
const GBASE = 'https://generativelanguage.googleapis.com/v1beta/';
let MODEL = process.env.GEMINI_MODEL || '';
let modelCandidates = null; // ordered fallbacks, built from the models list
const coolUntil = new Map(); // key -> timestamp when it can be used again
let keyCursor = 0;
function nextKey() {
  for (let i = 0; i < GEMINI_KEYS.length; i++) {
    const k = GEMINI_KEYS[(keyCursor + i) % GEMINI_KEYS.length];
    if ((coolUntil.get(k) || 0) <= Date.now()) { keyCursor = (keyCursor + i + 1) % GEMINI_KEYS.length; return k; }
  }
  return null;
}
async function pickModels(key) {
  const j = await (await fetch(GBASE + 'models?pageSize=200', { headers: { 'x-goog-api-key': key } })).json();
  const names = (j.models || [])
    .filter((m) => m.supportedGenerationMethods?.includes('generateContent') && /flash/.test(m.name)
      && !/image|tts|live|audio|thinking|exp|vision|robotics|computer|preview|omni|latest/.test(m.name))
    .map((m) => m.name.replace('models/', ''));
  if (!names.length) throw new Error(j.error?.message || 'No Gemini flash model available for this key');
  // Tested 5 Dec 2026 on a new project: gemini-2.5-flash returns 404 ("no longer
  // available to new users") and the newest flash can hang. 3.5-flash works well;
  // 3.5-flash-lite is the fallback. Then remaining stable flash, newest first.
  const ver = (n) => (n.match(/(\d+)\.(\d+)/) || [0, 0, 0]).slice(1).map(Number);
  const byVerDesc = (a, b) => ver(b)[0] - ver(a)[0] || ver(b)[1] - ver(a)[1];
  const preferred = ['gemini-3.5-flash', 'gemini-3.5-flash-lite'].filter((n) => names.includes(n));
  const rest = names.filter((n) => !preferred.includes(n) && !/lite/.test(n)).sort(byVerDesc);
  const lites = names.filter((n) => !preferred.includes(n) && /lite/.test(n)).sort(byVerDesc);
  modelCandidates = [...preferred, ...rest, ...lites];
  MODEL = modelCandidates[0];
  console.log('Using Gemini model:', MODEL, '(fallbacks:', modelCandidates.slice(1, 4).join(', ') + ')');
  return MODEL;
}
async function gem(prompt, json = false) {
  if (!GEMINI_KEYS.length) throw new Error('No Gemini API key configured');
  let lastErr = new Error('Gemini unavailable');
  for (let round = 0; round < 6; round++) {
    const key = nextKey();
    if (!key) { // every key is cooling down; wait for the earliest one, then retry
      const wait = Math.min(...GEMINI_KEYS.map((k) => coolUntil.get(k) || 0)) - Date.now();
      await sleep(Math.max(1000, Math.min(wait + 500, 70000)));
      continue;
    }
    try {
      if (!MODEL) await pickModels(key);
      const r = await fetch(`${GBASE}models/${MODEL}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        signal: AbortSignal.timeout(90000),
        // thinkingBudget 0 makes analysis batches ~3x faster (tested); chat/drafts keep default.
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: json ? { responseMimeType: 'application/json', temperature: 0.2, thinkingConfig: { thinkingBudget: 0 } } : { temperature: 0.7 } }),
      });
      const j = await r.json().catch(() => ({}));
      if (r.status === 429) { // rate limited on this key: cool it down and rotate to the next key at once
        coolUntil.set(key, Date.now() + 65000);
        lastErr = new Error('Gemini rate limit (429), rotated key');
        console.error(lastErr.message);
        continue;
      }
      if (r.status === 400 && /API_KEY_INVALID|API key not valid/.test(j.error?.message || '')) {
        coolUntil.set(key, Date.now() + 10 * 60 * 1000);
        lastErr = new Error('A Gemini API key is invalid, rotated key');
        console.error(lastErr.message);
        continue;
      }
      if (r.status === 404) { // model not available to this project: drop it and use the next candidate
        console.error(`Model ${MODEL} unavailable (404), falling back`);
        modelCandidates = (modelCandidates || []).filter((n) => n !== MODEL);
        MODEL = modelCandidates[0] || '';
        if (MODEL) console.log('Using Gemini model:', MODEL);
        continue;
      }
      if (!r.ok) throw new Error(j.error?.message || 'Gemini error ' + r.status);
      const t = (j.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('').trim();
      return json ? JSON.parse(t.replace(/^```json|```$/g, '').trim()) : t;
    } catch (e) {
      lastErr = e;
      if (round < 5) await sleep(1500 * (round + 1));
    }
  }
  throw lastErr;
}

const CATS = ['Placements', 'Academics', 'Finance', 'Social', 'Promotions', 'Spam'];
async function analyze(list) {
  for (let i = 0; i < list.length; i += 8) {
    if (i) await sleep(1500); // pace batch calls so per-minute quota is not hit
    const batch = list.slice(i, i + 8);
    const prompt = `You analyse emails for an Indian college student. Today is ${new Date().toDateString()}.
Return a JSON array with one object per email (same order) with keys:
id, category (${CATS.join('|')}), priority (High|Medium|Low), needs_reply (boolean, a real person expects an answer), reason (max 14 words: why this priority, mention deadline or sender), company (string|null), role (string|null), eligibility (string|null), deadline (YYYY-MM-DD|null), link (most relevant URL|null), action (short imperative like "Fill the form", or null).
Rules: jobs, internships, OAs, interviews = Placements; marketing = Promotions; scams or fake offers asking money = Spam; High only if a deadline is within 3 days or a professor/recruiter/person awaits a reply.
Emails: ${JSON.stringify(batch.map((e) => ({ id: e.id, from: e.from, subject: e.subject, date: new Date(e.date).toDateString(), body: e.body.slice(0, 1000) })))}`;
    let out = [];
    try { out = await gem(prompt, true); } catch (e) { console.error('analyze:', e.message); }
    if (!Array.isArray(out)) out = [];
    batch.forEach((e) => {
      const a = out.find((x) => x.id === e.id);
      e.analyzed = !!a;
      e.a = {
        category: CATS.includes(a?.category) ? a.category : 'Promotions',
        priority: ['High', 'Medium', 'Low'].includes(a?.priority) ? a.priority : 'Low',
        needs_reply: !!a?.needs_reply, reason: a?.reason || 'Not analysed yet. Press Sync to retry.',
        company: a?.company || null, role: a?.role || null, eligibility: a?.eligibility || null,
        deadline: /^\d{4}-\d{2}-\d{2}$/.test(a?.deadline || '') ? a.deadline : null, link: a?.link || null, action: a?.action || null,
      };
    });
  }
}

/* ---------- voice style + drafts ---------- */
async function styleOf(acc) {
  if (db.styles[acc.email]) return db.styles[acc.email];
  try {
    const l = await gmail(acc, 'messages?maxResults=12&labelIds=SENT');
    const ms = await Promise.all((l.messages || []).map((m) => gmail(acc, `messages/${m.id}?format=full`)));
    const samples = ms.map((m) => bodyOf(m.payload).split(/\n?On .{5,80} wrote:|\n>/)[0].trim().slice(0, 500)).filter(Boolean);
    if (samples.length >= 3) {
      const s = await gem(`Describe this person's email writing style in under 80 words (greeting, sign-off, formality, length, language mix such as Hinglish, emoji use). Output only the description.\n\n${samples.join('\n---\n')}`);
      db.styles[acc.email] = s; await M.collection('styles').replaceOne({ _id: acc.email }, { text: s }, { upsert: true }); return s;
    }
  } catch (e) { console.error('style:', e.message); }
  return 'Polite, concise, natural tone.';
}
const rawMail = (e, body) => {
  const subj = /^re:/i.test(e.subject) ? e.subject : 'Re: ' + e.subject;
  const lines = [`To: ${e.from}`, `Subject: =?UTF-8?B?${Buffer.from(subj).toString('base64')}?=`, `In-Reply-To: ${e.messageId}`, `References: ${e.messageId}`,
    'Content-Type: text/plain; charset="UTF-8"', 'Content-Transfer-Encoding: base64', '', Buffer.from(body).toString('base64').replace(/.{76}/g, '$&\r\n')];
  return Buffer.from(lines.join('\r\n')).toString('base64url');
};

/* ---------- sync (manual, date-range, and hourly auto) ---------- */
let syncing = false;
let lastSyncAt = null;
async function syncAll({ from, to } = {}) {
  if (syncing) return { added: 0, errors: ['Sync already running, try again in a few seconds'] };
  syncing = true;
  const errors = []; let added = 0;
  try {
    for (const acc of db.accounts) {
      try { const fresh = await fetchNew(acc, { from, to }); await analyze(fresh); fresh.forEach((e) => (db.emails[e.id] = e)); await saveEmails(fresh); added += fresh.length; }
      catch (e) { errors.push(acc.email + ': ' + e.message); }
    }
    const redo = Object.values(db.emails).filter((e) => !e.analyzed).slice(0, 24);
    if (redo.length) { await analyze(redo); await saveEmails(redo); }
    lastSyncAt = new Date().toISOString();
    return { added, errors, lastSyncAt };
  } finally { syncing = false; }
}
// Auto sync every hour, plus once shortly after boot (covers wake-from-sleep on free hosting).
setInterval(() => { if (db.accounts.length) syncAll().then((r) => console.log('Auto sync:', JSON.stringify(r))).catch((e) => console.error('Auto sync:', e.message)); }, 60 * 60 * 1000);
setTimeout(() => { if (db.accounts.length) syncAll().then((r) => console.log('Boot sync:', JSON.stringify(r))).catch((e) => console.error('Boot sync:', e.message)); }, 60 * 1000);

/* ---------- app ---------- */
const app = express();
app.use(express.json({ limit: '1mb' }));
app.get('/healthz', (req, res) => res.json({ ok: true, app: 'MailForU', accounts: db.accounts.length, emails: Object.keys(db.emails).length, geminiKeys: GEMINI_KEYS.length, lastSyncAt }));
if (APP_PASSWORD) {
  app.use((req, res, next) => {
    const pw = Buffer.from((req.headers.authorization || '').split(' ')[1] || '', 'base64').toString().split(':').slice(1).join(':');
    if (pw === APP_PASSWORD) return next();
    res.set('WWW-Authenticate', 'Basic realm="MailForU"').status(401).send('Login required');
  });
}
const W = (f) => (req, res) => f(req, res).catch((e) => { console.error(e.message); res.status(500).json({ error: e.message }); });
const accOf = (email) => db.accounts.find((a) => a.email === email);

app.get('/auth/google', (req, res) => {
  const q = new URLSearchParams({ client_id: GOOGLE_CLIENT_ID, redirect_uri: REDIRECT, response_type: 'code', scope: SCOPES, access_type: 'offline', prompt: 'consent select_account' });
  res.redirect('https://accounts.google.com/o/oauth2/v2/auth?' + q);
});
app.get('/auth/google/callback', async (req, res) => {
  try {
    if (req.query.error) throw new Error(req.query.error);
    const t = await tokenReq({ code: req.query.code, grant_type: 'authorization_code', redirect_uri: REDIRECT });
    const info = await (await fetch('https://openidconnect.googleapis.com/v1/userinfo', { headers: { Authorization: 'Bearer ' + t.access_token } })).json();
    let acc = accOf(info.email);
    if (!acc) db.accounts.push((acc = { email: info.email }));
    if (t.refresh_token) acc.refresh = enc(t.refresh_token);
    acc.access = t.access_token;
    acc.expiry = Date.now() + (t.expires_in - 60) * 1000;
    await saveAcc(acc);
    res.redirect(CLIENT_URL + '/');
  } catch (e) { res.status(500).send('Google sign-in failed: ' + e.message); }
});

app.get('/api/accounts', (req, res) => res.json(db.accounts.map((a) => a.email)));
app.delete('/api/accounts/:email', W(async (req, res) => {
  const em = req.params.email;
  db.accounts = db.accounts.filter((a) => a.email !== em);
  Object.keys(db.emails).forEach((k) => db.emails[k].account === em && delete db.emails[k]);
  await M.collection('accounts').deleteOne({ _id: em });
  await M.collection('emails').deleteMany({ account: em });
  res.json({ ok: true });
}));
app.get('/api/emails', (req, res) => {
  const { from, to } = req.query;
  let list = Object.values(db.emails);
  if (from) list = list.filter((e) => e.date >= new Date(from + 'T00:00:00').getTime());
  if (to) list = list.filter((e) => e.date < new Date(dayAfter(to) + 'T00:00:00').getTime());
  res.json(list.sort((a, b) => b.date - a.date));
});
app.post('/api/sync', W(async (req, res) => {
  const { from, to } = req.body || {};
  const valid = (d) => !d || /^\d{4}-\d{2}-\d{2}$/.test(d);
  if (!valid(from) || !valid(to)) return res.status(400).json({ error: 'Dates must be YYYY-MM-DD' });
  res.json(await syncAll({ from, to }));
}));

app.patch('/api/emails/:id', W(async (req, res) => {
  const e = db.emails[req.params.id];
  if (!e) return res.status(404).json({ error: 'Email not found' });
  const { stage, category } = req.body;
  if (stage) e.stage = stage;
  if (CATS.includes(category)) e.a.category = category;
  await saveEmails([e]); res.json(e);
}));

app.post('/api/emails/:id/draft', W(async (req, res) => {
  const e = db.emails[req.params.id], acc = accOf(e.account);
  const style = await styleOf(acc);
  const draft = await gem(`Write a reply to the email below, as the account owner (a college student). Writing style to copy: ${style}
Extra instruction from the user: ${req.body.hint || 'none'}
Output only the reply body, no subject line, no placeholders unless information is missing.

From: ${e.from}
Subject: ${e.subject}
${e.body.slice(0, 3000)}`);
  res.json({ draft, style });
}));
app.post('/api/emails/:id/save-draft', W(async (req, res) => {
  const e = db.emails[req.params.id];
  await gmail(accOf(e.account), 'drafts', { method: 'POST', body: JSON.stringify({ message: { raw: rawMail(e, req.body.body), threadId: e.threadId } }) });
  res.json({ ok: true });
}));
app.post('/api/emails/:id/send', W(async (req, res) => {
  const e = db.emails[req.params.id];
  await gmail(accOf(e.account), 'messages/send', { method: 'POST', body: JSON.stringify({ raw: rawMail(e, req.body.body), threadId: e.threadId }) });
  e.a.needs_reply = false; await saveEmails([e]); res.json({ ok: true });
}));

app.post('/api/chat', W(async (req, res) => {
  const ctx = Object.values(db.emails).sort((a, b) => b.date - a.date).slice(0, 80)
    .map((e) => ({ account: e.account, from: e.from, subject: e.subject, date: new Date(e.date).toDateString(), ...e.a, stage: e.stage, snippet: e.snippet.slice(0, 150) }));
  const answer = await gem(`You answer questions about the user's emails using ONLY the analysed emails below. Today is ${new Date().toDateString()}. Be brief and concrete (sender, subject, deadline). If the answer is not in the data, say so.
Emails: ${JSON.stringify(ctx)}
Question: ${req.body.question}`);
  res.json({ answer });
}));

const dist = path.join(here, '../frontend/dist');
if (fs.existsSync(dist)) {
  app.use(express.static(dist));
  app.get('*', (req, res) => res.sendFile(path.join(dist, 'index.html')));
} else app.get('/', (req, res) => res.send('Frontend not built. Run "npm run build" in the project root, or use "npm run dev" inside /frontend.'));

app.listen(PORT, () => console.log(`MailForU running on http://localhost:${PORT}`));
