/* Steady: Capitec CSV statement import */
(function (root) {
"use strict";
const DAY = 864e5;
const r2 = n => Math.round(n * 100) / 100;
const norm = s => String(s || "").toLowerCase().replace(/[^a-z0-9.]+/g, " ").trim();

function csv(text) {
  text = String(text).replace(/^\uFEFF/, "");
  const head = text.split(/\r?\n/, 1)[0];
  const sep = head.split(";").length > head.split(",").length ? ";" : ",";
  const rows = []; let row = [], cur = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
    else if (ch === '"') q = true;
    else if (ch === sep) { row.push(cur); cur = ""; }
    else if (ch === "\n") { row.push(cur.replace(/\r$/, "")); rows.push(row); row = []; cur = ""; }
    else cur += ch;
  }
  if (cur || row.length) { row.push(cur.replace(/\r$/, "")); rows.push(row); }
  return rows.filter(r => r.some(c => c.trim()));
}
const amount = s => { const n = parseFloat(String(s || "").replace(/[^0-9.\-]/g, "")); return isFinite(n) ? n : 0; };
function when(s) {
  s = String(s || "").trim();
  let m = /^(\d{4})[-\/](\d\d?)[-\/](\d\d?)(?:[ T]+(\d\d?):(\d\d))?/.exec(s);
  if (!m) { const d = /^(\d\d?)[-\/](\d\d?)[-\/](\d{4})(?:[ T]+(\d\d?):(\d\d))?/.exec(s); if (d) m = [d[0], d[3], d[2], d[1], d[4], d[5]]; }
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +(m[4] || 12), +(m[5] || 0)).getTime() : 0;
}
const dayOf = t => { const d = new Date(t); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); };
const apart = (a, b) => Math.round(Math.abs(dayOf(a) - dayOf(b)) / DAY);
// same moment, or one of the two has no time to compare (those are stored as 12:00)
const timeless = t => { const d = new Date(t); return d.getHours() === 12 && !d.getMinutes(); };
const sameTime = (a, b) => a === b || timeless(a) || timeless(b);
const LOOSE = 4;   // times or dates that differ only count as "the same payment" when it happens this often, meaning the whole file shifted
const cents = n => Math.round(n * 100);
const bare = note => norm(String(note || "").replace(/ refund$/, ""));
const alike = (a, b) => { if (a === b) return true; const w = b.split(" ").filter(x => x.length > 3); return a.split(" ").some(x => x.length > 3 && w.includes(x)); };
function hash(str) {
  let a = 0xdeadbeef, b = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) { const c = str.charCodeAt(i); a = Math.imul(a ^ c, 2654435761); b = Math.imul(b ^ c, 1597334677); }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}

