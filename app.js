import { initializeApp } from './lib/firebase-app.js';
import {
  getAuth, onAuthStateChanged, GoogleAuthProvider, signInWithPopup,
  signInWithEmailAndPassword, createUserWithEmailAndPassword, sendEmailVerification,
  sendPasswordResetEmail, signOut, reload
} from './lib/firebase-auth.js';
import {
  initializeFirestore, persistentLocalCache, persistentMultipleTabManager,
  collection, doc, onSnapshot, setDoc, updateDoc, deleteDoc, writeBatch, getDocs
} from './lib/firebase-firestore.js';
import { firebaseConfig } from './firebase-config.js';

/* ---------- Firebase ---------- */
const fbApp = initializeApp(firebaseConfig);
const auth = getAuth(fbApp);
const db = initializeFirestore(fbApp, { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) });

/* ---------- Defaults ---------- */
const DEFAULT_KAT = {
  flex: ['Tanken', 'Kleidung', 'Hobby / Spaß', 'Johanna Spaß', 'Einkauf Haushalt Extra', 'Friseur', 'Lebensm. Arbeit', 'Apotheke', 'Essen Trinken ausw./best.', 'Kleinkram / Amazon', 'Nahrungsergänzung'],
  einmal: ['Auto', 'Ausgleich GK', 'Geschenke / Feiern', 'Haushalt / Anschaffung', 'Freizeit / Urlaub', 'Johanna', 'Verkauf', 'Sonstiges'],
  fixGruppen: ['Haushalt / GK', 'Schulden + Sparen', 'Auto / Leasing', 'DSL / Handy', 'Streaming / Abos', 'Johanna', 'Versicherungen', 'Bank / Sonstiges']
};
const TYP_LABEL = { flex: 'Ausgabe', einmal: 'Einmalig', sonder: 'Einnahme' };
// Ab diesem Monat wird der Rest des Vormonats automatisch übertragen.
// Davor stammen die Monate aus Excel; der Übertrag in den Dezember 2026 ist eine normale Einnahme-Buchung.
const UEBERTRAG_AB = '2027-01';

/* ---------- State ---------- */
const S = {
  user: null, authReady: false, error: '',
  monate: {}, buchungen: [], regeln: [], kategorien: DEFAULT_KAT,
  loaded: { monate: false, buchungen: false },
  view: 'uebersicht', monat: thisMonth(), jahr: new Date().getFullYear(),
  filter: { q: '', monat: '', typ: '' },
  csv: null, online: navigator.onLine, widgetToken: null,
  abschluss: null, monatGewaehlt: false
};
let lastWidgetJson = '';
// Korrektur-Link (#import=…): wird beim Start gemerkt, nach dem Laden einmal zur Bestätigung angezeigt.
let importHash = (location.hash.match(/import=([A-Za-z0-9_-]+)/) || [])[1] || null;
let widgetTimer = null;
let unsubs = [];

