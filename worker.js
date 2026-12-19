/**
 * Cloudflare Worker untuk Torn Tracker (24/7 Auto-Restock + CORS Proxy + Auto-Summary)
 * Environment Variables (opsional di Dashboard Cloudflare):
 *   YATA_URL = "https://yata.yt/api/v1/travel/export/"
 *   PROM_URL = "https://..." (URL endpoint JSON Prometheus jika ada)
 * KV Binding (wajib):
 *   TORN_KV
 */

const TRACK_ITEMS = [
  "sheep plushie", "teddy bear plushie", "kitten plushie", "jaguar plushie",
  "wolverine plushie", "nessie plushie", "red fox plushie", "monkey plushie",
  "chamois plushie", "panda plushie", "camel plushie", "stingray plushie", "lion plushie",
  "dahlia", "banana orchid", "crocus", "orchid", "heather", "ceibo flower",
  "edelweiss", "cherry blossom", "peony", "tribulus omanense", "african violet",
  "shark fin", "turtle shell"
];
const TRACK_SET = new Set([...TRACK_ITEMS, "xanax@can", "xanax@jap", "xanax@sou", "xanax@uni"]);
const FLOWERS = new Set(["dahlia","banana orchid","crocus","orchid","heather","ceibo flower","edelweiss","cherry blossom","peony","tribulus omanense","african violet"]);
// Item "laku keras" (habis dalam hitungan menit): tanpa jarak minimal antar restock,
// restock = kenaikan stok >= FAST_MIN (ubah angka di bawah ini lalu upload ulang worker.js),
// hanya RESTOCK dan SOLD_OUT yang dicatat (HALF_50% dilewati).
const FAST_SET = new Set(["xanax@can", "xanax@jap", "xanax@sou", "xanax@uni", "shark fin", "turtle shell"]);
const FAST_MIN = 100;
const isFast = n => FAST_SET.has(n);
const gapMs = n => isFast(n) ? 0 : (FLOWERS.has(n) ? 60 : 25) * 60000;
const STATE_KEY = "torn_tracker_state_v1";
const MIN_POLL_MS = 45000;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Admin-Token"
};
const ALLOWED_PROXY_HOSTS = new Set(["yata.yt", "api.prombot.co.uk"]);

function jsonResp(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS, ...extraHeaders }
  });
}

function normTs(v) {
  const n = Number(v);
  if (!n || !isFinite(n)) return 0;
  return n < 1e12 ? n * 1000 : n;
}

function parseDurMs(v) {
  const n = Number(v);
  if (!n || !isFinite(n)) return 0;
  return n < 500 ? n * 60000 : n < 86400 ? n * 1000 : 0;
}

function wibFull(ts) {
  return new Date(ts).toLocaleString("sv-SE", { timeZone: "Asia/Jakarta" }).replace(" ", " ");
}

function walk(o, cb) {
  if (Array.isArray(o)) o.forEach(x => walk(x, cb));
  else if (o && typeof o === "object") {
    cb(o);
    Object.values(o).forEach(v => walk(v, cb));
  }
}