// Readable shop or person name, without card numbers, towns and reference codes
function shop(desc, orig) {
  let name = desc.replace(/^\(Pending\)\s*/i, "").replace(/\s*\([^)]*\)?\s*$/, "");
  const colon = name.lastIndexOf(": ");
  if (colon > -1) name = name.slice(colon + 2);
  const parts = orig.replace(/^\s*(DL|Yoco)\s*\*/i, "").trim().split(/\s{2,}/);
  if (/refund/i.test(desc) && parts.length === 1 && parts[0]) name = parts[0];
  if (parts.length > 1) {
    const full = parts[1].toLowerCase();                   // try "cape town" first, then "johannesburg" out of "johannesburg gpza"
    const town = [full, full.replace(/\s+[a-z]{4}$/, "")].find(t => t && name.toLowerCase().endsWith(" " + t));
    if (town) name = name.slice(0, -town.length - 1);
  }
  name = name.replace(/[#\-]?\d{4,}.*$/, "").trim() || name.trim();
  return name === "." || !name ? "Payment with no name" : name;
}

const MAP = [
  [/grocer/i, "grocer", "need"], [/takeaway|restaurant|coffee/i, "eating", "want"],
  [/fuel|transport|parking|taxi|vehicle/i, "transport", "need"],
  [/subscription/i, ["subscri", "fun"], "want"], [/donation/i, ["giving"], "need"], [/allowance/i, ["family"], "need"], [/^fees$/i, ["fee"], "need"],
  [/going out|entertain|movie|gaming/i, "fun", "want"],
  [/cloth|online store|furniture|gift|electronic/i, "shopping", "want"],
  [/health|medical|pharmac|doctor/i, "health", "need"]
];
const UNSURE = /digital payments|uncategorised|allowance|online store|personal care|other personal/i;

function guess(S, bankCat, parent) {
  const find = w => S.categories.find(c => c.name.toLowerCase().includes(w));
  const other = find("other") || S.categories[S.categories.length - 1];
  const hit = MAP.find(m => m[0].test(bankCat)) || MAP.find(m => m[0].test(parent));
  if (!hit) return { cat: other.id, kind: "need", sure: !UNSURE.test(bankCat) && !!bankCat };
  const c = [].concat(hit[1]).map(find).find(Boolean);
  return { cat: (c || other).id, kind: hit[2], sure: !!c && !UNSURE.test(bankCat) };
}

function isBill(S, name, amt) {
  const key = " " + norm(name) + " ";
  return S.bills.some(b => {
    const words = norm(b.name).split(" ").filter(w => w.length > 2);
    return words.length && words.every(w => key.includes(" " + w + " ")) && Math.abs(b.amount - amt) <= b.amount * 0.35;
  });
}

function read(text, S) {
  const rows = csv(text);
  const head = (rows.shift() || []).map(h => h.trim().toLowerCase());
  const col = n => head.indexOf(n);
  const need = ["transaction date", "description", "money in", "money out"];
  if (need.some(n => col(n) < 0)) throw new Error("format");
  const g = (r, n) => { const i = col(n); return i < 0 ? "" : (r[i] || ""); };
  const seen = S.imp || {}, rules = S.rules || {}, count = {};
  const out = { groups: [], fees: {}, feeTotal: 0, feeCount: 0, dup: 0, manual: 0, transfers: 0, income: 0, pending: 0, keys: [], again: [], upto: 0, n: 0 };
  const byKey = {};
  // Payments already in Steady, so a statement that's laid out differently is still recognised. Each one can be matched once.
  const old = S.tx.filter(t => t.imp && t.kind !== "goal" && t.note !== "Bank fees").map(t => ({ amt: cents(t.amt), ts: t.ts, name: bare(t.note), used: false }));
  (S.debts || []).forEach(d => d.log.forEach(x => { if (x.imp && x.amt < 0) old.push({ amt: cents(-x.amt), ts: x.ts, name: null, used: false }); }));
  const oldFees = {}; S.tx.forEach(t => { if (t.imp && t.note === "Bank fees") oldFees[dayOf(t.ts)] = r2((oldFees[dayOf(t.ts)] || 0) + t.amt); });
  const fileFees = {}; let first = Infinity;
  const pick = f => { const m = old.find(o => !o.used && f(o)); if (m) m.used = true; return m; };
  const claim = (amt, ts, name) => {
    const c = cents(amt), same = o => o.amt === c && apart(o.ts, ts) === 0;
    return pick(o => o.amt === c && o.ts === ts && (o.name === null || o.name === name)) || pick(o => same(o) && sameTime(o.ts, ts) && o.name === name)
      || pick(o => same(o) && sameTime(o.ts, ts) && (o.name === null || alike(o.name, name)));
  };
  const hand = S.tx.filter(t => !t.imp && t.kind !== "goal").map(t => ({ t, used: false }));

  const fresh = [];
  rows.forEach(r => {
    const desc = g(r, "description").trim(), orig = g(r, "original description");
    const ts = when(g(r, "transaction date")) || when(g(r, "posting date"));
    const inn = amount(g(r, "money in")), paid = Math.abs(amount(g(r, "money out"))), fee = Math.abs(amount(g(r, "fee")));
    const bankCat = g(r, "category"), parent = g(r, "parent category");
    if (!ts) return;
    if (/^\(pending\)/i.test(desc)) { out.pending++; return; }
    out.upto = Math.max(out.upto, ts); first = Math.min(first, dayOf(ts));
    if (!inn && !paid && !fee) return;                       // declined, no money moved
    if (/^transfer$/i.test(bankCat.trim())) { out.transfers++; return; }
    const refund = inn > 0 && /refund/i.test(parent + bankCat);
    if (inn > 0 && !refund) { out.income++; return; }

    const sig = [g(r, "account").slice(-4), g(r, "transaction date"), orig.trim(), inn, paid, fee].join("|");
    count[sig] = (count[sig] || 0) + 1;
    const key = hash(sig + "|" + count[sig]);
    // second fingerprint: the day, the amounts and the balance after it, which stay the same however the file is laid out
    const bal = g(r, "balance").trim(), sig2 = ["b", dayOf(ts), cents(inn), cents(paid), cents(fee), bal ? cents(amount(bal)) : orig.trim()].join("|");
    count[sig2] = (count[sig2] || 0) + 1;
    const key2 = hash(sig2 + "|" + count[sig2]), known = seen[key] || seen[key2];
    const isFee = fee && !paid && !inn, fday = dayOf(ts);
    if (isFee) fileFees[fday] = r2((fileFees[fday] || 0) + fee);
    if (known) { out.dup++; out.again.push(key, key2); if (!isFee) claim(refund ? -inn : r2(paid + fee), ts, norm(shop(desc, orig))); return; }
    fresh.push({ desc, orig, ts, inn, paid, fee, bankCat, parent, refund, isFee, keys: [key, key2] });
  });
  const rowAmt = f => f.refund ? -f.inn : r2(f.paid + f.fee), rowName = f => norm(shop(f.desc, f.orig));
  fresh.forEach(f => { if (!f.isFee) f.dup = !!claim(rowAmt(f), f.ts, rowName(f)); });
  const loose = [];
  fresh.forEach(f => {
    if (f.isFee || f.dup) return;
    const c = cents(rowAmt(f)), nm = rowName(f), m = pick(o => o.amt === c && apart(o.ts, f.ts) === 0 && (o.name === null || alike(o.name, nm))) || pick(o => o.amt === c && o.name === nm && apart(o.ts, f.ts) <= 3 && dayOf(o.ts) >= first);
    if (m) loose.push(f);
  });
  if (loose.length >= LOOSE) loose.forEach(f => { f.dup = true; });
  fresh.forEach(({ desc, orig, ts, inn, paid, fee, bankCat, parent, refund, isFee, keys, dup }) => {

    if (isFee) {
      const d = new Date(ts); d.setHours(12, 0, 0, 0);
      out.fees[d.getTime()] = r2((out.fees[d.getTime()] || 0) + fee);
      out.feeTotal = r2(out.feeTotal + fee); out.feeCount++; out.keys.push(...keys); return;
    }
    const amt = refund ? -inn : r2(paid + fee);
    if (dup) { out.dup++; out.again.push(...keys); return; }
    if (!refund) {
      const m = hand.find(h => !h.used && Math.abs(h.t.amt - amt) <= 1 && Math.abs(h.t.ts - ts) <= 2 * DAY);
      if (m) { m.used = true; out.manual++; out.keys.push(...keys); return; }
    }
    const name = shop(desc, orig), bill = !refund && isBill(S, name, amt);
    const gk = norm(name) + (bill ? "#bill" : "");
    let grp = byKey[gk];
    if (!grp) {
      const rule = rules[gk], gs = guess(S, bankCat, parent);
      const known = rule && (rule.act.startsWith("debt:") ? (S.debts || []).some(d => "debt:" + d.id === rule.act) : rule.act !== "log" || S.categories.some(c => c.id === rule.cat));
      grp = byKey[gk] = { gk, name, items: [], refundOnly: true, act: bill ? "bill" : "log", cat: gs.cat, kind: gs.kind, sure: bill || gs.sure };
      if (known) Object.assign(grp, { act: rule.act, cat: rule.cat || gs.cat, kind: rule.kind || gs.kind, sure: true, ruled: true });
      out.groups.push(grp);
    }
    if (!refund && grp.refundOnly) {                         // a real purchase says more than a refund row
      if (grp.items.length && !grp.ruled) Object.assign(grp, guess(S, bankCat, parent));
      grp.refundOnly = false;
    }
    grp.items.push({ amt, ts }); out.keys.push(...keys); out.n++;
  });
  // fees are stored as one total a day, so only add what that day doesn't have yet
  Object.keys(out.fees).forEach(d => {
    const k = dayOf(+d), add = r2(Math.min(out.fees[d], Math.max(0, fileFees[k] - (out.dup ? oldFees[k] || 0 : 0))));
    out.feeTotal = r2(out.feeTotal - out.fees[d] + add); if (add > 0) out.fees[d] = add; else delete out.fees[d];
  });
  if (!(out.feeTotal > 0)) out.feeCount = 0;
  if (!out.groups.length && !out.feeCount && !out.manual) { out.again.push(...out.keys); out.keys = []; }
  out.groups.forEach(x => { x.total = r2(x.items.reduce((t, i) => t + i.amt, 0)); });
  out.groups.sort((a, b) => Math.abs(b.total) - Math.abs(a.total));
  return out;
}

function apply(S, res, uid) {
  const batch = uid(); let n = 0;
  S.imp = S.imp || {}; S.rules = S.rules || {};
  res.keys.forEach(k => { S.imp[k] = batch; });
  res.again.forEach(k => { S.imp[k] = S.imp[k] || "again"; });   // remember the new layout, and keep it if this import is undone
  res.groups.forEach(g => {
    S.rules[g.gk] = { act: g.act, cat: g.cat, kind: g.kind };
    if (g.act.startsWith("debt:")) {                         // payments towards a debt; skip ones already logged by hand
      const d = (S.debts || []).find(x => "debt:" + x.id === g.act);
      if (d) g.items.filter(i => i.amt > 0).forEach(i => {
        if (!d.log.some(x => !x.imp && Math.abs(x.amt + i.amt) <= 1 && Math.abs(x.ts - i.ts) <= 5 * DAY)) d.log.push({ id: uid(), amt: -i.amt, ts: i.ts, note: "From bank statement", imp: batch, ok: true });
      });
      return;
    }
    if (g.act !== "log") return;
    g.items.forEach(i => { S.tx.push({ id: uid(), amt: i.amt, cat: g.cat, kind: g.kind, note: g.name + (i.amt < 0 ? " refund" : ""), ts: i.ts, imp: batch, ok: true }); n++; });
  });
  const other = (S.categories.find(c => /bank fee/i.test(c.name)) || S.categories.find(c => /other/i.test(c.name)) || S.categories[S.categories.length - 1]).id;
  Object.keys(res.fees).forEach(d => { S.tx.push({ id: uid(), amt: res.fees[d], cat: other, kind: "need", note: "Bank fees", ts: +d, imp: batch, ok: true }); });
  S.lastImport = { id: batch, n, upto: Math.max(res.upto, (S.lastImport && S.lastImport.upto) || 0), prev: (S.lastImport && S.lastImport.upto) || 0 };
  return n;
}
function undo(S) {
  const L = S.lastImport; if (!L || !L.id) return;
  S.tx = S.tx.filter(t => t.imp !== L.id);
  (S.debts || []).forEach(d => { d.log = d.log.filter(x => x.imp !== L.id); });
  Object.keys(S.imp || {}).forEach(k => { if (S.imp[k] === L.id) delete S.imp[k]; });
  S.lastImport = L.prev ? { id: "", n: 0, upto: L.prev, prev: 0 } : null;
}

// Payments that went in twice: same shop, amount and day (give or take the bank's own date shift) from two different imports
function dupes(S) {
  const out = [], order = [], by = {};
  S.tx.forEach(t => { if (t.imp && t.kind !== "goal") { if (!by[t.imp]) { by[t.imp] = []; order.push(t.imp); } by[t.imp].push(t); } });
  const kept = [];
  order.forEach(b => {
    const pool = kept.map(t => ({ t, used: false })), lo = Math.min(...kept.map(t => dayOf(t.ts))), hi = Math.max(...kept.map(t => dayOf(t.ts)));
    const from = Math.min(...by[b].map(t => dayOf(t.ts))), rest = [];
    const take = f => { const m = pool.find(o => !o.used && f(o.t)); if (m) m.used = true; return m; };
    by[b].forEach(t => { if (!t.ok && take(o => cents(o.amt) === cents(t.amt) && apart(o.ts, t.ts) === 0 && sameTime(o.ts, t.ts) && alike(bare(o.note), bare(t.note)))) out.push({ id: t.id, amt: t.amt, ts: t.ts, name: t.note }); else rest.push(t); });
    const shifted = [];
    rest.forEach(t => {
      const d = dayOf(t.ts);
      if (!t.ok && take(o => cents(o.amt) === cents(t.amt) && apart(o.ts, t.ts) === 0 && alike(bare(o.note), bare(t.note)))) { shifted.push(t); return; }
      if (!t.ok && t.note !== "Bank fees" && d >= lo && d <= hi && take(o => cents(o.amt) === cents(t.amt) && bare(o.note) === bare(t.note) && apart(o.ts, t.ts) <= 3 && dayOf(o.ts) >= from)) shifted.push(t);
      else kept.push(t);
    });
    // leftover part-day fees from a statement that was otherwise a repeat
    const again = new Set(out.map(o => o.id));
    if (by[b].filter(t => again.has(t.id)).length + shifted.length >= LOOSE) by[b].forEach(t => {
      if (t.ok || t.note !== "Bank fees" || again.has(t.id) || !pool.some(o => o.t.note === "Bank fees" && apart(o.t.ts, t.ts) === 0)) return;
      out.push({ id: t.id, amt: t.amt, ts: t.ts, name: t.note }); kept.splice(kept.indexOf(t), 1);
    });
    if (shifted.length >= LOOSE) shifted.forEach(t => out.push({ id: t.id, amt: t.amt, ts: t.ts, name: t.note })); else kept.push(...shifted);
  });
  (S.debts || []).forEach(d => {
    const seen = [];
    d.log.forEach(x => {
      if (!x.imp || x.amt > 0) return;
      const m = seen.find(o => !o.used && o.x.imp !== x.imp && cents(o.x.amt) === cents(x.amt) && apart(o.x.ts, x.ts) === 0);
      if (m && !x.ok) { m.used = true; out.push({ id: x.id, debt: d.id, amt: -x.amt, ts: x.ts, name: d.name + " payment" }); } else seen.push({ x, used: false });
    });
  });
  return out;
}
function dropDupes(S, list) {
  const ids = new Set(list.map(x => x.id));
  S.tx = S.tx.filter(t => !ids.has(t.id));
  (S.debts || []).forEach(d => { d.log = d.log.filter(x => !ids.has(x.id)); });
}

/* ---------- screens ---------- */
const day = t => new Date(t).toLocaleDateString("en-ZA", { day: "numeric", month: "short" });

function open(x) {
  const S = x.state();
  x.openSheet(`
    <h2>Import bank statement</h2>
    <p class="sub">In the Capitec app, export your transactions as a CSV and choose the file here. It's fine if the dates overlap with last time.</p>
    <label class="field"><span>Statement file (CSV)</span><input class="input" type="file" id="im-file"></label>
    <details style="margin-bottom:14px"><summary class="link">Can't choose the file? Paste it instead</summary>
      <textarea class="input" id="im-text" aria-label="Statement text" placeholder="Open the CSV, copy everything and paste it here" style="margin:10px 0 8px"></textarea>
      <button class="btn block" id="im-go">Read this text</button></details>
    <div id="im-err" role="alert"></div>
    ${S.lastImport && S.lastImport.id ? `<button class="btn ghost block" id="im-undo">Undo last import (${S.lastImport.n} purchases)</button>` : ""}
  `, sh => {
    const fail = m => { sh.querySelector("#im-err").innerHTML = `<div class="hint bad">${m}</div>`; };
    const go = text => {
      let res;
      try { res = read(text, x.state()); }
      catch (e) { return fail("This doesn't look like a Capitec CSV export. Check that you chose CSV and not PDF."); }
      if (!res.keys.length) return fail(`Nothing new here. ${res.dup ? "Everything in this file is already in Steady." : "There were no purchases in this file."}`);
      review(x, res);
    };
    sh.querySelector("#im-file").onchange = async e => {
      const f = e.target.files[0]; if (!f) return;
      try { go(await f.text()); } catch (err) { fail("Couldn't open that file. Try pasting the text instead."); }
    };
    sh.querySelector("#im-go").onclick = () => go(sh.querySelector("#im-text").value);
    const u = sh.querySelector("#im-undo");
    if (u) u.onclick = () => {
      if (u.dataset.sure !== "1") { u.dataset.sure = "1"; u.textContent = "Tap again to undo"; return; }
      undo(x.state()); x.closeSheet(); x.commit("Last import removed");
    };
  });
}

function openDupes(x) {
  const list = dupes(x.state()).sort((a, b) => b.ts - a.ts); if (!list.length) return;
  x.openSheet(`<h2>Imported twice</h2><p class="sub">These ${list.length} came in again from a second statement. Removing them leaves the first copy of each in Steady.</p>
    <div class="sheet-btns" style="margin-bottom:14px"><button class="btn primary block" id="du-go">Remove ${list.length} duplicate${list.length === 1 ? "" : "s"}</button><button class="btn block" id="du-no">Keep them, they're real</button></div>
    <div class="rows">${list.map(t => `<div class="row"><div class="main"><div class="t">${x.esc(t.name)}</div><div class="d">${day(t.ts)}</div></div><div class="amt">${x.money(t.amt)}</div></div>`).join("")}</div>`, sh => {
    sh.querySelector("#du-go").onclick = () => { dropDupes(x.state(), list); x.closeSheet(); x.commit(list.length + (list.length === 1 ? " duplicate" : " duplicates") + " removed"); };
    sh.querySelector("#du-no").onclick = () => {
      const S = x.state(), ids = new Set(list.map(t => t.id));
      S.tx.forEach(t => { if (ids.has(t.id)) t.ok = true; }); (S.debts || []).forEach(d => d.log.forEach(t => { if (ids.has(t.id)) t.ok = true; }));
      x.closeSheet(); x.commit("Kept");
    };
  });
}

function review(x, res) {
  const S = x.state(), e = x.esc, p = x.periodFor(Date.now());
  const card = (g, i) => {
    const a = Math.min(...g.items.map(t => t.ts)), b = Math.max(...g.items.map(t => t.ts));
    const dates = day(a) === day(b) ? day(a) : day(a) + " to " + day(b);
    return `<div style="padding:12px 0;border-top:1px solid var(--line)">
      <div style="display:flex;justify-content:space-between;gap:10px"><b style="min-width:0;overflow-wrap:anywhere">${e(g.name)}</b><span class="num">${x.money(g.total)}</span></div>
      <div class="muted small" style="margin-bottom:8px">${g.items.length > 1 ? g.items.length + " payments, " : ""}${dates}</div>
      <div style="display:grid;grid-template-columns:minmax(0,1fr) 92px;gap:8px">
        <select class="input" data-g="${i}" aria-label="Category for ${e(g.name)}">
          ${S.categories.map(c => `<option value="${c.id}" ${g.act === "log" && g.cat === c.id ? "selected" : ""}>${e(c.name)}</option>`).join("")}
          <option value="#bill" ${g.act === "bill" ? "selected" : ""}>Bill, already set aside</option>
          ${(S.debts || []).map(d => `<option value="#debt:${d.id}" ${g.act === "debt:" + d.id ? "selected" : ""}>Payment on ${e(d.name)}</option>`).join("")}
          <option value="#skip" ${g.act === "skip" ? "selected" : ""}>Don't count this</option></select>
        <button class="btn" style="min-height:46px;padding:8px" data-k="${i}"></button></div></div>`;
  };
  const list = f => res.groups.map((g, i) => f(g) ? card(g, i) : "").join("");
  const check = res.groups.filter(g => !g.sure).length, sorted = res.groups.length - check;
  const left = [res.transfers && res.transfers + " transfers between your own accounts", res.income && res.income + " payments received",
    res.pending && res.pending + " pending (they'll come in once they clear)", res.manual && res.manual + " you'd already logged by hand", res.dup && res.dup + " already imported"].filter(Boolean);
  x.openSheet(`
    <h2>Check and import</h2><p class="sub">Steady remembers your choices for next time.</p>
    <div class="hint" id="im-sum"></div>
    ${check ? `<h3 style="font-size:1rem">Check these (${check})</h3>${list(g => !g.sure)}` : ""}
    ${sorted ? `<details ${check ? "" : "open"} style="margin:14px 0"><summary class="link">Sorted for you (${sorted})</summary>${list(g => g.sure)}</details>` : ""}
    ${res.feeCount ? `<p class="muted small">Plus ${x.money(res.feeTotal)} in bank fees, added up per day.</p>` : ""}
    ${left.length ? `<p class="muted small">Left out: ${left.join(", ")}.</p>` : ""}
    <div class="sheet-btns"><button class="btn primary block" id="im-save">Import</button><button class="btn ghost block" id="im-cancel">Cancel</button></div>
  `, sh => {
    const paint = () => {
      let all = res.feeTotal, now = 0;
      res.groups.forEach(g => { if (g.act === "log") g.items.forEach(i => { all += i.amt; if (i.ts >= p.start) now += i.amt; }); });
      Object.keys(res.fees).forEach(d => { if (+d >= p.start) now += res.fees[d]; });
      sh.querySelector("#im-sum").innerHTML = `Adds <b>${x.money(r2(all))}</b> of spending. <b>${x.money(r2(now))}</b> of it falls in this pay period.`;
      sh.querySelectorAll("[data-k]").forEach(b => {
        const g = res.groups[+b.dataset.k], want = g.kind === "want";
        b.disabled = g.act !== "log"; b.textContent = want ? "Want" : "Need";
        b.setAttribute("aria-label", g.name + ": " + (want ? "want" : "need") + ". Tap to change");
        b.style.background = want ? "var(--want-soft)" : "var(--accent-soft)"; b.style.color = want ? "var(--want)" : "var(--accent)";
      });
    };
    sh.addEventListener("change", ev => {
      const i = ev.target.dataset.g; if (i === undefined) return;
      const g = res.groups[+i], v = ev.target.value;
      if (v[0] === "#") g.act = v.slice(1); else { g.act = "log"; g.cat = v; }
      paint();
    });
    sh.addEventListener("click", ev => {
      const b = ev.target.closest("[data-k]"); if (!b) return;
      const g = res.groups[+b.dataset.k]; g.kind = g.kind === "want" ? "need" : "want"; paint();
    });
    sh.querySelector("#im-cancel").onclick = () => x.closeSheet();
    sh.querySelector("#im-save").onclick = () => { const n = apply(x.state(), res, x.uid); x.closeSheet(); x.commit("Imported " + n + (n === 1 ? " purchase" : " purchases")); };
    paint();
  });
}

const api = { read, apply, undo, open, day, dupes, dropDupes, openDupes };
if (typeof module !== "undefined" && module.exports) module.exports = api; else root.SteadyImport = api;
})(typeof window !== "undefined" ? window : globalThis);
