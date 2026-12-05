import { useEffect, useMemo, useRef, useState } from 'react';

const api = async (url, opts = {}) => {
  const r = await fetch(url, { headers: { 'Content-Type': 'application/json' }, ...opts, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || 'Request failed');
  return j;
};
const CATS = ['Placements', 'Academics', 'Finance', 'Social', 'Promotions', 'Spam'];
const PRI = { High: 0, Medium: 1, Low: 2 };
const STAGES = ['Not applied', 'Applied', 'OA', 'Interview', 'Offer'];
const COLORS = ['#4f7d00', '#c86a1b', '#25769c', '#9a45ad'];
const fmt = (d) => new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
const daysLeft = (d) => (d ? Math.floor((new Date(d + 'T23:59:59') - Date.now()) / 864e5) : null);
const nameOf = (from) => (from.match(/^"?([^"<]+?)"?\s*</) || [])[1] || from;

export default function App() {
  const [accounts, setAccounts] = useState([]);
  const [emails, setEmails] = useState([]);
  const [tab, setTab] = useState('inbox');
  const [chatOpen, setChatOpen] = useState(false);
  const [q, setQ] = useState('');
  const [fCat, setFCat] = useState(null);
  const [fAcc, setFAcc] = useState(null);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [needsReply, setNeedsReply] = useState(false);
  const [byPri, setByPri] = useState(false);
  const [sel, setSel] = useState(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const accountsRef = useRef([]);
  accountsRef.current = accounts;

  const load = async () => {
    const [a, e] = await Promise.all([api('/api/accounts'), api('/api/emails')]);
    setAccounts(a); setEmails(e);
  };
  useEffect(() => { load().catch((e) => setMsg(e.message)); }, []);
  // While the tab stays open: refresh the list every 5 minutes (shows hourly
  // server auto-sync results) and trigger a sync every hour.
  useEffect(() => {
    const refresh = setInterval(() => load().catch(() => {}), 5 * 60 * 1000);
    const hourly = setInterval(() => {
      if (accountsRef.current.length) api('/api/sync', { method: 'POST', body: {} }).then(load).catch(() => {});
    }, 60 * 60 * 1000);
    return () => { clearInterval(refresh); clearInterval(hourly); };
  }, []);
  const colorOf = (acc) => COLORS[Math.max(0, accounts.indexOf(acc)) % COLORS.length];

  const sync = async () => {
    setBusy(true);
    setMsg(from || to ? `Fetching emails ${from || '…'} to ${to || 'today'} and analysing them. This can take a little longer.` : 'Fetching and analysing your emails. This takes a few seconds.');
    try {
      const r = await api('/api/sync', { method: 'POST', body: { from: from || undefined, to: to || undefined } });
      setMsg(`${r.added} new emails added.` + (r.errors.length ? ' Problem: ' + r.errors.join(' | ') : ''));
      await load();
    } catch (e) { setMsg(e.message); }
    setBusy(false);
  };
  const patch = async (id, body) => {
    const u = await api('/api/emails/' + encodeURIComponent(id), { method: 'PATCH', body });
    setEmails((es) => es.map((e) => (e.id === id ? u : e)));
    setSel((s) => (s && s.id === id ? u : s));
  };
  const removeAccount = async (a) => {
    if (!confirm(`Disconnect ${a} and remove its emails from MailForU?`)) return;
    await api('/api/accounts/' + encodeURIComponent(a), { method: 'DELETE' }); load();
  };

  const list = useMemo(() => {
    const s = q.toLowerCase();
    const fromMs = from ? new Date(from + 'T00:00:00').getTime() : null;
    const toMs = to ? new Date(to + 'T23:59:59').getTime() : null;
    let l = emails.filter((e) =>
      (!fCat || e.a.category === fCat) && (!fAcc || e.account === fAcc) && (!needsReply || e.a.needs_reply) &&
      (fromMs === null || e.date >= fromMs) && (toMs === null || e.date <= toMs) &&
      (!s || (e.subject + e.from + e.snippet + (e.a.company || '')).toLowerCase().includes(s)));
    if (byPri) l = [...l].sort((x, y) => PRI[x.a.priority] - PRI[y.a.priority] || y.date - x.date);
    return l;
  }, [emails, q, fCat, fAcc, needsReply, byPri, from, to]);

  const digest = useMemo(() => ({
    due: emails.filter((e) => { const d = daysLeft(e.a.deadline); return d !== null && d >= 0 && d <= 7; }).length,
    reply: emails.filter((e) => e.a.needs_reply).length,
    high: emails.filter((e) => e.a.priority === 'High').length,
  }), [emails]);
  const count = (c) => emails.filter((e) => e.a.category === c).length;

  return (
    <div className="app">
      <header className="top">
        <h1>MailForU</h1>
        <nav>{[['inbox', 'Inbox'], ['radar', 'Radar']].map(([k, l]) => (
          <button key={k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{l}</button>))}</nav>
        <div className="accs">
          {accounts.map((a) => (
            <span key={a} className="acc" style={{ '--c': colorOf(a) }} title="Click to disconnect" onClick={() => removeAccount(a)}>{a}</span>))}
          <a className="btn ghost" href="/auth/google">+ Add Gmail</a>
          <button className="btn" disabled={busy || !accounts.length} onClick={sync}>{busy ? 'Syncing…' : 'Sync'}</button>
        </div>
      </header>
      {msg && <div className="note" onClick={() => setMsg('')}>{msg}</div>}

      {!accounts.length ? (
        <section className="empty">
          <h2>Connect your first Gmail account</h2>
          <p>Add two or more accounts to see them in one inbox, sorted and ready to reply.</p>
          <a className="btn big" href="/auth/google">Connect Gmail</a>
        </section>
      ) : tab === 'inbox' ? (
        <main>
          <section className="digest">
            <b>{digest.due}</b> deadlines this week <i /> <b>{digest.reply}</b> emails need a reply <i /> <b>{digest.high}</b> high priority
          </section>
          <input className="search" placeholder="Search by sender, subject or company" value={q} onChange={(e) => setQ(e.target.value)} />
          <div className="filters">
            <button className={'chip' + (byPri ? ' on' : '')} onClick={() => setByPri(!byPri)}>Priority first</button>
            <button className={'chip' + (needsReply ? ' on' : '')} onClick={() => setNeedsReply(!needsReply)}>Needs reply</button>
            <span className="sep" />
            <label className="datef">From <input type="date" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} /></label>
            <label className="datef">To <input type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} /></label>
            {(from || to) && <button className="chip" onClick={() => { setFrom(''); setTo(''); }}>Clear dates</button>}
            <span className="sep" />
            {CATS.map((c) => (
              <button key={c} className={'chip' + (fCat === c ? ' on' : '')} onClick={() => setFCat(fCat === c ? null : c)}>{c} <small>{count(c)}</small></button>))}
            <span className="sep" />
            {accounts.map((a) => (
              <button key={a} className={'chip' + (fAcc === a ? ' on' : '')} style={{ '--c': colorOf(a) }} onClick={() => setFAcc(fAcc === a ? null : a)}>
                <span className="dot" />{a.split('@')[0]}</button>))}
          </div>
          {(from || to) && <p className="muted">Showing {list.length} emails from {from || 'the beginning'} to {to || 'today'}. Press Sync to fetch this date range from Gmail.</p>}
          <div className="list">
            {list.map((e) => (
              <article key={e.id} className={'card ' + e.a.priority} onClick={() => setSel(e)}>
                <div className="row1">
                  <span className="badge" style={{ '--c': colorOf(e.account) }}>{e.account}</span>
                  <span className="tag">{e.a.category}</span>
                  <span className="tag pri" data-tip={e.a.reason}>{e.a.priority}</span>
                  {e.a.needs_reply && <span className="tag reply">Needs reply</span>}
                  <time>{fmt(e.date)}</time>
                </div>
                <h3>{e.subject}</h3>
                <p><b>{nameOf(e.from)}</b> · {e.snippet}</p>
              </article>))}
            {!list.length && <p className="muted">{emails.length ? 'No emails match these filters.' : 'No emails yet. Press Sync.'}</p>}
          </div>
        </main>
      ) : (
        <Radar emails={emails} onOpen={setSel} onStage={(id, stage) => patch(id, { stage })} colorOf={colorOf} />
      )}
      {sel && <Detail key={sel.id} e={sel} color={colorOf(sel.account)} onClose={() => setSel(null)} onPatch={patch} />}

      <button className="askfab" onClick={() => setChatOpen(!chatOpen)}>{chatOpen ? 'Close' : 'Ask inbox'}</button>
      <ChatPopup open={chatOpen} onClose={() => setChatOpen(false)} />
    </div>
  );
}

function Radar({ emails, onOpen, onStage, colorOf }) {
  const dated = emails.filter((e) => e.a.deadline && (e.a.category === 'Placements' || e.a.category === 'Academics' || e.a.category === 'Finance'));
  const groups = [
    ['Overdue', (d) => d < 0], ['Due today', (d) => d === 0], ['This week', (d) => d > 0 && d <= 7], ['Later', (d) => d > 7],
  ].map(([t, f]) => [t, dated.filter((e) => f(daysLeft(e.a.deadline))).sort((a, b) => a.a.deadline.localeCompare(b.a.deadline))]);
  const jobs = emails.filter((e) => e.a.category === 'Placements' && (e.a.company || e.a.role));
  const Mini = ({ e }) => (
    <div className="mini" style={{ '--c': colorOf(e.account) }} onClick={() => onOpen(e)}>
      <b>{e.a.company || nameOf(e.from)}</b>
      <span>{e.a.role || e.subject}</span>
      {e.a.action && <em>{e.a.action}</em>}
      {e.a.deadline && <small>{fmt(e.a.deadline)}</small>}
    </div>
  );
  return (
    <main className="wide">
      <h2>Deadlines</h2>
      <div className="cols">{groups.map(([t, l]) => (
        <div key={t} className="col"><h4>{t} <small>{l.length}</small></h4>{l.map((e) => <Mini key={e.id} e={e} />)}{!l.length && <p className="muted">Nothing here</p>}</div>))}</div>
      <h2>Placement pipeline</h2>
      <div className="cols five">{STAGES.map((s) => {
        const l = jobs.filter((e) => (e.stage || 'Not applied') === s);
        return (
          <div key={s} className="col"><h4>{s} <small>{l.length}</small></h4>
            {l.map((e) => (
              <div key={e.id}><Mini e={e} />
                <select value={e.stage || 'Not applied'} onChange={(x) => onStage(e.id, x.target.value)}>{STAGES.map((o) => <option key={o}>{o}</option>)}</select>
              </div>))}
            {!l.length && <p className="muted">Empty</p>}
          </div>);
      })}</div>
    </main>
  );
}

function ChatPopup({ open, onClose }) {
  const [log, setLog] = useState([{ r: 'ai', t: 'Ask anything about your emails. For example: "Which company has my OA this week?"' }]);
  const [t, setT] = useState('');
  const [wait, setWait] = useState(false);
  const logRef = useRef(null);
  useEffect(() => { if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight; }, [log, wait, open]);
  const ask = async (ev) => {
    ev.preventDefault();
    if (!t.trim() || wait) return;
    const question = t; setT(''); setWait(true);
    setLog((l) => [...l, { r: 'me', t: question }]);
    try { const { answer } = await api('/api/chat', { method: 'POST', body: { question } }); setLog((l) => [...l, { r: 'ai', t: answer }]); }
    catch (e) { setLog((l) => [...l, { r: 'ai', t: 'Could not answer: ' + e.message }]); }
    setWait(false);
  };
  return (
    <aside className={'chatpop' + (open ? ' open' : '')} aria-hidden={!open}>
      <div className="chathead">
        <b>Ask inbox</b>
        <button className="x" onClick={onClose}>Close</button>
      </div>
      <div className="log" ref={logRef}>{log.map((m, i) => <div key={i} className={'bub ' + m.r}>{m.t}</div>)}{wait && <div className="bub ai">Thinking…</div>}</div>
      <form onSubmit={ask}><input value={t} onChange={(e) => setT(e.target.value)} placeholder="Ask about deadlines, companies, fees…" /><button className="btn">Ask</button></form>
    </aside>
  );
}

function Detail({ e, color, onClose, onPatch }) {
  const [draft, setDraft] = useState('');
  const [hint, setHint] = useState('');
  const [st, setSt] = useState('');
  const run = async (fn, ok) => { setSt('Working…'); try { await fn(); setSt(ok); } catch (x) { setSt(x.message); } };
  const gen = () => run(async () => { const r = await api(`/api/emails/${encodeURIComponent(e.id)}/draft`, { method: 'POST', body: { hint } }); setDraft(r.draft); }, 'Draft ready. Edit it, then save or send.');
  const post = (path, ok) => run(() => api(`/api/emails/${encodeURIComponent(e.id)}/${path}`, { method: 'POST', body: { body: draft } }), ok);
  return (
    <div className="shade" onClick={onClose}>
      <aside className={'drawer ' + e.a.priority} onClick={(x) => x.stopPropagation()}>
        <button className="x" onClick={onClose}>Close</button>
        <span className="badge" style={{ '--c': color }}>{e.account}</span>
        <h2>{e.subject}</h2>
        <p className="muted">{e.from} · {new Date(e.date).toLocaleString('en-IN')}</p>
        <div className="why"><b>{e.a.priority} priority.</b> {e.a.reason}</div>
        <div className="facts">
          {[['Company', e.a.company], ['Role', e.a.role], ['Eligibility', e.a.eligibility], ['Deadline', e.a.deadline], ['Action', e.a.action]].filter(([, v]) => v).map(([k, v]) => <span key={k}><small>{k}</small>{v}</span>)}
          {e.a.link && <a href={e.a.link} target="_blank" rel="noreferrer">Open link</a>}
        </div>
        <label className="fix">Category
          <select value={e.a.category} onChange={(x) => onPatch(e.id, { category: x.target.value })}>{CATS.map((c) => <option key={c}>{c}</option>)}</select>
        </label>
        <pre className="body">{e.body || e.snippet}</pre>
        <h3>Reply</h3>
        <input value={hint} onChange={(x) => setHint(x.target.value)} placeholder="Optional: tell the AI what to say (e.g. confirm I will attend)" />
        <button className="btn" onClick={gen}>{draft ? 'Write again' : 'Write reply in my style'}</button>
        {draft && (<>
          <textarea rows={9} value={draft} onChange={(x) => setDraft(x.target.value)} />
          <div className="actions">
            <button className="btn" onClick={() => post('save-draft', 'Saved to Gmail Drafts.')}>Save to Gmail Drafts</button>
            <button className="btn ghost" onClick={() => confirm('Send this reply now?') && post('send', 'Sent.')}>Send</button>
          </div></>)}
        {st && <p className="st">{st}</p>}
      </aside>
    </div>
  );
}
