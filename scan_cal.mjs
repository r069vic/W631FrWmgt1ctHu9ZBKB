// Calendar scan: reads Google Flights date-picker prices (every departure day, ~11 months) with the full-service filter.
// Kinds (one job per route and trip length):
//   same  X>TPE ... TPE>X, stay about 94 / 185 days: lengths 91-97 and 182-188 are read and the cheapest per departure day is kept
//         (Google has no cached price for many single long-stay lengths; the union covers about 80% of days)
//   rt    TPE>X ... X>TPE, 5 / 6 / 7 days (one page; the trip length is switched in the calendar), plus 3 days for the
//         指定日期 watch (watch.json); the Worker keeps 3 days out of the rt cards
//   ow1   TPE>X one-way      ow2   X>TPE one-way
// Low-cost carrier kinds (廉航 tabs): lrt / low1 / low2 = rt / ow1 / ow2 on Taiwan, Japan, Korea and Hong Kong LCCs, Japan/Korea/HK airports.
// Keys: 'X' (Taoyuan) or 'X@TSA' (Songshan).
// node scan_cal.mjs --kinds same,rt,ow1,ow2 --airports KIX,BKK --shard 0 --shards 5 --out results/cal-0.json
import puppeteer from 'puppeteer-core';
import { writeFileSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { dirname, join } from 'node:path';

const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
// DMK (Bangkok Don Mueang) is left out: none of the seven carriers fly there.
const ALL = 'HND,NRT,NGO,KIX,FUK,CTS,TAK,KMJ,OKA,OKJ,HKG,BKK,KUL,SIN,SGN,HAN,DAD,ICN,GMP,PUS,BWN,HND@TSA,GMP@TSA'.split(',');
const FULL = ['BR', 'CI', 'JX', 'JL', 'NH', 'KE', 'OZ', 'CX', 'BI']; // EVA, China Airlines, STARLUX, JAL, ANA, Korean Air, Asiana, Cathay, Royal Brunei
// Tigerair Taiwan, Peach, Jetstar Japan, ZIPAIR, Spring Japan, Jeju Air, T'way, Air Busan, Jin Air, Air Seoul, Eastar Jet, HK Express
const LCC = ['IT', 'MM', 'GK', 'ZG', 'IJ', '7C', 'TW', 'BX', 'LJ', 'RS', 'ZE', 'UO'];
// Japan incl. the small airports Tigerair Taiwan flies from Taipei (ISG, KMQ, KCZ, YGJ, HSG, OIT, KMI, KIJ, AXT, HNA, FKS)
const LCC_ALL = 'NRT,HND,KIX,NGO,FUK,CTS,OKA,OKJ,KMJ,TAK,SDJ,HKD,IBR,KOJ,ISG,KMQ,KCZ,YGJ,HSG,OIT,KMI,KIJ,AXT,HNA,FKS,ICN,GMP,PUS,CJU,TAE,HKG'.split(',');
const isL = (k) => /^l(rt|ow1|ow2)$/.test(k), baseOf = (k) => (isL(k) ? k.slice(1) : k);
const CENTERS = [94, 185], range = (c) => [-3, -2, -1, 0, 1, 2, 3].map((d) => c + d);
const WATCH_LEN = 3;
const LENS = { same: CENTERS, rt: [5, 6, 7, WATCH_LEN], ow1: [0], ow2: [0], lrt: [3, 4, 5, 6, 7], low1: [0], low2: [0] }; // LCC round trips 3-7 days: routes flown 2-3 times a week match only some lengths
const KINDS = arg('kinds', 'same,rt,ow1,ow2').split(',').filter((k) => LENS[k]);
const AIRPORTS_ARG = arg('airports', '').split(',').filter(Boolean);
const airportsOf = (k) => AIRPORTS_ARG.length ? AIRPORTS_ARG.filter((a) => !isL(k) || !a.includes('@')) : isL(k) ? LCC_ALL : ALL;
const SHARD = +arg('shard', 0), SHARDS = +arg('shards', 1);
const OUT = arg('out', `results/cal-${SHARD}.json`);
const MAX_FLIPS = 12;
// spread the load: wait a random 0..STAGGER s before the first job and GAP/2..GAP*1.5 s between jobs
const STAGGER = +arg('stagger', 0), GAP = +arg('gap', 0);

const DAY = 864e5, iso = (t) => new Date(t).toISOString().slice(0, 10);
const tomorrow = iso(Date.now() + DAY);
// 指定日期 for one destination (watch.json entries with "a", out / back = lists of days): the full-service round trip of that
// airport also reads the stay lengths (nights) the watch needs that LENS.rt lacks, on the same page. Low-cost lrt already reads 3-7.
// Dropped once every outbound day has passed. Like WATCH_LEN, these lengths get no refill page loads.
const RWATCH = (() => { try { return JSON.parse(readFileSync(new URL('./watch.json', import.meta.url), 'utf8')).filter((w) => w.a && Array.isArray(w.out) && Array.isArray(w.back)); } catch { return []; } })();
const nights = (o, b) => Math.round((Date.parse(b) - Date.parse(o)) / DAY);
const extraLens = (a) => [...new Set(RWATCH.filter((w) => w.a === a && w.out.some((o) => o >= tomorrow))
  .flatMap((w) => w.out.flatMap((o) => w.back.map((b) => nights(o, b)))))].filter((L) => L > 0 && L <= 14 && !LENS.rt.includes(L)).sort((x, y) => x - y);
const jobs = [];
for (const k of KINDS) for (const a of airportsOf(k)) {
  if (k === 'rt' && extraLens(a).length) jobs.push({ k, a, lens: [...LENS[k], ...extraLens(a)], extra: extraLens(a) });
  else if (baseOf(k) === 'rt') jobs.push({ k, a, lens: LENS[k] });
  else if (k === 'same') for (const c of CENTERS) jobs.push({ k, a, lens: range(c), center: c });
  else for (const L of LENS[k]) jobs.push({ k, a, lens: [L] });
}
// Low-cost runs: each shard takes one region, all three kinds (lrt, low1, low2) of its airports, instead of jobs dealt out
// round-robin. 10 groups for the 10 shards of cal.yml; an airport missing here falls back to its position in LCC_ALL.
const LCC_GROUPS = [
  ['東京', 'NRT,HND,IBR'], ['北海道・東北', 'CTS,HKD,AXT,HNA'], ['東北・北陸', 'SDJ,FKS,KIJ,KMQ'], ['名古屋・大阪', 'NGO,KIX'],
  ['中國・四國', 'OKJ,YGJ,TAK,KCZ'], ['九州北', 'FUK,HSG,OIT'], ['九州南', 'KMJ,KOJ,KMI'], ['沖繩', 'OKA,ISG'],
  ['韓國', 'ICN,GMP,PUS'], ['韓國・香港', 'CJU,TAE,HKG'],
].map(([name, a]) => ({ name, a: a.split(',') }));
const lccGroup = (a) => { const g = LCC_GROUPS.findIndex((x) => x.a.includes(a)); return g >= 0 ? g : LCC_ALL.indexOf(a); };
const byRegion = KINDS.every(isL);
const mine = byRegion ? jobs.filter((j) => lccGroup(j.a) % SHARDS === SHARD) : jobs.filter((_, i) => i % SHARDS === SHARD);
console.log(`calendar kinds=${KINDS.join(',')} jobs=${jobs.length} shard ${SHARD}/${SHARDS}: ${mine.length}` +
  (byRegion ? ` [${LCC_GROUPS.filter((_, g) => g % SHARDS === SHARD).map((x) => x.name).join(', ')}] ${[...new Set(mine.map((j) => j.a))].join(',')}` : ''));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const varint = (n) => { const o = []; while (n > 127) { o.push((n & 127) | 128); n = Math.floor(n / 128); } o.push(n); return Buffer.from(o); };
const field = (no, wire, payload) => Buffer.concat([varint(no * 8 + wire), payload]);
const str = (no, s) => { const b = Buffer.from(s); return field(no, 2, Buffer.concat([varint(b.length), b])); };
const msg = (no, b) => field(no, 2, Buffer.concat([varint(b.length), b]));
const num = (no, n) => field(no, 0, varint(n));
const apb = (c) => Buffer.concat([num(1, 1), str(2, c)]);
const leg = (f, t, d, air = FULL) => msg(3, Buffer.concat([str(2, d), num(5, 0) /* nonstop only */, ...air.map((a) => str(6, a)), msg(13, apb(f)), msg(14, apb(t))]));
// the search that opens the calendar: first departure tomorrow, return after the first trip length
const tfs = (j) => {
  const [X, H = 'TPE'] = j.a.split('@'), L = j.lens[0], back = iso(Date.parse(tomorrow) + L * DAY), k = baseOf(j.k), air = isL(j.k) ? LCC : FULL;
  const legs = k === 'same' ? [leg(X, H, tomorrow, air), leg(H, X, back, air)] : k === 'rt' ? [leg(H, X, tomorrow, air), leg(X, H, back, air)] : k === 'ow1' ? [leg(H, X, tomorrow, air)] : [leg(X, H, tomorrow, air)];
  return Buffer.concat([...legs, num(8, 1), num(9, 1), num(19, L ? 1 : 2)]).toString('base64url');
};
const launch = () => puppeteer.launch({ executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: 'new', args: ['--lang=zh-TW', '--no-sandbox', '--disable-dev-shm-usage'] });

// priced day cells currently in the calendar: [[date, price]]; the exact price is in an aria-label ", 20397 新台幣"
const readCells = (p) => p.evaluate(() => [...document.querySelectorAll('[role=gridcell][data-iso]')].map((c) => {
  const l = [...c.querySelectorAll('[aria-label]')].map((x) => x.getAttribute('aria-label')).find((t) => t.includes('新台幣'));
  return l ? [c.getAttribute('data-iso'), +l.replace(/[^0-9]/g, '')] : null;
}).filter(Boolean));
const lenLabel = (p) => p.evaluate(() => [...document.querySelectorAll('*')].find((e) => e.children.length === 0 && /日行程/.test(e.textContent) && e.offsetParent)?.textContent || '');
const clickByLabel = (p, re) => p.evaluate((src) => { const r = new RegExp(src); const b = [...document.querySelectorAll('button,[role=button]')].find((e) => r.test(e.getAttribute('aria-label') || '') && e.offsetParent); if (b) { b.click(); return true; } return false; }, re);
// the arrows next to "N 日行程": dir 1 = right (one day longer), -1 = left (one day shorter)
const stepLen = (p, dir) => p.evaluate((dir) => { const lab = [...document.querySelectorAll('*')].find((e) => e.children.length === 0 && /日行程/.test(e.textContent) && e.offsetParent); let box = lab; for (let k = 0; k < 4 && box; k++) { box = box.parentElement; const bs = [...box.querySelectorAll('button,[role=button]')]; if (bs.length >= 2) { bs[dir > 0 ? bs.length - 1 : bs.length - 2].click(); return true; } } return false; }, dir);
const lenNow = async (p) => parseInt(await lenLabel(p), 10) || 0;
// step the trip length to L one click at a time (Google moves one day per click), waiting for the label each time
async function setLen(p, L) {
  for (let n = 0; n < 12; n++) {
    const cur = await lenNow(p); if (cur === L) return true; if (!cur) return false;
    await stepLen(p, L > cur ? 1 : -1);
    for (let i = 0; i < 12 && (await lenNow(p)) === cur; i++) await sleep(400);
  }
  return (await lenNow(p)) === L;
}

// earliest date shown in the calendar right now
const firstShown = (p) => p.evaluate(() => [...document.querySelectorAll('[role=gridcell][data-iso]')].filter((c) => c.offsetParent).map((c) => c.getAttribute('data-iso')).sort()[0] || '');
// Reads backward from where the calendar is, until the first month (used after a trip-length switch, so no flipping back first).
async function readBack(p, map) {
  const add = (cells) => { let n = 0; for (const [d, v] of cells) if (d >= tomorrow && v > 0) { if (!(d in map)) n++; map[d] = v; } return n; };
  add(await readCells(p));
  for (let f = 0; f < MAX_FLIPS + 2; f++) {
    if ((await firstShown(p)) <= tomorrow) break;
    if (!(await clickByLabel(p, '^上一頁$'))) break;
    for (let i = 0; i < 10; i++) { await sleep(700); if (add(await readCells(p))) break; }
  }
}
// Reads every month: flips forward until no new priced day shows up.
async function readAll(p, map) {
  const add = (cells) => { let n = 0; for (const [d, v] of cells) if (d >= tomorrow && v > 0) { if (!(d in map)) n++; map[d] = v; } return n; };
  add(await readCells(p));
  // a month can come back empty (no cached prices); stop after two empty months in a row
  for (let f = 0, empty = 0; f < MAX_FLIPS && empty < 2; f++) {
    if (!(await clickByLabel(p, '^下一頁$'))) break;
    let got = 0; for (let i = 0; i < 10 && !got; i++) { await sleep(700); got = add(await readCells(p)); }
    empty = got ? 0 : empty + 1;
  }
}

const stats = { tries: 0, errs: 0 };
const DEBUG = !!process.env.CAL_DEBUG; const dbg = (...x) => DEBUG && console.log('  dbg', ...x);
let b = await launch(); const results = []; let n = 0;
// Opens the calendar for job j (first length j.lens[0]) and reads every length in j.lens into out[L].
// Retries the whole page up to `tries` times while nothing at all was read.
async function scanLens(j, out, tries) {
  for (let at = 1; at <= tries && !j.lens.some((L) => out[L]); at++) {
    const p = await b.newPage(); stats.tries++;
    try {
      await p.setExtraHTTPHeaders({ 'Accept-Language': 'zh-TW' }); await p.setViewport({ width: 1300, height: 1500 });
      await p.goto(`https://www.google.com/travel/flights?tfs=${tfs(j)}&hl=zh-TW&gl=TW&curr=TWD`, { waitUntil: 'networkidle2', timeout: 60000 });
      if (await p.evaluate(() => /系統發生錯誤/.test(document.body.innerText))) { stats.errs++; throw new Error('google error'); }
      const dep = await p.waitForFunction(() => [...document.querySelectorAll('input')].find((x) => x.getAttribute('aria-label') === '去程' && x.offsetParent), { timeout: 30000 });
      await dep.asElement().click();
      for (let i = 0; i < 15; i++) { await sleep(700); if ((await readCells(p)).length) break; }
      dbg(j.k, j.a, 'try', at, 'opened: cells', (await readCells(p)).length, 'label', JSON.stringify(await lenLabel(p)), 'first', await firstShown(p));
      if (DEBUG && !(await readCells(p)).length) dbg(j.k, j.a, 'page text', JSON.stringify(await p.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').slice(0, 700))));
      for (let li = 0; li < j.lens.length; li++) {
        const L = j.lens[li];
        if (li > 0) {
          // switch the trip length in place (up or down); read from wherever the calendar now is
          await setLen(p, L);
          for (let i = 0; i < 10 && !(await lenLabel(p)).startsWith(L + ' '); i++) await sleep(500);
          if (!(await lenLabel(p)).startsWith(L + ' ')) { dbg(j.k, j.a, 'switch to', L, 'failed, label', JSON.stringify(await lenLabel(p))); break; }
          await sleep(1500);
        }
        // after a switch Google usually shows the first month again; read backward only if it stayed at the end
        const map = {}; if (li > 0 && (await firstShown(p)) > tomorrow) await readBack(p, map); else await readAll(p, map);
        if (Object.keys(map).length) out[L] = Object.entries(map).sort();
        dbg(j.k, j.a, 'len', L, 'label', JSON.stringify(await lenLabel(p)), 'days', Object.keys(map).length, 'first', await firstShown(p));
        if (DEBUG && !Object.keys(map).length) await p.screenshot({ path: `results/dbg-${j.k}-${j.a}-${L}-try${at}.png` }).catch(() => {});
      }
    } catch (e) { dbg(j.k, j.a, 'try', at, 'error', String(e).slice(0, 120)); if (DEBUG) dbg(j.k, j.a, 'url', p.url().slice(0, 160), 'text', JSON.stringify(await p.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').slice(0, 700)).catch(() => ''))); } finally { await p.close().catch(() => {}); }
    if (!j.lens.some((L) => out[L])) await sleep(5000 * at);
  }
}
// A length that came back short is read once more on its own page (one extra page load per length at most):
//  - daily routes: another length of the same route has 200+ priced days and this one has less than half of that
//    (on routes flown a few times a week some lengths are empty for real, so they are not re-read);
//  - any route: less than half of the priced days the last runs got for the same route and length (needs 20+ before).
const REFILL_MIN_DAYS = 200, PREV_MIN_DAYS = 20;
// days per "kind|airport|length" in the last 3 history files (data/cal/<day>.json.gz, written by merge_cal.mjs)
const prevDays = {};
try {
  for (const f of readdirSync('data/cal').filter((x) => /^\d{4}-\d{2}-\d{2}\.json\.gz$/.test(x)).sort().slice(-3)) {
    const day = JSON.parse(gunzipSync(readFileSync(join('data/cal', f))).toString());
    for (const [k, m] of Object.entries(day)) prevDays[k] = Math.max(prevDays[k] || 0, Object.keys(m).length);
  }
} catch {}
stats.refills = 0; stats.refilled = 0;
for (const j of mine) {
  if (n > 0 && GAP) await sleep(GAP * (0.5 + Math.random()) * 1000);
  if (n > 0 && n % 15 === 0) { await b.close().catch(() => {}); b = await launch(); }
  const out = {};
  // up to 4 tries: Google answers a share of page loads with its error page
  await scanLens(j, out, 4);
  if (!j.center) {
    const watchOnly = (L) => j.k === 'rt' && (L === WATCH_LEN || (j.extra || []).includes(L));
    const cnt = (L) => (out[L] || []).length, most = Math.max(0, ...j.lens.filter((L) => !watchOnly(L)).map(cnt));
    const short = j.lens.filter((L) => {
      const prev = prevDays[`${j.k}|${j.a}|${L}`] || 0;
      if (watchOnly(L)) return false; // watch lengths: no refill page loads
      return (j.lens.length > 1 && most >= REFILL_MIN_DAYS && cnt(L) < most / 2) || (prev >= PREV_MIN_DAYS && cnt(L) < prev / 2);
    });
    for (const L of short) {
      const extra = {}; stats.refills++;
      await scanLens({ ...j, lens: [L] }, extra, 1);
      if ((extra[L] || []).length > cnt(L)) { out[L] = Object.entries({ ...Object.fromEntries(out[L] || []), ...Object.fromEntries(extra[L]) }).sort(); stats.refilled++; }
      dbg(j.k, j.a, 'refill', L, 'now', cnt(L));
    }
  }
  if (j.center) {
    // cheapest per departure day across the lengths; entries are [date, price, length]
    const m = {};
    for (const L of j.lens) for (const [d, p] of out[L] || []) if (!(d in m) || p < m[d][0]) m[d] = [p, L];
    results.push({ k: j.k, a: j.a, len: j.center, prices: Object.entries(m).sort().map(([d, [p, L]]) => [d, p, L]), ts: new Date().toISOString() });
  } else for (const L of j.lens) results.push({ k: j.k, a: j.a, len: L, prices: out[L] || [], ts: new Date().toISOString() });
  n++; console.log(`${n}/${mine.length} ${j.k} ${j.a} ${j.lens.map((L) => L + ':' + (out[L] ? out[L].length : 0)).join(' ')}`);
  mkdirSync(dirname(OUT), { recursive: true }); writeFileSync(OUT, JSON.stringify({ mode: 'cal', results, stats })); // keep progress if the job is cut off
}
await b.close();
console.log(`done ${results.filter((r) => r.prices.length).length}/${results.length} with prices, google errors ${stats.errs}/${stats.tries}, refilled lengths ${stats.refilled}/${stats.refills}`);