const XC=["can","jap","sou","uni"];
const ccOf=v=>{const s=String(v||"").toLowerCase();return XC.find(c=>c===s)||(s.includes("canada")?"can":s.includes("japan")?"jap":s.includes("south africa")?"sou":s.includes("kingdom")?"uni":"")};
function parseStock(j, src) {
  const out = {};
  const rootTs = normTs(j.timestamp || j.update || j.updated || j.last_updated || 0);
  let maxU = rootTs;

  const extract=(o,cTs,cc)=>{
    const nm = o.name || o.item_name;
    if (typeof nm !== "string") return;
    let k=nm.toLowerCase();
    if(k==="xanax"){const x=cc||ccOf(o.country||o.country_name);if(!x)return;k="xanax@"+x}else if(!TRACK_SET.has(k))return;
    const q = o.quantity ?? o.stock ?? o.amount;
    if (q == null) return;
    const u = normTs(o.update || o.updated || o.last_updated || o.timestamp || cTs);
    if (u > maxU) maxU = u;
    const avgRestock = parseDurMs(o.avg_restock || o.average_restock_time || o.restock_avg || 0);
    const avgSell = parseDurMs(o.avg_sellout || o.average_time_to_sell_out || o.sellout_avg || o.sell_out || 0);
    const nextRestock = normTs(o.next_restock || o.next_restock_might_happen || o.estimated_restock || 0);
    const prev = out[k];
    if (!prev || u >= prev.u) {
      out[k] = { q: Number(q), c: Number(o.cost ?? o.price) || 0, u, src, avgRestock, avgSell, nextRestock };
    }
  };

  const roots = [j.stocks, j.countries, j.data, j].filter(x => x && typeof x === "object" && !Array.isArray(x));
  for (const rt of roots) {
    for (const [ck, cv] of Object.entries(rt)) {
      if (!cv || typeof cv !== "object") continue;
      const cTs = normTs(cv.update || cv.updated || cv.last_updated || cv.timestamp || rootTs);
      if (cTs > maxU) maxU = cTs;
      const arr = Array.isArray(cv) ? cv : Array.isArray(cv.stocks) ? cv.stocks : Array.isArray(cv.items) ? cv.items : null;
      if (arr) {
        for (const o of arr) if (o && typeof o === "object") extract(o,cTs,ccOf(ck)||ccOf(cv.country||cv.name));
      }
    }
  }
  if (!Object.keys(out).length) walk(j, o => { if (o && typeof o === "object") extract(o, rootTs); });
  return { items: out, u: maxU || Date.now() };
}

function compactLogs(S) {
  const raw = (S.logs || []).filter(l => !l.startsWith("[SUMMARY]") && !l.startsWith("# Auto-summary"));
  const map = {};
  for (const [k, v] of Object.entries(S.summary || {})) {
    const pn = v.peakN || v.count || 0;
    const hn = v.halfN || v.count || 0;
    const sn = v.sellN || v.count || 0;
    map[k] = {
      count: v.count || 0,
      pkSum: (v.avgPeak || 0) * pn, pkN: v.avgPeak ? pn : 0,
      hfSum: ((v.avgHalfMs || 0) / 60000) * hn, hfN: v.avgHalfMs ? hn : 0,
      slSum: ((v.avgSellMs || 0) / 60000) * sn, slN: v.avgSellMs ? sn : 0,
      wtSum: ((v.avgWaitMs || 0) / 60000) * (v.waitN || 0), wtN: v.avgWaitMs ? (v.waitN || v.count || 0) : 0
    };
  }
  for (const ln of raw) {
    const p = ln.split("|").map(x => x.trim());
    if (p.length < 4) continue;
    const k = p[2].toLowerCase();
    const ev = p[3].toUpperCase();
    const st = map[k] || (map[k] = { count: 0, pkSum: 0, pkN: 0, hfSum: 0, hfN: 0, slSum: 0, slN: 0, wtSum: 0, wtN: 0 });
    if (ev === "RESTOCK") {
      st.count++;
      const pk = Number((ln.match(/peak=(\d+)/) || [])[1] || 0);
      if (pk) { st.pkSum += pk; st.pkN++; }
      const wt = Number((ln.match(/wait_dur=([\d.]+)m/) || [])[1] || 0);
      if (wt >= 1 && wt <= 180) { st.wtSum += wt; st.wtN++; }
    } else if (ev === "HALF_50%") {
      const el = Number((ln.match(/elapsed=([\d.]+)m/) || [])[1] || 0);
      if (el >= 1 && el <= 900) { st.hfSum += el; st.hfN++; }
    } else if (ev === "SOLD_OUT") {
      const sd = Number((ln.match(/sell_dur=([\d.]+)m/) || [])[1] || 0);
      if (sd >= (isFast(k) ? 0.1 : 1) && sd <= 900) { st.slSum += sd; st.slN++; }
    }
  }
  const out = [`# Auto-summary ${wibFull(Date.now())} WIB`];
  const nextSummary = {};
  for (const k of Object.keys(map).sort()) {
    const st = map[k];
    const cnt = Math.max(st.count, st.pkN, 1);
    const ap = st.pkN ? Number((st.pkSum / st.pkN).toFixed(1)) : 0;
    const ah = st.hfN ? Number((st.hfSum / st.hfN).toFixed(1)) : 0;
    const asl = st.slN ? Number((st.slSum / st.slN).toFixed(1)) : 0;
    const aw = st.wtN ? Number((st.wtSum / st.wtN).toFixed(1)) : 0;
    out.push(`[SUMMARY] ${k} | count=${cnt} | avg_peak=${ap} | pn=${st.pkN} | avg_half=${ah}m | hn=${st.hfN} | avg_sell=${asl}m | sn=${st.slN} | avg_wait=${aw}m | wn=${st.wtN}`);
    nextSummary[k] = { count: cnt, peakN: st.pkN, halfN: st.hfN, sellN: st.slN, waitN: st.wtN, avgPeak: ap, avgHalfMs: ah * 60000, avgSellMs: asl * 60000, avgWaitMs: aw * 60000 };
  }
  S.summary = nextSummary;
  S.logs = out;
}

