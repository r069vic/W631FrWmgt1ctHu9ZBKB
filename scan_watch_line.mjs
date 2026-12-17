// 指定日期 (watch.json entries with "a" and out / back day lists) priced from LINE Travel's JSON API, nonstop only:
//   fsc  full-service round trip   (airlines filtered to the full-service list)
//   lcc  low-cost round trip       (cheapest itinerary whose carriers are all outside the full-service list)
//   ow1 / ow2  cheapest one-way out / back (any carrier; lcc = no full-service carrier on it)
// Same search protocol as scan_line.mjs: POST starts the search ("UpdatesPending"), asking again returns what has been collected
// until "UpdatesComplete". A search that fails or does not complete is left out (the Worker keeps what it had); "complete with no
// itinerary" is sent as p 0 (no nonstop flight).
// node scan_watch_line.mjs --out out/watch-line.json
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const OUT = arg('out', 'out/watch-line.json'), WAIT_S = +arg('wait', 20), MAX_WAITS = +arg('max-waits', 9);
const FSC = 'CI,BR,CX,JL,JX,KE,NH,OZ,BI'.split(',');
const DAY = 864e5, iso = (t) => new Date(t).toISOString().slice(0, 10);
const tomorrow = iso(Date.now() + 8 * 36e5 + DAY);
const WATCHES = (() => { try { return JSON.parse(readFileSync(new URL('./watch.json', import.meta.url), 'utf8')).filter((w) => w.a && Array.isArray(w.out) && Array.isArray(w.back)); } catch { return []; } })();
const hubOf = (c) => (c === 'HND' || c === 'GMP' ? 'TSA' : 'TPE');

const jobs = [];
for (const w of WATCHES) {
  const H = hubOf(w.a), outs = w.out.filter((o) => o >= tomorrow);
  for (const o of outs) {
    jobs.push({ a: w.a, t: 'ow1', d: o, roundType: 0, airlines: [], segs: [{ departDate: o, fromAirport: H, toAirport: w.a }] });
    for (const b of w.back) if (b > o) for (const t of ['fsc', 'lcc']) jobs.push({ a: w.a, t, o, b, roundType: 1, airlines: t === 'fsc' ? FSC : [], segs: [{ departDate: o, fromAirport: H, toAirport: w.a }, { departDate: b, fromAirport: w.a, toAirport: H }] });
  }
  if (outs.length) for (const b of w.back) jobs.push({ a: w.a, t: 'ow2', d: b, roundType: 0, airlines: [], segs: [{ departDate: b, fromAirport: w.a, toAirport: H }] });
}
console.log(`watch line scan: ${WATCHES.length} watch(es), ${jobs.length} searches`);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const URL_ = 'https://travel.line.me/content-api/flights/tickets:search';
const HEADERS = { 'content-type': 'application/json', origin: 'https://travel.line.me', referer: 'https://travel.line.me/flights/list', 'accept-language': 'zh-TW', 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36' };
const bodyOf = (j) => JSON.stringify({ page: 1, pageSize: 50, flightSegments: j.segs, airlines: j.airlines, roundType: j.roundType, cabinClass: 1, numOfAdult: 1, numOfChildren: 0, numOfBaby: 0, order: 'asc', orderBy: 'priceAfterDiscount', linePointsRebateOnly: true, maxTransferCount: 0 });
async function post(j) {
  const body = bodyOf(j);
  for (let at = 1; at <= 3; at++) {
    try {
      const r = await fetch(URL_, { method: 'POST', headers: HEADERS, body, signal: AbortSignal.timeout(30000) });
      if (r.status >= 500 && at < 3) { await sleep(2000); continue; }
      const txt = await r.text(); let json = null; try { json = JSON.parse(txt); } catch {}
      return { http: r.status, json };
    } catch (e) { if (at === 3) return { http: 0, error: String(e).slice(0, 100) }; await sleep(2000); }
  }
}
const state = jobs.map((j) => ({ j, done: false, failed: false, last: null, err: '' }));
const poll = async (s) => {
  const r = await post(s.j);
  if (r.http !== 200 || !r.json || !r.json.data) { s.failed = true; s.err = `http ${r.http}${r.error ? ' ' + r.error : ''}`; return; }
  s.last = r.json.data; if (r.json.data.status === 'UpdatesComplete') s.done = true;
};
await Promise.all(state.map(poll));
for (let w = 1; w <= MAX_WAITS; w++) {
  const pending = state.filter((s) => !s.done && !s.failed);
  if (!pending.length) break;
  console.log(`wait ${w}: ${pending.length} pending`);
  await sleep(WAIT_S * 1000);
  await Promise.all(pending.map(poll));
}

const hm = (t) => (t || '').slice(11, 16);
const codes = (x) => (x.marketingAirlines || []).map((a) => a.code);
const isLcc = (x) => codes(x).length > 0 && codes(x).every((c) => !FSC.includes(c));
const isFsc = (x) => codes(x).length > 0 && codes(x).every((c) => FSC.includes(c));
const ts = new Date().toISOString();
const results = [], skipped = [];
for (const s of state) {
  const { j } = s;
  if (s.failed || !s.done) { skipped.push(`${j.t} ${j.o || j.d}${j.b ? '>' + j.b : ''} ${s.failed ? s.err : 'not complete'}`); continue; }
  const items = (s.last.items || []).filter((x) => x.numberOfTransfer === 0 && Number.isFinite(x.priceAfterDiscount ?? x.totalFare));
  const pickIt = j.t === 'fsc' ? items.find(isFsc) : j.t === 'lcc' ? items.find(isLcc) : items[0];
  const r = { a: j.a, t: j.t, ts, p: pickIt ? Math.round(pickIt.priceAfterDiscount ?? pickIt.totalFare) : 0, air: '', lcc: false };
  if (j.o) r.o = j.o; if (j.b) r.b = j.b; if (j.d) r.d = j.d;
  if (pickIt) {
    r.air = [...new Set((pickIt.marketingAirlines || []).map((a) => a.name))].join('＋') + ' ' + hm(pickIt.departTime) + (j.t === 'fsc' || j.t === 'lcc' ? '／' + hm(pickIt.returnDepartTime) : '');
    r.lcc = j.t === 'ow1' || j.t === 'ow2' ? isLcc(pickIt) : j.t === 'lcc';
  }
  results.push(r);
}
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify({ results, skipped }, null, 1));
for (const r of results) console.log(`${r.a} ${r.t.padEnd(3)} ${(r.o || r.d)}${r.b ? ' > ' + r.b : ''}  ${r.p ? 'NT$' + r.p : '—'}  ${r.air}`);
console.log(`done ${results.length}/${jobs.length} answered, skipped ${skipped.length}${skipped.length ? ': ' + skipped.join('; ') : ''}`);