/* ---------- Helpers ---------- */
function thisMonth() { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; }
// Budgetmonat: läuft von Gehalt zu Gehalt. Nach „Monat abschließen“ (einstellungen/abschluss {bis, ab})
// gilt der Folgemonat als aktuell, und alles ab dem Gehaltstag zählt schon dorthin.
function budgetMonth() { const a = S.abschluss; const nxt = a ? shiftMonth(a.bis, 1) : null; return nxt && nxt > thisMonth() ? nxt : thisMonth(); }
function monatFor(datum) { const a = S.abschluss; const mk = datum.slice(0, 7); return a && a.ab && mk <= a.bis && datum >= a.ab ? shiftMonth(a.bis, 1) : mk; }
function today() { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
function shiftMonth(mk, n) { const [y, m] = mk.split('-').map(Number); const d = new Date(y, m - 1 + n, 1); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; }
function monthLabel(mk, short) { const [y, m] = mk.split('-').map(Number); return new Date(y, m - 1, 1).toLocaleDateString('de-DE', short ? { month: 'short' } : { month: 'long', year: 'numeric' }); }
const EUR = new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' });
const EUR0 = new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 });
function eur(v, round) { return (round ? EUR0 : EUR).format(v || 0).replace('-', '−'); }
function num(v) { return new Intl.NumberFormat('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(v || 0); }
function parseAmount(s) { if (typeof s === 'number') return s; s = String(s || '').replace(/[€\s]/g, ''); if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.'); const v = parseFloat(s); return isNaN(v) ? NaN : v; }
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function fmtDate(d) { if (!d) return ''; const [y, m, t] = d.split('-'); return `${t}.${m}.`; }
function daysBetween(a, b) { return Math.abs((new Date(a) - new Date(b)) / 86400000); }
function round2(v) { return Math.round(v * 100) / 100; }
function newId() { return doc(collection(db, 'buchungen')).id; }
function toast(t) { document.querySelectorAll('.toast').forEach((x) => x.remove()); const el = document.createElement('div'); el.className = 'toast'; el.textContent = t; document.body.appendChild(el); setTimeout(() => el.remove(), 2200); }

function calc(mk) {
  const m = S.monate[mk];
  const ein = m ? m.einnahmen.reduce((s, x) => s + (x.betrag || 0), 0) : 0;
  const fix = m ? m.fix.reduce((s, x) => s + (x.betrag || 0), 0) : 0;
  const b = S.buchungen.filter((x) => x.monat === mk);
  const flex = b.filter((x) => x.typ === 'flex').reduce((s, x) => s + x.betrag, 0);
  const einmal = b.filter((x) => x.typ === 'einmal').reduce((s, x) => s + x.betrag, 0);
  const sonder = b.filter((x) => x.typ === 'sonder').reduce((s, x) => s + x.betrag, 0);
  const nachFix = ein + fix;
  const saldoMonat = round2(nachFix - flex - einmal + sonder);
  const prev = shiftMonth(mk, -1);
  const uebertrag = m && mk >= UEBERTRAG_AB && S.monate[prev] ? calc(prev).saldo : 0;
  return { exists: !!m, ein, fix, flex, einmal, sonder, nachFix, uebertrag, verfuegbar: round2(nachFix + uebertrag), ausgegeben: flex + einmal - sonder, saldoMonat, saldo: round2(saldoMonat + uebertrag), b };
}

// Kategorien, die jeden Monat ungefähr gleich anfallen (in den Einstellungen wählbar). Ohne Auswahl: alle außer Kleidung.
function erwartetKats() { const e = S.kategorien.erwartet; return Array.isArray(e) ? e : S.kategorien.flex.filter((k) => k !== 'Kleidung'); }
// Übliche Flexkosten je Kategorie: Durchschnitt der letzten 3 Monate mit flexiblen Ausgaben, auf 5 € gerundet.
function ueblich(mk) {
  const months = [...new Set(S.buchungen.filter((x) => x.typ === 'flex' && x.monat < mk).map((x) => x.monat))].sort().slice(-3);
  const out = {};
  if (!months.length) return out;
  S.buchungen.filter((x) => x.typ === 'flex' && months.includes(x.monat)).forEach((x) => { out[x.kat] = (out[x.kat] || 0) + x.betrag; });
  const ok = erwartetKats();
  Object.keys(out).forEach((k) => { out[k] = Math.round(out[k] / months.length / 5) * 5; if (out[k] < 5 || !ok.includes(k)) delete out[k]; });
  return out;
}

/* ---------- Widget-Zusammenfassung ---------- */
// Schreibt eine kleine Zusammenfassung (aktueller + nächster Monat) in widget/{token}.
// Nur dieses eine Dokument ist ohne Login lesbar, und nur wer den geheimen Schlüssel kennt.
function widgetSummary(mk) {
  const c = calc(mk);
  const [y, m] = mk.split('-').map(Number);
  const days = new Date(y, m, 0).getDate();
  const tage = Array(days).fill(0);
  c.b.filter((x) => x.typ === 'flex').forEach((x) => { const d = x.datum.slice(0, 7) === mk ? +x.datum.slice(8, 10) : 1; if (d >= 1 && d <= days) tage[d - 1] = round2(tage[d - 1] + x.betrag); });
  const kategorien = S.kategorien.flex.map((k) => ({ name: k, ausg: round2(c.b.filter((x) => x.typ === 'flex' && x.kat === k).reduce((s, x) => s + x.betrag, 0)) }));
  return { angelegt: c.exists, einnahmen: round2(c.ein), fixkosten: round2(-c.fix), uebertrag: round2(c.uebertrag), verfuegbar: c.verfuegbar, ausgegeben: round2(c.flex), einmal: round2(c.einmal), sonder: round2(c.sonder), noch: c.saldo, kategorien, tage };
}
function scheduleWidget() {
  clearTimeout(widgetTimer);
  widgetTimer = setTimeout(writeWidget, 1500);
}
async function writeWidget() {
  if (!S.widgetToken || !S.loaded.monate || !S.loaded.buchungen || !Object.keys(S.monate).length) return;
  const now = thisMonth(); const akt = budgetMonth();
  const monate = { aktuell: akt };
  for (const mk of [now, akt, shiftMonth(akt, 1)]) monate[mk] = widgetSummary(mk);
  const json = JSON.stringify(monate);
  if (json === lastWidgetJson) return;
  try { await setDoc(doc(db, 'widget', S.widgetToken), { json, stand: new Date().toISOString() }); lastWidgetJson = json; } catch (e) { /* offline: nächster Versuch bei der nächsten Änderung */ }
}

/* ---------- Auth ---------- */
onAuthStateChanged(auth, (u) => {
  S.user = u; S.authReady = true; S.error = '';
  unsubs.forEach((f) => f()); unsubs = [];
  if (u && u.emailVerified) subscribe();
  render();
});

function subscribe() {
  const onErr = (e) => { S.error = e.code === 'permission-denied' ? 'Kein Zugriff auf die Datenbank. Stimmt die E-Mail-Adresse in den Firestore-Regeln?' : (e.message || String(e)); render(); };
  unsubs.push(onSnapshot(collection(db, 'monate'), { includeMetadataChanges: true }, (snap) => {
    S.pendingM = snap.metadata.hasPendingWrites;
    const o = {}; snap.forEach((d) => { const v = d.data(); o[d.id] = { einnahmen: v.einnahmen || [], fix: v.fix || [] }; });
    S.monate = o; S.loaded.monate = true; render(); scheduleWidget(); maybeImport();
  }, onErr));
  unsubs.push(onSnapshot(collection(db, 'buchungen'), { includeMetadataChanges: true }, (snap) => {
    S.pendingB = snap.metadata.hasPendingWrites;
    const a = []; snap.forEach((d) => a.push({ id: d.id, ...d.data() }));
    a.sort((x, y) => (y.datum || '').localeCompare(x.datum || '') || (y.erstellt || 0) - (x.erstellt || 0));
    S.buchungen = a; S.loaded.buchungen = true; render(); scheduleWidget(); maybeImport();
  }, onErr));
  unsubs.push(onSnapshot(doc(db, 'einstellungen', 'regeln'), (d) => { S.regeln = d.exists() ? (d.data().regeln || []) : []; render(); }, onErr));
  unsubs.push(onSnapshot(doc(db, 'einstellungen', 'abschluss'), (d) => {
    S.abschluss = d.exists() ? d.data() : null;
    if (!S.monatGewaehlt) S.monat = budgetMonth();
    render(); scheduleWidget();
  }, onErr));
  unsubs.push(onSnapshot(doc(db, 'einstellungen', 'widget'), (d) => { S.widgetToken = d.exists() ? d.data().token : null; scheduleWidget(); }, onErr));
  const hm = location.hash.match(/widget=([A-Za-z0-9_-]{16,64})/);
  if (hm) { setDoc(doc(db, 'einstellungen', 'widget'), { token: hm[1] }).then(() => toast('Widget verbunden')); history.replaceState(null, '', location.pathname); }
  unsubs.push(onSnapshot(doc(db, 'einstellungen', 'kategorien'), (d) => {
    S.kategorien = d.exists() ? { ...DEFAULT_KAT, ...d.data() } : DEFAULT_KAT; render();
  }, onErr));
}

/* ---------- Korrektur-Link ---------- */
// Format (base64url von UTF-8-JSON): { titel, add: [{datum, typ, kat, betrag, text, pay}], set: [{monat, typ, suche, betrag}], del: [{monat, typ, suche, betrag}] }
// Nichts passiert ohne Bestätigung. Doppelt angetippt? Gleiche Buchung (Datum, Typ, Betrag) wird nicht nochmal angelegt.
function decodeImport(h) {
  try {
    const b = atob(h.replace(/-/g, '+').replace(/_/g, '/'));
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(b, (c) => c.charCodeAt(0))));
  } catch { return null; }
}
async function maybeImport() {
  if (!importHash || !S.loaded.monate || !S.loaded.buchungen) return;
  const p = decodeImport(importHash); importHash = null;
  history.replaceState(null, '', location.pathname);
  if (!p || (!Array.isArray(p.add) && !Array.isArray(p.set) && !Array.isArray(p.del))) { toast('Der Korrektur-Link ist ungültig'); return; }
  const add = (p.add || []).filter((x) => x && x.datum && TYP_LABEL[x.typ] && x.kat && x.betrag > 0);
  const set = (p.set || []).map((x) => ({ ...x, hit: S.buchungen.find((b) => b.monat === x.monat && b.typ === x.typ && `${b.text} ${b.kat}`.toLowerCase().includes(String(x.suche || '').toLowerCase())) })).filter((x) => x.hit && x.betrag > 0 && Math.abs(x.hit.betrag - x.betrag) >= 0.005);
  // Gleicher Tag und Betrag gilt als schon erfasst, egal unter welcher Art oder Kategorie.
  const neu = add.filter((x) => !S.buchungen.some((b) => b.datum === x.datum && Math.abs(b.betrag - x.betrag) < 0.005));
  const used = new Set();
  const del = (p.del || []).map((x) => {
    const hit = S.buchungen.find((b) => !used.has(b.id) && b.monat === x.monat && (!x.typ || b.typ === x.typ) && Math.abs(b.betrag - x.betrag) < 0.005 && (!x.suche || `${b.text} ${b.kat}`.toLowerCase().includes(String(x.suche).toLowerCase())));
    if (hit) used.add(hit.id);
    return { ...x, hit };
  }).filter((x) => x.hit);
  const lines = [
    ...neu.map((x) => `+ ${fmtDate(x.datum)} ${TYP_LABEL[x.typ]} ${eur(x.betrag)} · ${x.kat}${x.text ? ' · ' + x.text : ''}`),
    ...set.map((x) => `✎ ${x.hit.text || x.hit.kat}: ${eur(x.hit.betrag)} → ${eur(x.betrag)}`),
    ...del.map((x) => `− löschen: ${fmtDate(x.hit.datum)} ${x.hit.text || x.hit.kat} ${eur(x.hit.betrag)}`)
  ];
  if (!lines.length) { toast('Diese Korrekturen sind schon eingetragen'); return; }
  const ok = await confirmDlg(p.titel || 'Korrekturen übernehmen?', lines.join('\n'), `${lines.length} übernehmen`);
  if (!ok) return;
  const batch = writeBatch(db);
  for (const x of neu) batch.set(doc(db, 'buchungen', newId()), { datum: x.datum, monat: x.monat || monatFor(x.datum), betrag: round2(x.betrag), typ: x.typ, kat: x.kat, text: x.text || '', pay: x.pay === 'bar' ? 'bar' : 'konto', quelle: 'korrektur', erstellt: Date.now() });
  for (const x of set) batch.update(doc(db, 'buchungen', x.hit.id), { betrag: round2(x.betrag) });
  for (const x of del) batch.delete(doc(db, 'buchungen', x.hit.id));
  await batch.commit();
  toast(`${lines.length} Korrekturen übernommen`);
}

/* ---------- Render ---------- */
const app = document.getElementById('app');
const NAV = [
  ['uebersicht', 'Übersicht', '<path d="M3 11l9-7 9 7v9H3z"/>'],
  ['buchungen', 'Buchungen', '<path d="M4 6h16M4 12h16M4 18h10"/>'],
  ['fix', 'Fixkosten', '<rect x="4" y="5" width="16" height="15" rx="2"/><path d="M4 10h16M9 3v4M15 3v4"/>'],
  ['abgleich', 'Abgleich', '<path d="M7 4v16M7 20l-3-3M7 20l3-3M17 20V4M17 4l-3 3M17 4l3 3"/>'],
  ['jahr', 'Jahr', '<path d="M5 20V10M12 20V4M19 20v-7"/>'],
  ['einstellungen', 'Einstellungen', '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1L7 17M17 7l2.1-2.1"/>']
];
function icon(p, s = 20) { return `<svg aria-hidden="true" width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${p}</svg>`; }

function render() {
  const focus = document.activeElement && document.activeElement.id;
  if (!S.authReady) { app.innerHTML = '<div class="login"><div class="sub">Lädt …</div></div>'; return; }
  if (!S.user) { app.innerHTML = loginView(); return; }
  if (!S.user.emailVerified) { app.innerHTML = verifyView(); return; }
  const bottomNav = NAV.filter((n) => n[0] !== 'einstellungen');
  const viewHtml = S.error ? `<div class="msg err">${esc(S.error)}</div>` : (VIEWS[S.view] || VIEWS.uebersicht)();
  app.innerHTML = `
  <div class="shell">
    <nav class="side" aria-label="Hauptmenü">
      <div class="brand">Haushaltsbuch</div>
      ${NAV.map(([k, l, p]) => `<button data-act="nav" data-v="${k}" class="${S.view === k ? 'on' : ''}">${icon(p, 18)}${l}</button>`).join('')}
      <div class="foot">${esc(S.user.email || '')}<br>${S.online ? 'online · synchron' : 'offline · wird später abgeglichen'}</div>
    </nav>
    <main class="main">${viewHtml}</main>
    <nav class="bottom" aria-label="Hauptmenü">
      ${bottomNav.map(([k, l, p]) => `<button data-act="nav" data-v="${k}" class="${S.view === k ? 'on' : ''}">${icon(p, 22)}${l}</button>`).join('')}
    </nav>
    <button class="fab" data-act="neu" aria-label="Eintrag hinzufügen">${icon('<path d="M12 5v14M5 12h14"/>', 28)}</button>
  </div>`;
  if (focus) { const el = document.getElementById(focus); if (el) { el.focus(); if (el.setSelectionRange && el.type === 'text') { const l = el.value.length; el.setSelectionRange(l, l); } } }
}

function loginView() {
  return `<div class="login"><div class="card">
    <h1>Haushaltsbuch</h1>
    <div class="sub">Melde dich an, um deine Daten zu sehen.</div>
    ${S.error ? `<div class="msg err">${esc(S.error)}</div>` : ''}
    <button class="btn red" data-act="google">Mit Google anmelden</button>
    <details>
      <summary class="sub" style="cursor:pointer;padding:6px 0">Mit E-Mail und Passwort (z. B. am iPhone-Homescreen)</summary>
      <div class="stack" style="margin-top:12px">
        <label class="f">E-Mail<input class="i" id="l-mail" type="email" autocomplete="username"></label>
        <label class="f">Passwort<input class="i" id="l-pw" type="password" autocomplete="current-password"></label>
        <button class="btn" data-act="mail-login">Anmelden</button>
        <div style="display:flex;gap:10px;flex-wrap:wrap">
          <button class="btn ghost small" data-act="mail-register">Konto neu anlegen</button>
          <button class="btn ghost small" data-act="mail-reset">Passwort vergessen</button>
        </div>
      </div>
    </details>
  </div></div>`;
}
function verifyView() {
  return `<div class="login"><div class="card">
    <h1>E-Mail bestätigen</h1>
    <div class="msg">Wir haben dir an <b>${esc(S.user.email)}</b> einen Bestätigungslink geschickt. Klick ihn an und tippe dann auf „Weiter“.</div>
    ${S.error ? `<div class="msg err">${esc(S.error)}</div>` : ''}
    <button class="btn red" data-act="verify-check">Weiter</button>
    <button class="btn ghost" data-act="verify-resend">Link erneut senden</button>
    <button class="btn ghost" data-act="logout">Abmelden</button>
  </div></div>`;
}

function syncNote() {
  return (S.pendingB || S.pendingM) ? '<div class="msg" style="margin-bottom:14px">Noch nicht gespeichert: Deine letzten Änderungen warten auf die Verbindung zum Server. Lass die Seite offen, bis dieser Hinweis verschwindet.</div>' : '';
}
function monthHeader(extra = '') {
  return `${syncNote()}<div class="head">
    <div class="month-nav">
      <button class="round" data-act="mon" data-d="-1" aria-label="Vormonat">‹</button>
      <h1>${monthLabel(S.monat)}</h1>
      <button class="round" data-act="mon" data-d="1" aria-label="Nächster Monat">›</button>
    </div>
    <div style="display:flex;gap:10px;align-items:center">${extra}<button class="btn red desk-only" data-act="neu">+ Eintrag</button></div>
  </div>`;
}

function loadingOr(f) { return (S.loaded.monate && S.loaded.buchungen) ? f() : '<div class="sub">Daten werden geladen …</div>'; }

function emptyState() {
  if (Object.keys(S.monate).length || S.buchungen.length) return '';
  return `<div class="card stack" style="margin-bottom:14px"><h2>Noch keine Daten</h2>
    <div class="sub">Importiere die Sicherungsdatei mit deinen bisherigen Zahlen (haushaltsbuch-daten.json).</div>
    <label class="btn red" style="display:inline-flex;align-items:center;justify-content:center;width:max-content">Sicherung importieren<input type="file" accept=".json,application/json" data-change="import" class="hidden"></label></div>`;
}

function missingMonth() {
  const prev = latestMonthBefore(S.monat);
  return `<div class="card stack"><h2>${monthLabel(S.monat)} ist noch nicht angelegt</h2>
    <div class="sub">${prev ? `Einnahmen und Fixkosten werden aus ${monthLabel(prev)} übernommen. Verträge, die vorher enden, fallen automatisch weg.` : 'Lege Einnahmen und Fixkosten unter „Fixkosten“ an.'}</div>
    <button class="btn red" data-act="monat-anlegen" style="width:max-content">Monat anlegen</button></div>`;
}
function latestMonthBefore(mk) { return Object.keys(S.monate).filter((k) => k < mk).sort().pop() || null; }

const VIEWS = {
  uebersicht() {
    return loadingOr(() => {
      const c = calc(S.monat);
      const cats = {};
      c.b.filter((x) => x.typ === 'flex').forEach((x) => { cats[x.kat] = (cats[x.kat] || 0) + x.betrag; });
      const [y0, m0] = S.monat.split('-').map(Number);
      const zeigeErw = S.monat >= budgetMonth();
      const erw = zeigeErw ? ueblich(S.monat) : {};
      const catList = [...new Set([...Object.keys(cats), ...Object.keys(erw)])].map((k) => [k, cats[k] || 0, erw[k] || 0]).sort((a, b) => Math.max(b[1], b[2]) - Math.max(a[1], a[2]));
      const max = catList.length ? Math.max(1, ...catList.map((r) => Math.max(r[1], r[2]))) : 1;
      const anteil = S.monat === thisMonth() ? (new Date(y0, m0, 0).getDate() - new Date().getDate() + 1) / new Date(y0, m0, 0).getDate() : S.monat > thisMonth() ? 1 : 0;
      const offen = catList.map(([k, v, e]) => [k, Math.round(Math.max(0, e - v) * anteil / 5) * 5]).filter((r) => r[1] >= 5).sort((a, b) => b[1] - a[1]);
      const offenSumme = offen.reduce((s, r) => s + r[1], 0);
      const pct = c.verfuegbar > 0 ? Math.min(100, Math.max(0, (c.ausgegeben / c.verfuegbar) * 100)) : 100;
      const isNow = S.monat === budgetMonth();
      const [y, m] = S.monat.split('-').map(Number);
      const left = isNow && S.monat === thisMonth() ? new Date(y, m, 0).getDate() - new Date().getDate() : null;
      const a = S.abschluss;
      const closed = a && S.monat <= a.bis;
      const canClose = isNow && (thisMonth() > S.monat || (thisMonth() === S.monat && new Date().getDate() >= 20));
      const closeBar = closed
        ? `<div class="msg" style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap"><span>Abgeschlossen${a.ab && S.monat === a.bis ? ` (Gehalt am ${fmtDate(a.ab)})` : ''} · Rest ist in den ${monthLabel(shiftMonth(S.monat, 1), true).replace('.', '')} übertragen</span>${S.monat === a.bis ? '<button class="btn ghost small" data-act="oeffnen">Wieder öffnen</button>' : ''}</div>`
        : canClose ? `<button class="btn ghost" data-act="abschliessen" style="width:100%">${monthLabel(S.monat, true).replace('.', '')} abschließen (Gehalt ist da)</button>` : '';
      return `${monthHeader()}${emptyState()}
      ${!c.exists ? missingMonth() : `
      <div class="grid2">
        <div class="stack">
          <div class="hero">
            <span class="lbl">Noch verfügbar</span>
            <span class="big ${c.saldo < 0 ? 'neg' : ''}">${eur(c.saldo, true)}</span>
            <div class="track"><div style="width:${pct}%"></div></div>
            <span class="sub">${eur(c.ausgegeben, true)} von ${eur(c.verfuegbar, true)} ausgegeben${c.uebertrag ? ` · inkl. ${eur(c.uebertrag, true)} Übertrag aus ${monthLabel(shiftMonth(S.monat, -1), true).replace('.', '')}` : ''}${left !== null ? ` · noch ${left} ${left === 1 ? 'Tag' : 'Tage'}` : ''}</span>
          </div>
          ${zeigeErw && !closed && offen.length ? `<div class="msg"><b>Noch zu erwarten: ca. ${eur(offenSumme, true)}</b> (${offen.slice(0, 3).map(([k, v]) => `${esc(k)} ~${eur(v, true)}`).join(', ')}${offen.length > 3 ? ' …' : ''})<br>Danach frei: ca. <b>${eur(c.saldo - offenSumme, true)}</b></div>` : ''}
          ${closeBar}
          <div class="grid4">
            <div class="tile"><span>Einnahmen${c.uebertrag ? ' + Übertrag' : ''}</span><span>${eur(c.ein + c.uebertrag, true)}</span></div>
            <div class="tile"><span>Fixkosten</span><span>${eur(-c.fix, true)}</span></div>
            <div class="tile"><span>Flexibel</span><span>${eur(c.flex, true)}</span></div>
            <div class="tile"><span>Einmalig${c.sonder ? ' (abzgl. Einnahmen)' : ''}</span><span>${eur(c.einmal - c.sonder, true)}</span></div>
          </div>
          <div class="card"><h2>Flexkosten nach Kategorie</h2>${zeigeErw && Object.keys(erw).length ? '<div class="sub" style="margin:-4px 0 10px">Heller Balken = üblich pro Monat (Ø der letzten 3 Monate)</div>' : ''}
            ${catList.length ? catList.map(([k, v, e]) => `<div class="catrow"><div class="t"><span>${esc(k)}</span><span><b>${eur(v)}</b>${e ? ` <small class="muted">von ~${eur(e, true)}</small>` : ''}</span></div><div class="mini">${e ? `<div class="exp" style="width:${(e / max) * 100}%"></div>` : ''}<div style="width:${(v / max) * 100}%"></div></div></div>`).join('') : '<div class="sub">Noch keine flexiblen Ausgaben.</div>'}
          </div>
        </div>
        <div class="card"><h2>Buchungen im ${monthLabel(S.monat, true).replace('.', '')}</h2>
          <div class="list">${c.b.length ? c.b.map(rowHtml).join('') : '<div class="sub">Noch nichts eingetragen.</div>'}</div>
        </div>
      </div>`}`;
    });
  },
  buchungen() {
    return loadingOr(() => {
      const f = S.filter;
      const q = f.q.trim().toLowerCase();
      let list = S.buchungen.filter((x) => (!f.monat || x.monat === f.monat) && (!f.typ || x.typ === f.typ) && (!q || `${x.text} ${x.kat}`.toLowerCase().includes(q)));
      const months = [...new Set(S.buchungen.map((x) => x.monat))].sort().reverse();
      const groups = {}; list.slice(0, 600).forEach((x) => (groups[x.monat] = groups[x.monat] || []).push(x));
      return `<div class="head"><h1 style="font-size:24px;font-weight:800">Buchungen</h1><button class="btn red desk-only" data-act="neu">+ Eintrag</button></div>
      <div class="card stack">
        <div class="formgrid" style="grid-template-columns:minmax(0,2fr) minmax(0,1fr) minmax(0,1fr)">
          <input class="i" id="f-q" placeholder="Suchen …" value="${esc(f.q)}" data-input="fq" aria-label="Suchen">
          <select class="i" data-change="fmonat" aria-label="Monat"><option value="">Alle Monate</option>${months.map((m) => `<option value="${m}" ${f.monat === m ? 'selected' : ''}>${monthLabel(m)}</option>`).join('')}</select>
          <select class="i" data-change="ftyp" aria-label="Art"><option value="">Alle Arten</option>${Object.entries(TYP_LABEL).map(([k, l]) => `<option value="${k}" ${f.typ === k ? 'selected' : ''}>${l}</option>`).join('')}</select>
        </div>
        <div class="list">${Object.keys(groups).length ? Object.entries(groups).map(([m, xs]) => `<div class="mhead">${monthLabel(m)} · ${eur(xs.reduce((s, x) => s + (x.typ === 'sonder' ? x.betrag : -x.betrag), 0))}</div>${xs.map(rowHtml).join('')}`).join('') : '<div class="sub">Keine Buchungen gefunden.</div>'}</div>
      </div>`;
    });
  },
  fix() {
    return loadingOr(() => {
      const m = S.monate[S.monat];
      if (!m) return monthHeader() + missingMonth();
      const c = calc(S.monat);
      const groups = {};
      m.fix.forEach((x, i) => (groups[x.gruppe] = groups[x.gruppe] || []).push({ ...x, i }));
      const order = [...S.kategorien.fixGruppen, ...Object.keys(groups).filter((g) => !S.kategorien.fixGruppen.includes(g))];
      const fixRow = (x, kind) => `<div class="fixrow">
          <div class="nm">${esc(x.name)}${x.bis ? `<small>läuft bis ${esc(x.bis.split('-').reverse().join('.'))}</small>` : ''}</div>
          <input class="i" inputmode="decimal" value="${num(Math.abs(x.betrag))}" data-change="fixbetrag" data-kind="${kind}" data-i="${x.i}" aria-label="Betrag ${esc(x.name)}">
          <button class="icon-btn" data-act="fixdel" data-kind="${kind}" data-i="${x.i}" aria-label="${esc(x.name)} entfernen">×</button>
        </div>`;
      return `${monthHeader()}
      <div class="grid2">
        <div class="stack">
          <div class="card"><h2>Einnahmen · ${eur(c.ein)}</h2>${m.einnahmen.map((x, i) => fixRow({ ...x, i }, 'ein')).join('')}</div>
          ${order.filter((g) => groups[g]).map((g) => `<div class="card"><h2>${esc(g)} · ${eur(-groups[g].reduce((s, x) => s + x.betrag, 0))}</h2>${groups[g].map((x) => fixRow(x, 'fix')).join('')}</div>`).join('')}
        </div>
        <div class="stack">
          <div class="card"><h2>Summe</h2>
            <div class="list">
              <div class="row" style="cursor:default"><div class="l"><span>Einnahmen</span></div><div class="r">${eur(c.ein)}</div></div>
              <div class="row" style="cursor:default"><div class="l"><span>Fixkosten</span></div><div class="r">${eur(c.fix)}</div></div>
              <div class="row" style="cursor:default"><div class="l"><span>Verfügbar nach Fixkosten</span></div><div class="r">${eur(c.nachFix)}</div></div>
            </div>
          </div>
          <div class="card stack"><h2>Posten hinzufügen</h2>
            <div class="formgrid">
              <label class="f">Bereich<select class="i" id="nf-gruppe"><option value="__ein">Einnahme</option>${S.kategorien.fixGruppen.map((g) => `<option>${esc(g)}</option>`).join('')}</select></label>
              <label class="f">Name<input class="i" id="nf-name" placeholder="z. B. Strom"></label>
              <label class="f">Betrag pro Monat<input class="i" id="nf-betrag" inputmode="decimal" placeholder="0,00"></label>
              <label class="f">Läuft bis (optional)<input class="i" id="nf-bis" type="month"></label>
            </div>
            <label class="sub" style="display:flex;gap:8px;align-items:center"><input type="checkbox" id="nf-folge" checked> auch in alle späteren, schon angelegten Monate</label>
            <button class="btn red" data-act="fixadd" style="width:max-content">Hinzufügen</button>
          </div>
          <div class="msg">Beträge änderst du direkt im Feld. Änderungen gelten für ${monthLabel(S.monat)} und alle späteren schon angelegten Monate. Ausgaben als positive Zahl eintragen.</div>
        </div>
      </div>`;
    });
  },
  abgleich() {
    const x = S.csv;
    let body = `<label class="drop" id="drop">${icon('<path d="M12 16V4M6 10l6-6 6 6M4 20h16"/>', 26)}<br><b>ING-CSV auswählen</b><br><span class="sub">oder Datei hierher ziehen. Im ING-Banking: Umsätze → Export → CSV.</span><input type="file" accept=".csv,text/csv" data-change="csv" class="hidden"></label>`;
    if (x) {
      const cnt = { neu: 0, dup: 0, ign: 0 };
      x.rows.forEach((r) => { if (r.status === 'dup') cnt.dup++; else if (r.action === 'ign') cnt.ign++; else cnt.neu++; });
      body += `<div class="card" style="margin-top:14px">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap">
          <h2 style="margin:0">${esc(x.name)} · ${x.rows.length} Umsätze</h2>
          <span class="sub">${cnt.neu} übernehmen · ${cnt.dup} schon erfasst · ${cnt.ign} ignorieren</span>
        </div>
        ${x.rows.map((r, i) => csvRowHtml(r, i)).join('')}
        <div style="display:flex;gap:10px;justify-content:flex-end;margin-top:14px;flex-wrap:wrap">
          <button class="btn ghost" data-act="csv-reset">Verwerfen</button>
          <button class="btn red" data-act="csv-apply" ${cnt.neu ? '' : 'disabled'}>${cnt.neu} Buchungen übernehmen</button>
        </div></div>`;
    }
    return `<div class="head"><h1 style="font-size:24px;font-weight:800">Kontoabgleich</h1></div>
      <div class="msg" style="margin-bottom:14px">Jeder Umsatz wird über deine Händler-Regeln einer Kategorie zugeordnet. Was du schon eingetragen hast (gleicher Betrag, ±3 Tage), wird erkannt und nicht doppelt gezählt. Fixkosten-Abbuchungen werden übersprungen, weil sie schon im Monat geplant sind.</div>
      ${body}`;
  },
  jahr() {
    return loadingOr(() => {
      const y = S.jahr;
      const months = Array.from({ length: 12 }, (_, i) => `${y}-${String(i + 1).padStart(2, '0')}`).filter((m) => S.monate[m]);
      // Saldo hier ohne Übertrag, damit die Jahressumme nichts doppelt zählt.
      const rows = months.map((m) => { const c = calc(m); return { m, ...c, saldo: c.saldoMonat, plan: m > budgetMonth() }; });
      const tot = rows.reduce((a, r) => ({ ein: a.ein + r.ein, fix: a.fix + r.fix, flex: a.flex + r.flex, es: a.es + r.einmal - r.sonder, saldo: a.saldo + (r.plan ? 0 : r.saldo) }), { ein: 0, fix: 0, flex: 0, es: 0, saldo: 0 });
      const done = rows.filter((r) => !r.plan);
      const maxAbs = Math.max(1, ...done.map((r) => Math.abs(r.saldo)));
      const cats = {};
      S.buchungen.filter((b) => b.monat.startsWith(`${y}-`) && b.typ !== 'sonder').forEach((b) => { const k = `${b.typ === 'flex' ? '' : 'Einmalig · '}${b.kat}`; cats[k] = (cats[k] || 0) + b.betrag; });
      const catList = Object.entries(cats).sort((a, b) => b[1] - a[1]);
      const cmax = catList.length ? catList[0][1] : 1;
      const years = [...new Set(Object.keys(S.monate).map((k) => +k.slice(0, 4)))].sort();
      return `<div class="head"><div class="month-nav">
          <button class="round" data-act="jahr" data-d="-1" aria-label="Vorjahr">‹</button><h1>${y}</h1>
          <button class="round" data-act="jahr" data-d="1" aria-label="Nächstes Jahr">›</button></div>
          <div style="display:flex;gap:10px;flex-wrap:wrap"><button class="btn ghost" data-act="export-csv">Export für Excel</button><button class="btn ghost mob-only" data-act="nav" data-v="einstellungen" aria-label="Einstellungen">${icon(NAV[5][2], 18)}</button></div></div>
      ${!rows.length ? `<div class="sub">Für ${y} gibt es noch keine Monate. Vorhanden: ${years.join(', ') || '–'}</div>` : `
      <div class="stack">
        <div class="card"><h2>Saldo je Monat</h2>
          <div class="bars">${done.map((r) => `<div class="b">
            <div class="up">${r.saldo > 0 ? `<small>${eur(r.saldo, true)}</small>` : ''}<div class="p" style="height:${r.saldo > 0 ? (r.saldo / maxAbs) * 70 : 0}px"></div></div>
            <div class="axis"></div>
            <div class="dn"><div class="n" style="height:${r.saldo < 0 ? (-r.saldo / maxAbs) * 26 : 0}px"></div>${r.saldo < 0 ? `<small>${eur(r.saldo, true)}</small>` : ''}</div>
            <span class="m">${monthLabel(r.m, true)}</span></div>`).join('') || '<div class="sub">Noch kein abgeschlossener Monat.</div>'}</div>
        </div>
        <div class="card"><h2>Übersicht</h2><div class="tbl-wrap"><table class="t">
          <tr><th>Monat</th><th>Einnahmen</th><th>Fixkosten</th><th>Flexibel</th><th>Einmal / Sonder</th><th>Saldo</th></tr>
          ${rows.map((r) => `<tr class="${r.plan ? 'plan' : ''}"><td>${monthLabel(r.m)}${r.plan ? ' (Plan)' : ''}</td><td>${eur(r.ein, true)}</td><td>${eur(r.fix, true)}</td><td>${eur(-r.flex, true)}</td><td>${eur(r.sonder - r.einmal, true)}</td><td class="${r.saldo < 0 ? 'neg' : ''}">${eur(r.saldo, true)}</td></tr>`).join('')}
          <tr class="sum"><td>Summe</td><td>${eur(tot.ein, true)}</td><td>${eur(tot.fix, true)}</td><td>${eur(-tot.flex, true)}</td><td>${eur(-tot.es, true)}</td><td>${eur(tot.saldo, true)}</td></tr>
        </table></div><div class="sub" style="margin-top:8px">Summe Saldo nur über vergangene und laufende Monate. Kursiv = Planmonat.</div></div>
        <div class="card"><h2>Ausgaben ${y} nach Kategorie</h2>
          ${catList.map(([k, v]) => `<div class="catrow"><div class="t"><span>${esc(k)}</span><b>${eur(v)}</b></div><div class="mini"><div style="width:${(v / cmax) * 100}%"></div></div></div>`).join('') || '<div class="sub">Keine Ausgaben.</div>'}
        </div>
      </div>`}`;
    });
  },
  einstellungen() {
    const k = S.kategorien;
    return `<div class="head"><h1 style="font-size:24px;font-weight:800">Einstellungen</h1></div>
    <div class="grid2">
      <div class="stack">
        <div class="card"><h2>Händler-Regeln (für den Kontoabgleich)</h2>
          <div class="sub" style="margin-bottom:8px">„Muster“ wird im Empfänger und Verwendungszweck gesucht, mehrere Begriffe mit | trennen.</div>
          ${S.regeln.map((r, i) => `<div class="fixrow" style="grid-template-columns:minmax(0,1fr) minmax(0,1fr) 44px"><div class="nm">${esc(r.muster)}</div><div class="nm"><small>${r.typ === 'fix' ? 'Fixkosten' : TYP_LABEL[r.typ] || r.typ}</small>${esc(r.kat)}</div><button class="icon-btn" data-act="regeldel" data-i="${i}" aria-label="Regel löschen">×</button></div>`).join('')}
          <div class="formgrid" style="margin-top:12px">
            <label class="f">Muster<input class="i" id="nr-muster" placeholder="z. B. DM-DROGERIE"></label>
            <label class="f">Zuordnung<select class="i" id="nr-ziel">${katOptions('')}<optgroup label="Fixkosten (überspringen)"><option value="fix|Fixkosten">Fixkosten</option></optgroup></select></label>
          </div>
          <button class="btn red small" data-act="regeladd" style="margin-top:10px">Regel hinzufügen</button>
        </div>
      </div>
      <div class="stack">
        <div class="card stack"><h2>Kategorien</h2>
          <label class="f">Flexible Ausgaben (eine pro Zeile)<textarea class="i" id="k-flex" rows="6" style="padding:10px 12px">${esc(k.flex.join('\n'))}</textarea></label>
          <label class="f">Einmalig / Einnahmen<textarea class="i" id="k-einmal" rows="5" style="padding:10px 12px">${esc(k.einmal.join('\n'))}</textarea></label>
          <label class="f">Fixkosten-Bereiche<textarea class="i" id="k-fix" rows="5" style="padding:10px 12px">${esc(k.fixGruppen.join('\n'))}</textarea></label>
          <button class="btn small" data-act="katsave" style="width:max-content">Kategorien speichern</button>
        </div>
        <div class="card stack"><h2>Regelmäßige Flexkosten</h2>
          <div class="sub">Angehakte Kategorien zählen in der Übersicht bei „Noch zu erwarten“ (Ø der letzten 3 Monate).</div>
          ${k.flex.map((name) => `<label class="remember"><input type="checkbox" data-change="erwartet" data-k="${esc(name)}" ${erwartetKats().includes(name) ? 'checked' : ''}> ${esc(name)}</label>`).join('')}
        </div>
        <div class="card stack"><h2>Sicherung</h2>
          <div class="sub">Lädt alle Daten als Datei herunter. Beim Import wird alles durch den Inhalt der Datei ersetzt.</div>
          <div style="display:flex;gap:10px;flex-wrap:wrap">
            <button class="btn small" data-act="backup">Sicherung herunterladen</button>
            <label class="btn ghost small" style="display:inline-flex;align-items:center">Sicherung importieren<input type="file" accept=".json,application/json" data-change="import" class="hidden"></label>
          </div>
        </div>
        <div class="card stack"><h2>Konto</h2><div class="sub">${esc(S.user.email)}</div><button class="btn ghost small" data-act="logout" style="width:max-content">Abmelden</button></div>
      </div>
    </div>`;
  }
};

function rowHtml(x) {
  const plus = x.typ === 'sonder';
  return `<button class="row" data-act="edit" data-id="${x.id}">
    <div class="l"><span>${esc(x.text || x.kat)}</span><span>${fmtDate(x.datum)} · ${x.typ === 'flex' ? '' : TYP_LABEL[x.typ] + ' · '}${esc(x.kat)}${x.pay === 'bar' ? ' · bar' : ''}</span></div>
    <div class="r ${plus ? 'plus' : ''}">${plus ? '+' : '−'}${eur(x.betrag).replace('−', '')}</div></button>`;
}

function katOptions(sel) {
  const k = S.kategorien;
  return `<optgroup label="Flexible Ausgabe">${k.flex.map((c) => `<option value="flex|${esc(c)}" ${sel === `flex|${c}` ? 'selected' : ''}>${esc(c)}</option>`).join('')}</optgroup>
    <optgroup label="Einmalig">${k.einmal.map((c) => `<option value="einmal|${esc(c)}" ${sel === `einmal|${c}` ? 'selected' : ''}>${esc(c)}</option>`).join('')}</optgroup>
    <optgroup label="Einnahme">${k.einmal.map((c) => `<option value="sonder|${esc(c)}" ${sel === `sonder|${c}` ? 'selected' : ''}>${esc(c)}</option>`).join('')}</optgroup>`;
}

function csvRowHtml(r, i) {
  const tag = r.status === 'dup' ? '<span class="tag">schon erfasst</span>' : r.status === 'fix' ? '<span class="tag">Fixkosten</span>' : r.action === 'ign' ? '<span class="tag">ignorieren</span>' : `<span class="tag new">${r.status === 'unbekannt' ? 'neu · Kategorie wählen' : 'neu'}</span>`;
  return `<div class="csvrow">
    <div><div class="who">${esc(r.empf || r.text)}</div><div class="meta">${fmtDate(r.datum)}${r.datum.slice(0, 4)} · ${eur(r.betrag)}${r.hint ? ' · ' + esc(r.hint) : ''}</div></div>
    ${tag}
    <select class="i" data-change="csvact" data-i="${i}" aria-label="Zuordnung">
      ${r.action.endsWith('|') ? '<option value="flex|" selected>– Kategorie wählen –</option>' : ''}
      <option value="ign" ${r.action === 'ign' ? 'selected' : ''}>Nicht übernehmen</option>
      ${r.betrag < 0 ? katOptions(r.action).replace(/<optgroup label="Einnahme">[\s\S]*?<\/optgroup>/, '') : katOptions(r.action).replace(/<optgroup label="Flexible Ausgabe">[\s\S]*?<\/optgroup>\s*<optgroup label="Einmalig">[\s\S]*?<\/optgroup>/, '')}
      ${r.betrag < 0 ? `<option value="fixadd" ${r.action === 'fixadd' ? 'selected' : ''}>Als neue monatliche Fixkosten anlegen</option>` : ''}
    </select>
    ${r.status === 'unbekannt' && r.action !== 'ign' ? `<label class="remember"><input type="checkbox" data-change="csvremember" data-i="${i}" ${r.remember ? 'checked' : ''}> Zuordnung für „${esc(r.key)}“ merken</label>` : ''}
  </div>`;
}

/* ---------- Entry dialog ---------- */
let dlgState = null;
function openEntry(id) {
  const x = id ? S.buchungen.find((b) => b.id === id) : null;
  dlgState = x ? { ...x } : { typ: 'flex', kat: '', betrag: '', text: '', datum: today(), pay: 'konto' };
  drawEntry(true);
}
function drawEntry(first) {
  let dlg = document.getElementById('dlg');
  if (!dlg) { dlg = document.createElement('dialog'); dlg.id = 'dlg'; document.body.appendChild(dlg); }
  const d = dlgState;
  const kats = d.typ === 'flex' ? S.kategorien.flex : S.kategorien.einmal;
  dlg.innerHTML = `<form class="dlg" method="dialog" data-submit="entry">
    <h3>${d.id ? 'Eintrag bearbeiten' : 'Neuer Eintrag'}</h3>
    <div class="seg">${Object.entries(TYP_LABEL).map(([k, l]) => `<button type="button" data-act="dtyp" data-v="${k}" class="${d.typ === k ? 'on' : ''}">${l}</button>`).join('')}</div>
    <div class="formgrid">
      <label class="f">Betrag<input class="i" id="d-betrag" inputmode="decimal" placeholder="0,00" value="${d.betrag === '' ? '' : esc(num(d.betrag))}" style="font-size:20px;font-weight:700" required></label>
      <label class="f">Datum<input class="i" id="d-datum" type="date" value="${esc(d.datum)}" required></label>
    </div>
    <div class="chips" role="group" aria-label="Kategorie">${kats.map((k) => `<button type="button" data-act="dkat" data-v="${esc(k)}" class="${d.kat === k ? 'on' : ''}">${esc(k)}</button>`).join('')}</div>
    <label class="f">Notiz<input class="i" id="d-text" value="${esc(d.text)}" placeholder="z. B. Aral Witten"></label>
    <div class="seg"><button type="button" data-act="dpay" data-v="konto" class="${d.pay !== 'bar' ? 'on' : ''}">Konto / Karte</button><button type="button" data-act="dpay" data-v="bar" class="${d.pay === 'bar' ? 'on' : ''}">Bar</button></div>
    <div id="d-err" class="msg err hidden"></div>
    <div class="acts">
      ${d.id ? '<button type="button" class="btn ghost" data-act="ddel" style="margin-right:auto">Löschen</button>' : ''}
      <button type="button" class="btn ghost" data-act="dclose">Abbrechen</button>
      <button type="submit" class="btn red">Speichern</button>
    </div></form>`;
  if (first) { dlg.showModal(); setTimeout(() => { const el = document.getElementById('d-betrag'); if (el && !d.id) el.focus(); }, 50); }
}
function readEntryInputs() {
  const g = (id) => document.getElementById(id);
  if (!g('d-betrag')) return;
  dlgState.betrag = g('d-betrag').value === '' ? '' : parseAmount(g('d-betrag').value);
  dlgState.datum = g('d-datum').value; dlgState.text = g('d-text').value;
}
async function saveEntry() {
  readEntryInputs();
  const d = dlgState; const err = document.getElementById('d-err');
  const fail = (t) => { err.textContent = t; err.classList.remove('hidden'); };
  if (!(d.betrag > 0)) return fail('Bitte einen Betrag größer 0 eingeben.');
  if (!d.kat) return fail('Bitte eine Kategorie wählen.');
  if (!d.datum) return fail('Bitte ein Datum wählen.');
  const id = d.id || newId();
  const data = { datum: d.datum, monat: monatFor(d.datum), betrag: round2(d.betrag), typ: d.typ, kat: d.kat, text: (d.text || '').trim(), pay: d.pay || 'konto', quelle: d.quelle || 'manuell', erstellt: d.erstellt || Date.now() };
  if (d.csvKey) data.csvKey = d.csvKey;
  document.getElementById('dlg').close();
  setDoc(doc(db, 'buchungen', id), data).catch((e) => { S.error = 'Speichern fehlgeschlagen: ' + (e.message || e); render(); });
  toast(S.online ? 'Gespeichert' : 'Gespeichert (wird synchronisiert, sobald du online bist)');
  if (!S.monate[data.monat]) toast(`Hinweis: ${monthLabel(data.monat)} ist noch nicht angelegt`);
}

/* ---------- Months / fixed costs ---------- */
async function createMonth(mk) {
  const prev = latestMonthBefore(mk);
  const src = prev ? S.monate[prev] : { einnahmen: [], fix: [] };
  const fix = src.fix.filter((x) => !x.bis || x.bis >= mk).map((x) => ({ ...x }));
  await setDoc(doc(db, 'monate', mk), { einnahmen: src.einnahmen.map((x) => ({ ...x })), fix });
  toast(`${monthLabel(mk)} angelegt`);
}
function laterMonths(mk) { return Object.keys(S.monate).filter((k) => k >= mk).sort(); }
async function changeFix(kind, i, betrag) {
  const m = S.monate[S.monat]; const list = kind === 'ein' ? m.einnahmen : m.fix; const item = list[i];
  if (!item) return;
  const newVal = kind === 'ein' ? Math.abs(betrag) : -Math.abs(betrag);
  const batch = writeBatch(db);
  for (const mk of laterMonths(S.monat)) {
    const mm = S.monate[mk]; const key = kind === 'ein' ? 'einnahmen' : 'fix';
    const arr = mm[key].map((x) => (x.name === item.name && (kind === 'ein' || x.gruppe === item.gruppe)) ? { ...x, betrag: newVal } : x);
    batch.update(doc(db, 'monate', mk), { [key]: arr });
  }
  await batch.commit(); toast('Geändert ab ' + monthLabel(S.monat));
}
async function deleteFix(kind, i) {
  const m = S.monate[S.monat]; const key = kind === 'ein' ? 'einnahmen' : 'fix'; const item = m[key][i];
  if (!item) return;
  const batch = writeBatch(db);
  for (const mk of laterMonths(S.monat)) {
    const arr = S.monate[mk][key].filter((x) => !(x.name === item.name && (kind === 'ein' || x.gruppe === item.gruppe)));
    batch.update(doc(db, 'monate', mk), { [key]: arr });
  }
  await batch.commit(); toast(`${item.name} ab ${monthLabel(S.monat)} entfernt`);
}
async function addFix(gruppe, name, betrag, bis, folge, startMonth) {
  const mk0 = startMonth || S.monat;
  const months = folge ? laterMonths(mk0) : [mk0];
  const batch = writeBatch(db);
  for (const mk of months) {
    if (!S.monate[mk]) continue;
    if (gruppe === '__ein') batch.update(doc(db, 'monate', mk), { einnahmen: [...S.monate[mk].einnahmen, { name, betrag: Math.abs(betrag) }] });
    else { const it = { gruppe, name, betrag: -Math.abs(betrag) }; if (bis) it.bis = bis; if (!bis || bis >= mk) batch.update(doc(db, 'monate', mk), { fix: [...S.monate[mk].fix, it] }); }
  }
  await batch.commit();
}

/* ---------- CSV (ING) ---------- */
function splitCsvLine(line) {
  const out = []; let cur = ''; let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) { if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
    else if (ch === '"') q = true; else if (ch === ';') { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur); return out.map((s) => s.trim());
}
function decodeBuf(buf) { try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { return new TextDecoder('windows-1252').decode(buf); } }
function ruleFor(text) {
  const T = text.toUpperCase();
  for (const r of S.regeln) {
    let hit = false;
    try { hit = new RegExp(r.muster, 'i').test(T); } catch { hit = r.muster.split('|').some((p) => p && T.includes(p.toUpperCase())); }
    if (hit) return r;
  }
  return null;
}
function merchantKey(empf) { return (empf || '').replace(/[^A-Za-zÄÖÜäöüß0-9 .&-]/g, ' ').trim().split(/\s+/).slice(0, 2).join(' ').toUpperCase(); }
function parseIng(text, name) {
  const lines = text.split(/\r?\n/);
  const hi = lines.findIndex((l) => /^"?Buchung"?;/.test(l));
  if (hi < 0) throw new Error('Das sieht nicht wie ein ING-CSV-Export aus (Spalte „Buchung“ fehlt).');
  const head = splitCsvLine(lines[hi]);
  const col = (n) => head.findIndex((h) => h.toLowerCase().startsWith(n));
  const ci = { d: col('buchung'), e: col('auftraggeber'), bt: col('buchungstext'), vz: col('verwendungszweck'), b: head.findIndex((h) => h.toLowerCase() === 'betrag') };
  const used = new Set();
  const rows = [];
  for (const l of lines.slice(hi + 1)) {
    if (!l.trim()) continue;
    const c = splitCsvLine(l);
    const [t, mo, y] = (c[ci.d] || '').split('.');
    if (!y) continue;
    const datum = `${y}-${mo}-${t}`;
    const betrag = parseAmount(c[ci.b]);
    if (isNaN(betrag) || betrag === 0) continue;
    const empf = c[ci.e] || ''; const vz = ci.vz >= 0 ? c[ci.vz] || '' : ''; const bt = ci.bt >= 0 ? c[ci.bt] || '' : '';
    const r = { datum, betrag, empf, text: vz, bt, key: merchantKey(empf), action: 'ign', status: '', hint: '' };
    const abs = Math.abs(betrag);
    const dup = S.buchungen.find((b) => !used.has(b.id) && b.pay !== 'bar' && Math.abs(b.betrag - abs) < 0.005 && daysBetween(b.datum, datum) <= 3 && ((betrag < 0) === (b.typ !== 'sonder')));
    const rule = ruleFor(`${empf} ${vz} ${bt}`);
    if (/BARGELDAUSZAHLUNG|BAREINZAHLUNG/i.test(`${empf} ${bt}`)) { r.status = 'fix'; r.hint = 'Bargeld (zählt erst beim Ausgeben)'; }
    else if (dup) { used.add(dup.id); r.status = 'dup'; r.hint = `als „${dup.text || dup.kat}“`; }
    else if (rule && rule.typ === 'fix') {
      const mk = datum.slice(0, 7); const m = S.monate[mk];
      const planned = !m || m.fix.some((f) => f.name.toUpperCase() === rule.kat.toUpperCase() || f.gruppe.toUpperCase() === rule.kat.toUpperCase());
      if (planned || betrag > 0) { r.status = 'fix'; r.hint = rule.kat; }
      else { r.status = 'neu'; r.action = 'fixadd'; r.hint = `${rule.kat} fehlt in den Fixkosten`; r.fixName = rule.kat; }
    } else if (rule && rule.typ === 'neutral') { r.status = 'fix'; r.hint = rule.kat; }
    else if (betrag > 0) { r.status = 'plus'; r.hint = 'Gutschrift'; }
    else if (rule) { r.status = 'neu'; r.action = `${rule.typ}|${rule.kat}`; }
    else { r.status = 'unbekannt'; r.action = 'flex|'; r.remember = true; }
    rows.push(r);
  }
  rows.sort((a, b) => b.datum.localeCompare(a.datum));
  return { name, rows };
}
async function applyCsv() {
  const x = S.csv; if (!x) return;
  const bad = x.rows.find((r) => r.action.endsWith('|'));
  if (bad) { toast(`Bitte für „${bad.empf}“ eine Kategorie wählen`); return; }
  const batch = writeBatch(db); let n = 0; const newRules = [];
  const fixAdds = [];
  for (const r of x.rows) {
    if (r.status === 'dup' || r.action === 'ign') continue;
    if (r.action === 'fixadd') { fixAdds.push(r); continue; }
    const [typ, kat] = r.action.split('|');
    const id = newId();
    batch.set(doc(db, 'buchungen', id), { datum: r.datum, monat: monatFor(r.datum), betrag: round2(Math.abs(r.betrag)), typ, kat, text: r.empf || r.text, pay: 'konto', quelle: 'csv', csvKey: `${r.datum}|${r.betrag}|${r.empf}`, erstellt: Date.now() });
    n++;
    if (r.status === 'unbekannt' && r.remember && r.key && !newRules.some((q) => q.muster === r.key)) newRules.push({ muster: r.key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), kat, typ });
  }
  if (newRules.length) batch.set(doc(db, 'einstellungen', 'regeln'), { regeln: [...S.regeln, ...newRules] });
  await batch.commit();
  for (const r of fixAdds) { await addFix('Bank / Sonstiges', r.fixName || r.empf, Math.abs(r.betrag), null, true, r.datum.slice(0, 7)); }
  S.csv = null; render();
  toast(`${n} Buchungen übernommen${fixAdds.length ? `, ${fixAdds.length} Fixkosten ergänzt` : ''}${newRules.length ? `, ${newRules.length} ${newRules.length === 1 ? 'Regel' : 'Regeln'} gemerkt` : ''}`);
}