async function loadState(env) {
  const empty = { stk: {}, ev: {}, zero: {}, track: {}, hist: {}, summary: {}, logs: [], provInfo: {}, stkT: 0 };
  if (!env.TORN_KV) return empty;
  try {
    const raw = await env.TORN_KV.get(STATE_KEY);
    return raw ? Object.assign(empty, JSON.parse(raw)) : empty;
  } catch {
    return empty;
  }
}

function trackAbroad(S, j) {
  const A = S.abroad || (S.abroad = {}), now = Date.now(), T = [1, 10, 20, 50, 100, 200];
  for (const [cc, cv] of Object.entries(j.stocks || {})) {
    const u = normTs(cv.update);
    for (const o of cv.stocks || []) {
      const k = o.id + "@" + cc, q = Number(o.quantity) || 0;
      let a = A[k];
      if (!a) a = A[k] = { q, u, r: [], v: 0 };
      if (!a.c) { a.s = now; a.n = 0; a.c = T.map(() => 0); }
      a.n++; T.forEach((t, i) => { if (q >= t) a.c[i]++; });
      if (u > a.u) {
        const d = q - a.q;
        if (d >= Math.max(20, a.q * 0.2)) {
          if (!a.r.length || u - a.r[a.r.length - 1] >= 25 * 60000) a.r = [...a.r, u].slice(-10);
        } else if (d < 0 && q > 0) {
          const rate = -d / ((u - a.u) / 60000);
          a.v = a.v ? a.v * 0.7 + rate * 0.3 : rate;
        }
        a.q = q; a.u = u;
      }
    }
  }
}

