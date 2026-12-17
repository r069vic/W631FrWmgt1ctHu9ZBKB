// One-off probe of LINE Travel's flight search for a fixed-date Taipei round trip (which roundType, how to tell low-cost carriers).
// node probe_line.mjs TPE NGO 2026-12-30 2027-01-03
const [X, Y, OUT, BACK] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const URL_ = 'https://travel.line.me/content-api/flights/tickets:search';
const H = { 'content-type': 'application/json', origin: 'https://travel.line.me', referer: 'https://travel.line.me/flights/list', 'accept-language': 'zh-TW', 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36' };
const FSC = 'CI,BR,CX,JL,JX,KE,NH,OZ,BI'.split(',');
async function run(label, over, segs) {
  const body = { page: 1, pageSize: 20, flightSegments: segs, airlines: [], roundType: 2, cabinClass: 1, numOfAdult: 1, numOfChildren: 0, numOfBaby: 0, order: 'asc', orderBy: 'priceAfterDiscount', linePointsRebateOnly: true, maxTransferCount: 0, ...over };
  let last = null, http = 0;
  for (let i = 0; i < 6; i++) {
    try {
      const r = await fetch(URL_, { method: 'POST', headers: H, body: JSON.stringify(body), signal: AbortSignal.timeout(30000) });
      http = r.status; const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch {}
      last = j && j.data; if (!last) { console.log(label, 'http', http, 'body', t.slice(0, 300)); return; }
      if (last.status === 'UpdatesComplete') break;
    } catch (e) { console.log(label, 'error', String(e).slice(0, 100)); return; }
    await sleep(15000);
  }
  const items = (last && last.items) || [];
  const names = [...new Set(items.flatMap((x) => (x.marketingAirlines || []).map((a) => a.code ? a.code + ':' + a.name : a.name)))];
  console.log(`${label} http ${http} status ${last && last.status} total ${last && last.paging && last.paging.total} items ${items.length} airlines [${names.join(', ')}]`);
  console.log('  prices', items.slice(0, 8).map((x) => `${Math.round(x.priceAfterDiscount ?? x.totalFare)}/${(x.marketingAirlines || []).map((a) => a.name).join('+')}/${x.numberOfTransfer}`).join(' | '));
  if (items[0]) console.log('  item0', JSON.stringify(items[0]).slice(0, 1800));
}
const rt = [{ departDate: OUT, fromAirport: X, toAirport: Y }, { departDate: BACK, fromAirport: Y, toAirport: X }];
for (const rtype of [1, 2, 3]) {
  await run(`rt roundType=${rtype} ANY`, { roundType: rtype }, rt);
}
await run('rt roundType=2 FSC filter', { airlines: FSC }, rt);
await run('one-way roundType=1 ANY out', { roundType: 1 }, [rt[0]]);
await run('one-way roundType=0 ANY out', { roundType: 0 }, [rt[0]]);