/* ---------- Import / Export ---------- */
async function importBackup(file) {
  const data = JSON.parse(await file.text());
  if (data.format !== 'haushaltsbuch-backup') throw new Error('Unbekanntes Dateiformat');
  const ok = await confirmDlg('Sicherung importieren?', `Alle vorhandenen Daten werden durch die Datei ersetzt (${Object.keys(data.monate || {}).length} Monate, ${(data.buchungen || []).length} Buchungen).`, 'Importieren');
  if (!ok) return;
  const ops = [];
  const [bSnap, mSnap] = await Promise.all([getDocs(collection(db, 'buchungen')), getDocs(collection(db, 'monate'))]);
  bSnap.forEach((d) => ops.push(['del', d.ref]));
  mSnap.forEach((d) => ops.push(['del', d.ref]));
  Object.entries(data.monate || {}).forEach(([k, v]) => ops.push(['set', doc(db, 'monate', k), { einnahmen: v.einnahmen || [], fix: v.fix || [] }]));
  (data.buchungen || []).forEach((b, i) => { const { id, ...rest } = b; ops.push(['set', doc(db, 'buchungen', id || newId()), { ...rest, erstellt: rest.erstellt || Date.now() + i }]); });
  if (data.regeln) ops.push(['set', doc(db, 'einstellungen', 'regeln'), { regeln: data.regeln }]);
  if (data.kategorien) ops.push(['set', doc(db, 'einstellungen', 'kategorien'), data.kategorien]);
  for (let i = 0; i < ops.length; i += 400) {
    const batch = writeBatch(db);
    ops.slice(i, i + 400).forEach(([op, ref, val]) => (op === 'del' ? batch.delete(ref) : batch.set(ref, val)));
    await batch.commit();
  }
  toast('Sicherung importiert');
}
function download(name, text, type) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name;
  document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
}
function backup() {
  const data = { format: 'haushaltsbuch-backup', version: 1, erstellt: today(), kategorien: S.kategorien, regeln: S.regeln, monate: S.monate, buchungen: S.buchungen };
  download(`haushaltsbuch-sicherung-${today()}.json`, JSON.stringify(data, null, 1), 'application/json');
}
function exportCsv() {
  const y = S.jahr; const n = (v) => String(round2(v)).replace('.', ',');
  const q = (s) => `"${String(s ?? '').replace(/"/g, '""')}"`;
  let out = '\uFEFFÜBERSICHT ' + y + '\nMonat;Einnahmen;Fixkosten;Flexibel;Einmalig;Sondereinnahmen;Saldo\n';
  Object.keys(S.monate).filter((m) => m.startsWith(`${y}-`)).sort().forEach((m) => { const c = calc(m); out += [q(monthLabel(m)), n(c.ein), n(c.fix), n(-c.flex), n(-c.einmal), n(c.sonder), n(c.saldo)].join(';') + '\n'; });
  out += '\nFIXKOSTEN\nMonat;Bereich;Posten;Betrag\n';
  Object.keys(S.monate).filter((m) => m.startsWith(`${y}-`)).sort().forEach((m) => { S.monate[m].einnahmen.forEach((x) => { out += [m, 'Einnahmen', q(x.name), n(x.betrag)].join(';') + '\n'; }); S.monate[m].fix.forEach((x) => { out += [m, q(x.gruppe), q(x.name), n(x.betrag)].join(';') + '\n'; }); });
  out += '\nBUCHUNGEN\nDatum;Monat;Art;Kategorie;Text;Betrag;Zahlart\n';
  S.buchungen.filter((b) => b.monat.startsWith(`${y}-`)).slice().sort((a, b) => a.datum.localeCompare(b.datum)).forEach((b) => { out += [b.datum.split('-').reverse().join('.'), b.monat, TYP_LABEL[b.typ], q(b.kat), q(b.text), n(b.typ === 'sonder' ? b.betrag : -b.betrag), b.pay === 'bar' ? 'bar' : 'Konto'].join(';') + '\n'; });
  download(`Haushaltsbuch_${y}.csv`, out, 'text/csv;charset=utf-8');
}
async function closeMonth(mk) {
  const nxt = shiftMonth(mk, 1);
  if (!S.monate[nxt]) await createMonth(nxt);
  let dlg = document.getElementById('cdlg');
  if (!dlg) { dlg = document.createElement('dialog'); dlg.id = 'cdlg'; document.body.appendChild(dlg); }
  const c = calc(mk);
  dlg.innerHTML = `<div class="dlg"><h3>${esc(monthLabel(mk))} abschließen?</h3>
    <div class="sub" style="font-size:13px;line-height:1.5">Ab dann zeigen App und Widget den ${esc(monthLabel(nxt))}. Der Rest von ${esc(eur(c.saldo))} wird übertragen. Was du ab dem Gehaltstag kaufst, zählt schon zum ${esc(monthLabel(nxt, true).replace('.', ''))}.</div>
    <label class="f">Gehalt kam am<input class="i" id="c-ab" type="date" value="${esc(today())}"></label>
    <div class="acts"><button class="btn ghost" id="c-no">Abbrechen</button><button class="btn red" id="c-ok">Abschließen</button></div></div>`;
  dlg.showModal();
  dlg.querySelector('#c-no').onclick = () => dlg.close();
  dlg.querySelector('#c-ok').onclick = async () => {
    const ab = dlg.querySelector('#c-ab').value || today(); dlg.close();
    // Buchungen ab dem Gehaltstag, die noch im alten Monat stehen, wandern mit.
    const batch = writeBatch(db); let n = 0;
    S.buchungen.filter((b) => b.monat === mk && b.datum >= ab).forEach((b) => { batch.update(doc(db, 'buchungen', b.id), { monat: nxt }); n++; });
    batch.set(doc(db, 'einstellungen', 'abschluss'), { bis: mk, ab });
    await batch.commit();
    S.monatGewaehlt = false;
    toast(`${monthLabel(mk)} abgeschlossen${n ? `, ${n} ${n === 1 ? 'Buchung' : 'Buchungen'} in den ${monthLabel(nxt, true).replace('.', '')} verschoben` : ''}`);
  };
}
function confirmDlg(title, text, okLabel) {
  return new Promise((resolve) => {
    let dlg = document.getElementById('cdlg');
    if (!dlg) { dlg = document.createElement('dialog'); dlg.id = 'cdlg'; document.body.appendChild(dlg); }
    dlg.innerHTML = `<div class="dlg"><h3>${esc(title)}</h3><div class="sub" style="white-space:pre-line;font-size:13px;line-height:1.5">${esc(text)}</div><div class="acts"><button class="btn ghost" id="c-no">Abbrechen</button><button class="btn red" id="c-ok">${esc(okLabel)}</button></div></div>`;
    dlg.showModal();
    dlg.querySelector('#c-no').onclick = () => { dlg.close(); resolve(false); };
    dlg.querySelector('#c-ok').onclick = () => { dlg.close(); resolve(true); };
  });
}