// Satu kali polling: ambil data YATA/Prometheus, deteksi restock/sold out, ubah objek S (tanpa menyimpan ke KV).
async function pollInto(env, S, force = false) {
  const now = Date.now();
  if (!force && S.stkT && now - S.stkT < MIN_POLL_MS) {
    return { ok: true, skipped: true, important: false };
  }

  const reqs = [];
  const yataUrl = (env.YATA_URL || "https://yata.yt/api/v1/travel/export/").trim();
  const promUrl = (env.PROM_URL || "").trim();
  if (yataUrl) reqs.push({ name: "YATA", url: yataUrl });
  if (promUrl) reqs.push({ name: "Prometheus", url: promUrl });

  const results = await Promise.allSettled(
    reqs.map(async r => {
      const resp = await fetch(r.url, { headers: { "User-Agent": "TornTrackerWorker/1.0", Accept: "application/json" } });
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      const j = await resp.json();
      if (r.name === "YATA") trackAbroad(S, j);
      return { name: r.name, data: parseStock(j, r.name) };
    })
  );

  const merged = {};
  const pInfo = {};
  for (let i = 0; i < results.length; i++) {
    const nm = reqs[i].name;
    const r = results[i];
    if (r.status === "fulfilled") {
      const cnt = Object.keys(r.value.data.items).length;
      pInfo[nm] = { ok: cnt > 0, n: cnt, u: r.value.data.u };
      if (cnt) {
        for (const [ik, val] of Object.entries(r.value.data.items)) {
          const cur = merged[ik];
          if (!cur || val.u > cur.u || (val.u === cur.u && val.q !== cur.q && nm === "Prometheus")) {
            merged[ik] = val;
          }
        }
      }
    } else {
      pInfo[nm] = { ok: false, n: 0, u: 0 };
    }
  }

  S.provInfo = pInfo;
  if (!Object.keys(merged).length) {
    return { ok: false, important: false };
  }

  let changed = false;
  const newLogs = [];
  for (const n in merged) {
    const o = S.stk[n];
    const nw = merged[n];
    if (o && nw.u && o.u && nw.u <= o.u) { merged[n] = o; continue; }
    const evTs = nw.u || now;
    const tr = S.track[n] || (S.track[n] = { peak: 0, restockAt: 0, halfAt: 0, zeroAt: 0 });
    if (!o || o.q !== nw.q || o.u !== nw.u) changed = true;

    if (o) {
      if (isFast(n) ? (nw.q - o.q >= FAST_MIN) : ((o.q === 0 && nw.q >= 50) || (nw.q - o.q >= Math.max(50, o.q * 0.2)))) {
        const a = S.ev[n] || (S.ev[n] = []);
        if (!a.length || evTs - a[a.length - 1] >= gapMs(n)) {
          a.push(evTs);
          if (a.length > 30) a.shift();
          const prevZ = tr.zeroAt || S.zero[n] || 0;
          const waitMs = (prevZ && evTs > prevZ && (evTs - prevZ) <= 180 * 60000) ? (evTs - prevZ) : 0;
          tr.peak = nw.q; tr.restockAt = evTs; tr.halfAt = 0; tr.zeroAt = 0; tr.lastWaitMs = waitMs;
          delete S.zero[n];
          newLogs.push(`${wibFull(evTs)} WIB | ${nw.src} | ${n} | RESTOCK | qty=${nw.q} | peak=${nw.q}${waitMs ? " | wait_dur=" + Math.round(waitMs / 60000) + "m" : ""}`);
        }
      } else if (!isFast(n) && tr.peak > 0 && !tr.halfAt && nw.q > 0 && nw.q <= tr.peak * 0.5) {
        tr.halfAt = evTs;
        newLogs.push(`${wibFull(evTs)} WIB | ${nw.src} | ${n} | HALF_50% | qty=${nw.q}/${tr.peak} | elapsed=${Math.round((evTs - tr.restockAt) / 60000)}m`);
      } else if (o.q > 0 && nw.q === 0) {
        S.zero[n] = evTs; tr.zeroAt = evTs;
        if (tr.restockAt) {
          const hs = S.hist[n] || (S.hist[n] = []);
          hs.push({ peak: tr.peak, restockAt: tr.restockAt, halfAt: tr.halfAt, zeroAt: evTs, halfMs: tr.halfAt ? tr.halfAt - tr.restockAt : 0, sellMs: evTs - tr.restockAt, waitMs: tr.lastWaitMs || 0 });
          if (hs.length > 30) hs.shift();
        }
        newLogs.push(`${wibFull(evTs)} WIB | ${nw.src} | ${n} | SOLD_OUT | qty=0 | sell_dur=${tr.restockAt ? (isFast(n) ? ((evTs - tr.restockAt) / 60000).toFixed(1) : Math.round((evTs - tr.restockAt) / 60000)) + "m" : "-"}`);
      }
    } else {
      if (nw.q === 0) S.zero[n] = S.zero[n] || evTs;
    }
  }

  if (newLogs.length) {
    S.logs.push(...newLogs);
    if (S.logs.length > 800) compactLogs(S);
    changed = true;
  }
  S.stk = merged;
  S.stkT = now;
  return { ok: true, important: newLogs.length > 0 };
}

async function runPoll(env, force = false) {
  const S = await loadState(env);
  const r = await pollInto(env, S, force);
  if (env.TORN_KV && force && r.ok && !r.skipped) {
    S.savedAt = Date.now();
    await env.TORN_KV.put(STATE_KEY, JSON.stringify(S));
  }
  return { ok: r.ok, skipped: r.skipped, state: S };
}

// Cron tiap 1 menit, polling POLLS_PER_RUN kali per eksekusi (jarak 30 detik) supaya sesuai interval update YATA/Prometheus.
// KV hanya ditulis saat ada event (RESTOCK/HALF/SOLD_OUT) atau heartbeat tiap +-3 menit,
// jadi tetap di bawah batas 1.000 write/hari paket gratis (heartbeat ~480/hari + event).
// Jika di log Cloudflare muncul error "exceeded CPU", ubah POLLS_PER_RUN menjadi 1.
const POLLS_PER_RUN = 2;
const POLL_SPACING_MS = 30000;
const HEARTBEAT_MS = 170000;

