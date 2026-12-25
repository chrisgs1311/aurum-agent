const http = require('http');
const fs = require('fs');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const SECRET = process.env.WEBHOOK_SECRET;
const TD_KEY = process.env.TWELVEDATA_KEY;
const ORIGIN = process.env.ALLOWED_ORIGIN || 'https://aurum-agent-cvil.onrender.com';
const FILE = process.env.DATA_FILE || './candles.json';
const BASE = 5 * 60 * 1000; // se reciben velas de 5 min
const MAX = 5000;
const TF = { '5min': 1, '15min': 3, '1h': 12, '4h': 48 };

if (!SECRET) { console.error('Falta WEBHOOK_SECRET'); process.exit(1); }

let bars = [];
try { bars = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch {}
const cache = new Map();

const send = (res, code, body) => {
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': ORIGIN,
    'Cache-Control': 'no-store'
  });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
};

const same = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// acepta epoch en segundos, milisegundos o texto ISO
const toMs = t => {
  const n = Number(t);
  if (Number.isFinite(n)) return n < 1e12 ? n * 1000 : n;
  return Date.parse(t);
};

function addBar(p) {
  const t = Math.floor(toMs(p.t) / BASE) * BASE;
  const [o, h, l, c] = [p.o, p.h, p.l, p.c].map(Number);
  if (![t, o, h, l, c].every(x => Number.isFinite(x) && x > 0)) return false;
  if (h < Math.max(o, c, l) || l > Math.min(o, c)) return false;
  const bar = { t, o, h, l, c, v: Number(p.v) || 0 };
  const i = bars.findIndex(b => b.t === t);
  if (i >= 0) bars[i] = bar; else bars.push(bar);
  bars.sort((a, b) => a.t - b.t);
  if (bars.length > MAX) bars = bars.slice(-MAX);
  fs.writeFile(FILE, JSON.stringify(bars), e => e && console.error(e.message));
  return true;
}

function aggregate(n) {
  const size = BASE * n, out = [];
  for (const b of bars) {
    const t = Math.floor(b.t / size) * size;
    const last = out[out.length - 1];
    if (last && last.t === t) {
      last.h = Math.max(last.h, b.h);
      last.l = Math.min(last.l, b.l);
      last.c = b.c;
      last.v += b.v;
    } else out.push({ ...b, t });
  }
  return out;
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');

  if (req.method === 'POST' && url.pathname === '/webhook/nq') {
    if (!same(url.searchParams.get('key') || '', SECRET)) return send(res, 401, { error: 'no autorizado' });
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 10000) return send(res, 413, { error: 'muy grande' });
    }
    let ok = false;
    try { ok = addBar(JSON.parse(raw)); } catch {}
    if (!ok) console.warn('Payload rechazado:', raw.slice(0, 500));
    return send(res, ok ? 200 : 400, { ok });
  }

  if (url.pathname === '/candles') {
    const n = TF[url.searchParams.get('tf') || '15min'];
    if (!n) return send(res, 400, { error: 'tf inválido' });
    const lastBar = bars.length ? bars[bars.length - 1].t : null;
    return send(res, 200, { lastBar, candles: aggregate(n).slice(-500) });
  }

  // proxy de Twelve Data para no exponer la llave
  const m = url.pathname.match(/^\/td\/(price|quote|time_series)$/);
  if (m) {
    if (req.headers.origin !== ORIGIN) return send(res, 403, { error: 'origen no permitido' });
    url.searchParams.delete('apikey');
    const qs = url.searchParams.toString();
    const id = m[1] + '?' + qs;
    const hit = cache.get(id);
    if (hit && Date.now() - hit.at < 60000) return send(res, 200, hit.body);
    try {
      const r = await fetch(`https://api.twelvedata.com/${id}&apikey=${TD_KEY}`);
      const body = await r.text();
      if (cache.size > 100) cache.clear();
      cache.set(id, { at: Date.now(), body });
      return send(res, r.status, body);
    } catch { return send(res, 502, { error: 'Twelve Data no respondió' }); }
  }

  send(res, 404, { error: 'no existe' });
}).listen(PORT, () => console.log('AURUM server en puerto ' + PORT));