/* ---------- Events ---------- */
function authErr(e) {
  const map = { 'auth/invalid-credential': 'E-Mail oder Passwort stimmt nicht.', 'auth/wrong-password': 'Passwort stimmt nicht.', 'auth/user-not-found': 'Kein Konto mit dieser E-Mail.', 'auth/email-already-in-use': 'Für diese E-Mail gibt es schon ein Konto, bitte anmelden.', 'auth/weak-password': 'Das Passwort braucht mindestens 6 Zeichen.', 'auth/popup-blocked': 'Das Anmeldefenster wurde blockiert. Nutze bitte „Mit E-Mail und Passwort“.', 'auth/popup-closed-by-user': 'Anmeldung abgebrochen.', 'auth/unauthorized-domain': 'Diese Adresse ist in Firebase noch nicht freigegeben (Authentication → Einstellungen → Autorisierte Domains).', 'auth/operation-not-allowed': 'Diese Anmeldeart ist in Firebase noch nicht eingeschaltet.' };
  S.error = map[e.code] || e.message; render();
}

document.addEventListener('click', async (ev) => {
  const t = ev.target.closest('[data-act]'); if (!t) return;
  const a = t.dataset.act;
  try {
    switch (a) {
      case 'nav': S.view = t.dataset.v; S.error = ''; render(); window.scrollTo(0, 0); break;
      case 'mon': S.monat = shiftMonth(S.monat, +t.dataset.d); S.monatGewaehlt = true; render(); break;
      case 'abschliessen': await closeMonth(S.monat); break;
      case 'oeffnen': {
        if (await confirmDlg(`${monthLabel(S.monat)} wieder öffnen?`, 'Dann zeigen App und Widget wieder diesen Monat als aktuell. Buchungen bleiben, wo sie sind.', 'Wieder öffnen')) {
          const prev = shiftMonth(S.monat, -1);
          if (S.monate[prev]) await setDoc(doc(db, 'einstellungen', 'abschluss'), { bis: prev, ab: null }); else await deleteDoc(doc(db, 'einstellungen', 'abschluss'));
          S.monatGewaehlt = false; toast(`${monthLabel(S.monat)} ist wieder offen`);
        }
        break;
      }
      case 'jahr': S.jahr += +t.dataset.d; render(); break;
      case 'neu': openEntry(null); break;
      case 'edit': openEntry(t.dataset.id); break;
      case 'dtyp': readEntryInputs(); if (dlgState.typ !== t.dataset.v) { dlgState.typ = t.dataset.v; dlgState.kat = ''; } drawEntry(); break;
      case 'dkat': readEntryInputs(); dlgState.kat = t.dataset.v; drawEntry(); break;
      case 'dpay': readEntryInputs(); dlgState.pay = t.dataset.v; drawEntry(); break;
      case 'dclose': document.getElementById('dlg').close(); break;
      case 'ddel': { const id = dlgState.id; document.getElementById('dlg').close(); await deleteDoc(doc(db, 'buchungen', id)); toast('Gelöscht'); break; }
      case 'monat-anlegen': await createMonth(S.monat); break;
      case 'fixdel': await deleteFix(t.dataset.kind, +t.dataset.i); break;
      case 'fixadd': {
        const g = (id) => document.getElementById(id);
        const betrag = parseAmount(g('nf-betrag').value); const name = g('nf-name').value.trim();
        if (!name || !(betrag > 0)) { toast('Bitte Name und Betrag eingeben'); break; }
        await addFix(g('nf-gruppe').value, name, betrag, g('nf-bis').value || null, g('nf-folge').checked);
        toast(`${name} hinzugefügt`); break;
      }
      case 'csv-reset': S.csv = null; render(); break;
      case 'csv-apply': t.disabled = true; await applyCsv(); break;
      case 'regeldel': { const r = S.regeln.slice(); r.splice(+t.dataset.i, 1); await setDoc(doc(db, 'einstellungen', 'regeln'), { regeln: r }); break; }
      case 'regeladd': {
        const muster = document.getElementById('nr-muster').value.trim().toUpperCase(); const [typ, kat] = document.getElementById('nr-ziel').value.split('|');
        if (!muster) { toast('Bitte ein Muster eingeben'); break; }
        await setDoc(doc(db, 'einstellungen', 'regeln'), { regeln: [{ muster, kat, typ }, ...S.regeln] }); toast('Regel gespeichert'); break;
      }
      case 'katsave': {
        const lines = (id) => document.getElementById(id).value.split('\n').map((s) => s.trim()).filter(Boolean);
        await setDoc(doc(db, 'einstellungen', 'kategorien'), { flex: lines('k-flex'), einmal: lines('k-einmal'), fixGruppen: lines('k-fix'), erwartet: erwartetKats() }); toast('Kategorien gespeichert'); break;
      }
      case 'backup': backup(); break;
      case 'export-csv': exportCsv(); break;
      case 'logout': await signOut(auth); break;
      case 'google': S.error = ''; await signInWithPopup(auth, new GoogleAuthProvider()); break;
      case 'mail-login': await signInWithEmailAndPassword(auth, document.getElementById('l-mail').value.trim(), document.getElementById('l-pw').value); break;
      case 'mail-register': { const c = await createUserWithEmailAndPassword(auth, document.getElementById('l-mail').value.trim(), document.getElementById('l-pw').value); await sendEmailVerification(c.user); break; }
      case 'mail-reset': { const m = document.getElementById('l-mail').value.trim(); if (!m) { S.error = 'Bitte zuerst die E-Mail eintragen.'; render(); break; } await sendPasswordResetEmail(auth, m); S.error = ''; toast('E-Mail zum Zurücksetzen verschickt'); break; }
      case 'verify-resend': await sendEmailVerification(auth.currentUser); toast('Link verschickt'); break;
      case 'verify-check': await reload(auth.currentUser); S.user = auth.currentUser; if (S.user.emailVerified) { await auth.currentUser.getIdToken(true); subscribe(); } render(); break;
    }
  } catch (e) { if (['google', 'mail-login', 'mail-register', 'mail-reset', 'verify-resend', 'verify-check'].includes(a)) authErr(e); else toast('Fehler: ' + (e.message || e)); }
});