async function runCron(env) {
  const S = await loadState(env);
  let anyOk = false;
  let important = false;
  for (let i = 0; i < POLLS_PER_RUN; i++) {
    if (i > 0) await new Promise(r => setTimeout(r, POLL_SPACING_MS));
    try {
      const r = await pollInto(env, S, true);
      if (r.ok) anyOk = true;
      if (r.important) important = true;
    } catch (e) {
      important = true;
    }
  }
  const due = !S.savedAt || Date.now() - S.savedAt >= HEARTBEAT_MS;
  if (env.TORN_KV && anyOk && (important || due)) {
    S.savedAt = Date.now();
    await env.TORN_KV.put(STATE_KEY, JSON.stringify(S));
  }
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    const url = new URL(request.url);

    if (url.pathname === "/api/health") {
      return jsonResp({ ok: true, worker: true, kv: Boolean(env.TORN_KV), mode: "public-cdn-cache" });
    }

    if (url.pathname === "/api/public") {
      const cache = typeof caches !== "undefined" ? caches.default : null;
      const cacheKey = new Request(url.origin + "/api/public", { method: "GET" });
      if (cache) {
        const hit = await cache.match(cacheKey);
        if (hit) return hit;
      }
      let S = await loadState(env);
      if (!S.stkT) {
        const polled = await runPoll(env, false);
        S = polled.state;
      }
      const resp = jsonResp(
        { ok: true, cachedAt: Date.now(), ...S },
        200,
        { "Cache-Control": "public, max-age=45, s-maxage=45" }
      );
      if (cache && ctx && typeof ctx.waitUntil === "function") {
        ctx.waitUntil(cache.put(cacheKey, resp.clone()));
      }
      return resp;
    }

    if (url.pathname === "/api/state") {
      const S = await loadState(env);
      if (!S.stkT || Date.now() - S.stkT > 180000) {
        const polled = await runPoll(env, false);
        return jsonResp({ ok: polled.ok, ...polled.state }, 200, { "Cache-Control": "public, max-age=30, s-maxage=30" });
      }
      return jsonResp({ ok: true, ...S }, 200, { "Cache-Control": "public, max-age=30, s-maxage=30" });
    }

    if (url.pathname === "/api/poll") {
      const S = await loadState(env);
      if (S.stkT && Date.now() - S.stkT < 110000) {
        return jsonResp({ ok: true, skipped: true, ...S });
      }
      const polled = await runPoll(env, false);
      return jsonResp({ ok: polled.ok, skipped: Boolean(polled.skipped), ...polled.state });
    }

    if (url.pathname === "/api/logs") {
      if (request.method === "DELETE") {
        const adm = (env.ADMIN_TOKEN || "").trim();
        const tok = request.headers.get("X-Admin-Token") || url.searchParams.get("token") || "";
        if (!adm || tok !== adm) {
          return jsonResp({ error: "Forbidden: read-only public worker" }, 403);
        }
        const S = await loadState(env);
        S.logs = []; S.hist = {}; S.track = {}; S.summary = {}; S.ev = {}; S.zero = {};
        if (env.TORN_KV) await env.TORN_KV.put(STATE_KEY, JSON.stringify(S));
        return jsonResp({ ok: true, bytes: 0 });
      }
      const S = await loadState(env);
      const text = (S.logs || []).join("\n");
      return jsonResp({ ok: true, text, bytes: new TextEncoder().encode(text).length }, 200, { "Cache-Control": "public, max-age=30, s-maxage=30" });
    }

    if (url.pathname === "/api/proxy") {
      const target = (url.searchParams.get("url") || "").trim();
      let parsed;
      try { parsed = new URL(target); } catch { return jsonResp({ error: "Invalid url" }, 400); }
      if (!["https:", "http:"].includes(parsed.protocol) || !ALLOWED_PROXY_HOSTS.has(parsed.hostname)) {
        return jsonResp({ error: "Host not allowed" }, 403);
      }
      try {
        const resp = await fetch(target, { headers: { "User-Agent": "TornTrackerWorker/1.0", Accept: "application/json" } });
        const body = await resp.text();
        return new Response(body, {
          status: resp.status,
          headers: { "Content-Type": resp.headers.get("Content-Type") || "application/json", ...CORS_HEADERS }
        });
      } catch (err) {
        return jsonResp({ error: err.message }, 502);
      }
    }

    return jsonResp({ ok: true, endpoints: ["/api/public", "/api/state", "/api/logs", "/api/proxy"] });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runCron(env));
  }
};