document.addEventListener('submit', (ev) => { if (ev.target.dataset.submit === 'entry') { ev.preventDefault(); saveEntry(); } });

document.addEventListener('input', (ev) => {
  const t = ev.target; if (t.dataset.input === 'fq') { S.filter.q = t.value; render(); }
});
document.addEventListener('change', async (ev) => {
  const t = ev.target; const c = t.dataset.change; if (!c) return;
  try {
    if (c === 'fmonat') { S.filter.monat = t.value; render(); }
    else if (c === 'ftyp') { S.filter.typ = t.value; render(); }
    else if (c === 'erwartet') { const set = new Set(erwartetKats()); if (t.checked) set.add(t.dataset.k); else set.delete(t.dataset.k); await setDoc(doc(db, 'einstellungen', 'kategorien'), { erwartet: S.kategorien.flex.filter((x) => set.has(x)) }, { merge: true }); toast(t.checked ? `${t.dataset.k} wird erwartet` : `${t.dataset.k} wird nicht mehr erwartet`); }
    else if (c === 'fixbetrag') { const v = parseAmount(t.value); if (isNaN(v)) { toast('Ungültiger Betrag'); render(); return; } await changeFix(t.dataset.kind, +t.dataset.i, v); }
    else if (c === 'csv') { await loadCsvFile(t.files[0]); }
    else if (c === 'csvact') { const r = S.csv.rows[+t.dataset.i]; r.action = t.value; if (r.status === 'dup' && t.value !== 'ign') r.status = 'neu'; render(); }
    else if (c === 'csvremember') { S.csv.rows[+t.dataset.i].remember = t.checked; }
    else if (c === 'import') { await importBackup(t.files[0]); t.value = ''; }
  } catch (e) { toast('Fehler: ' + (e.message || e)); }
});
async function loadCsvFile(file) {
  if (!file) return;
  try { S.csv = parseIng(decodeBuf(await file.arrayBuffer()), file.name); render(); }
  catch (e) { toast(e.message); }
}
document.addEventListener('dragover', (ev) => { const d = ev.target.closest && ev.target.closest('#drop'); if (d) { ev.preventDefault(); d.classList.add('over'); } });
document.addEventListener('dragleave', (ev) => { const d = ev.target.closest && ev.target.closest('#drop'); if (d) d.classList.remove('over'); });
document.addEventListener('drop', (ev) => { const d = ev.target.closest && ev.target.closest('#drop'); if (d) { ev.preventDefault(); loadCsvFile(ev.dataTransfer.files[0]); } });
window.addEventListener('online', () => { S.online = true; render(); });
window.addEventListener('hashchange', () => { const m = location.hash.match(/import=([A-Za-z0-9_-]+)/); if (m) { importHash = m[1]; maybeImport(); } });
window.addEventListener('offline', () => { S.online = false; render(); });

if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
render();
