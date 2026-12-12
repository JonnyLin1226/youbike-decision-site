/* YouBike 借還站助手（靜態網站）
 * 機率表由 export_site_data.py 預先算好（data/st/<站號>.bin），這裡只查表與排序；
 * 「現在出發」時直接向臺北市資料大平臺抓即時車數（該端點允許跨網域讀取）。
 * 排序規則與 planner.py 相同：期望總時間＝步行＋騎乘＋步行＋撲空機率 × 改去隔壁站的時間。
 */
"use strict";
const DATA = "data/";
const LIVE_URL = "https://tcgbusfs.blob.core.windows.net/dotapp/youbike/v2/youbike_immediate.json";
const WALK = 80, RIDE = 200, DET = 1.3, NO_BACKUP = 15, LIVE_TTL = 60e3;

const S = {
  meta: null, stations: [], byId: new Map(), tab: new Map(), live: null, liveAt: 0, liveFail: false,
  o: null, d: null, liveMode: true, t: 1080, day: "weekday", walk: 400, thr: 0.8, sel: 0, plans: [], dial: [],
};
const $ = id => document.getElementById(id);

/* ---------- 工具 ---------- */
function taipeiNow() {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei", year: "numeric", month: "2-digit",
    day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(new Date());
  const g = k => parts.find(x => x.type === k).value;
  return { date: `${g("year")}-${g("month")}-${g("day")}`, min: (+g("hour") % 24) * 60 + +g("minute") };
}
function daytypeOf(date) {
  const wd = new Date(date + "T12:00:00+08:00").getUTCDay();
  return wd === 0 || wd === 6 || S.meta.holidays.includes(date) ? "holiday" : "weekday";
}
const hav = (a, b, c, d) => { const R = 6371000, r = Math.PI / 180, x = (c - a) * r, y = (d - b) * r;
  const s = Math.sin(x / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin(y / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(s)); };
const ceil5 = m => Math.max(5, Math.ceil(m / 5) * 5);
const hhmm = m => `${String(Math.floor(((m % 1440) + 1440) % 1440 / 60)).padStart(2, "0")}:${String(((m % 60) + 60) % 60).padStart(2, "0")}`;
const pct = p => `${Math.round(p * 100)}%`;
const mins = m => m < 0.5 ? "0" : `${Math.round(m)}`;
const col = p => p >= S.thr ? "#167a46" : p >= 0.5 ? "#c98f14" : "#c2412d";
let toastTimer;
function toast(msg, ms = 4200) { const t = $("toast"); t.textContent = msg; t.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), ms); }

/* ---------- 機率表 ---------- */
async function loadTables(ids) {
  await Promise.all(ids.filter(id => !S.tab.has(id)).map(async id => {
    try { const r = await fetch(`${DATA}st/${id}.bin`); S.tab.set(id, r.ok ? new Uint8Array(await r.arrayBuffer()) : null); }
    catch { S.tab.set(id, null); }
  }));
}
function pAt(id, ev, di, minute) {
  const a = S.tab.get(id); if (!a) return null;
  const x = (((minute % 1440) + 1440) % 1440) / 15, i = Math.floor(x) % 96, j = (i + 1) % 96, f = x - Math.floor(x);
  const base = (ev * 2 + di) * 96;                      // 15 分鐘一格，之間線性內插
  return (a[base + i] * (1 - f) + a[base + j] * f) / 255;
}
function pAfter(id, ev, di, nowMin, h, c) {
  const a = S.tab.get(id); if (!a) return null;
  const bin = Math.floor((((nowMin % 1440) + 1440) % 1440) / 30) % 48, hi = h / 5 - 1, ci = Math.min(Math.max(c, 0), 7);
  return a[384 + ((((ev * 2 + di) * 48 + bin) * 6 + hi) * 8 + ci)] / 255;
}

/* ---------- 即時車數 ---------- */
async function fetchLive(force, retry = 1) {
  if (!force && S.live && Date.now() - S.liveAt < LIVE_TTL) return S.live;
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 15000);   // 檔案約 1 MB，慢的網路要多等
  try {
    const r = await fetch(LIVE_URL, { signal: ctl.signal, cache: "no-store" });
    const rows = await r.json();
    const m = new Map(); let latest = "";
    for (const x of rows) {
      const on = String(x.act) === "1";
      m.set(String(x.sno), { rent: on ? +x.available_rent_bikes : 0, ret: on ? +x.available_return_bikes : 0, on });
      if ((x.srcUpdateTime || "") > latest) latest = x.srcUpdateTime || "";
    }
    S.live = m; S.liveAt = Date.now(); S.liveFail = false; S.liveStamp = latest.slice(11, 16);
  } catch {
    clearTimeout(timer);
    if (retry > 0) { await new Promise(r => setTimeout(r, 1500)); return fetchLive(true, retry - 1); }
    S.liveFail = true;
  } finally { clearTimeout(timer); }
  return S.live;
}

/* ---------- 規劃 ---------- */
function nearby(p) {
  return S.stations.map(s => ({ s, walk: hav(p.lat, p.lon, s.lat, s.lon) * DET }))
    .filter(x => x.walk <= S.walk).sort((a, b) => a.walk - b.walk).map(x => ({ ...x.s, walk_min: x.walk / WALK }));
}
function penalties(list) {
  if (list.length < 2) return list.map(() => NO_BACKUP);
  return list.map((a, i) => Math.min(...list.map((b, j) => i === j ? Infinity : hav(a.lat, a.lon, b.lat, b.lon) * DET / WALK)));
}
/* when = {live: bool, min: 出發分鐘, di: 0 平日／1 假日} */
function estimate(st, ev, ahead, when) {
  const h = ceil5(ahead);
  const lv = when.live && S.live && S.live.get(st.id);
  if (lv && h <= 30) {
    const c = ev === 0 ? lv.rent : lv.ret;
    if (!lv.on) return { p: 0, how: "off", h, c };
    const p = pAfter(st.id, ev, when.di, when.min, h, c);
    if (p != null) return { p, how: "after", h, c };
  }
  const p = pAt(st.id, ev, when.di, when.min + h);
  return { p: p == null ? 0.5 : p, how: p == null ? "none" : "at", h, c: lv ? (ev === 0 ? lv.rent : lv.ret) : null };
}
function plan(B, R, when) {
  const direct = hav(S.o.lat, S.o.lon, S.d.lat, S.d.lon) * DET / WALK;
  const rows = [{ walkOnly: true, time: direct, exp: direct, pb: 1, pr: 1, ok: true }];
  const pb = penalties(B), pr = penalties(R), eb = B.map(b => estimate(b, 0, b.walk_min, when));
  B.forEach((b, i) => R.forEach((r, j) => {
    if (r.id === b.id) return;
    const ride = hav(b.lat, b.lon, r.lat, r.lon) * DET / RIDE, er = estimate(r, 1, b.walk_min + ride, when);
    const time = b.walk_min + ride + r.walk_min;
    rows.push({ b, r, ride, time, eb: eb[i], er, pb: eb[i].p, pr: er.p,
      exp: time + (1 - eb[i].p) * pb[i] + (1 - er.p) * pr[j], ok: eb[i].p >= S.thr && er.p >= S.thr });
  }));
  rows.sort((x, y) => (y.ok - x.ok) || (x.exp - y.exp));
  return rows;
}
function when() {
  if (S.liveMode) { const n = taipeiNow(); return { live: !S.liveFail, min: n.min, di: daytypeOf(n.date) === "holiday" ? 1 : 0 }; }
  return { live: false, min: S.t, di: S.day === "holiday" ? 1 : 0 };
}

/* ---------- 地圖 ---------- */
const map = L.map("map", { zoomControl: false }).setView([25.04, 121.54], 14);
L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png",
  { attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> 貢獻者', maxZoom: 19, className: "base" }).addTo(map);
const layer = L.layerGroup().addTo(map);
function fit() {
  if (!S.o || !S.d) return;
  const wide = innerWidth >= 900, top = document.querySelector(".top").getBoundingClientRect().bottom;
  const sheet = $("sheet").getBoundingClientRect();
  map.fitBounds([[S.o.lat, S.o.lon], [S.d.lat, S.d.lon]], { maxZoom: 16,
    paddingTopLeft: [36, wide ? 36 : top + 28], paddingBottomRight: [wide ? innerWidth - sheet.left + 36 : 36, wide ? 36 : innerHeight - sheet.top + 28] });
}
function drawMap(B, R) {
  layer.clearLayers();
  if (!S.o || !S.d) return;
  const row = S.plans[S.sel];
  const w = when();
  B.forEach(b => L.circleMarker([b.lat, b.lon], { radius: 7, weight: 2, color: "#fff", fillOpacity: 1,
    fillColor: col(estimate(b, 0, b.walk_min, w).p) }).bindTooltip(b.name).addTo(layer));
  const refB = row && !row.walkOnly ? row.b : B[0];
  R.forEach(r => { let p = 0.5;
    if (refB) p = estimate(r, 1, refB.walk_min + hav(refB.lat, refB.lon, r.lat, r.lon) * DET / RIDE, w).p;
    L.circleMarker([r.lat, r.lon], { radius: 6, weight: 3, color: col(p), fillColor: "#fff", fillOpacity: 1 }).bindTooltip(r.name).addTo(layer); });
  if (row && !row.walkOnly) {
    const o = [S.o.lat, S.o.lon], b = [row.b.lat, row.b.lon], r = [row.r.lat, row.r.lon], d = [S.d.lat, S.d.lon];
    L.polyline([o, b], { color: "#16191c", weight: 3, dashArray: "2 7", lineCap: "round" }).addTo(layer);
    L.polyline([b, r], { color: "#167a46", weight: 5, opacity: .85 }).addTo(layer);
    L.polyline([r, d], { color: "#16191c", weight: 3, dashArray: "2 7", lineCap: "round" }).addTo(layer);
    const tag = (ll, t) => L.marker(ll, { interactive: false, icon: L.divIcon({ className: "lbl", html: t, iconSize: [0, 0], iconAnchor: [-10, 9] }) }).addTo(layer);
    tag(b, `借 ${pct(row.pb)}`); tag(r, `還 ${pct(row.pr)}`);
  } else if (row) {
    L.polyline([[S.o.lat, S.o.lon], [S.d.lat, S.d.lon]], { color: "#16191c", weight: 3, dashArray: "2 7", lineCap: "round" }).addTo(layer);
  }
  L.circleMarker([S.o.lat, S.o.lon], { radius: 9, color: "#16191c", fillColor: "#16191c", fillOpacity: 1 }).addTo(layer);
  L.circleMarker([S.d.lat, S.d.lon], { radius: 9, color: "#16191c", weight: 3, fillColor: "#fff", fillOpacity: 1 }).addTo(layer);
}
map.on("click", e => {
  const ll = e.latlng, near = S.stations.map(s => ({ s, m: hav(ll.lat, ll.lng, s.lat, s.lon) })).sort((a, b) => a.m - b.m)[0];
  const place = near && near.m < 60 ? { id: near.s.id, name: near.s.name, lat: near.s.lat, lon: near.s.lon }
    : { name: "地圖上的點", lat: ll.lat, lon: ll.lng };
  const div = document.createElement("div"); div.className = "pick";
  div.innerHTML = `<button data-w="o">從這裡出發</button><button data-w="d">到這裡</button>`;
  const pop = L.popup({ closeButton: false }).setLatLng(ll).setContent(div).openOn(map);
  div.onclick = ev => { const w = ev.target.dataset.w; if (!w) return; map.closePopup(pop); setPlace(w, place); };
});

/* ---------- 撥盤 ---------- */
const cv = $("cv"), rng = $("rng");
function drawDial() {
  const w = cv.clientWidth, h = 42, dpr = devicePixelRatio || 1;
  cv.width = w * dpr; cv.height = h * dpr; const g = cv.getContext("2d"); g.scale(dpr, dpr); g.clearRect(0, 0, w, h);
  if (!S.dial.length) return;
  const exps = S.dial.map(x => x.exp), lo = Math.min(...exps), hi = Math.max(lo + 6, ...exps);
  S.dial.forEach((x, k) => {
    const v = (x.exp - lo) / (hi - lo), bh = 8 + v * 28, bw = w / S.dial.length;
    g.fillStyle = x.ok ? (x.pb >= 0.9 ? "#167a46" : "#7fb394") : "#c2412d";
    g.fillRect(k * bw + 1, h - bh, Math.max(1, bw - 2), bh);
  });
}
function computeDial(B, R) {
  const di = (S.liveMode ? daytypeOf(taipeiNow().date) : S.day) === "holiday" ? 1 : 0;
  S.dial = [];
  for (let k = 0; k < 48; k++) { const best = plan(B, R, { live: false, min: k * 30, di })[0]; S.dial.push(best); }
  drawDial();
}

/* ---------- 文字 ---------- */
function basisLine(st, ev, e, w) {
  const dayZh = w.di ? "假日" : "平日", n = S.meta.days_by_type[w.di ? "holiday" : "weekday"];
  const what = ev === 0 ? "有車" : "有位", unit = ev === 0 ? "台車" : "個空位";
  if (e.how === "off") return `<p><b>${st.name}</b>：即時資料顯示暫停營運，視為 0%。</p>`;
  if (e.how === "after") return `<p><b>${st.name}</b>：現在有 ${e.c} ${unit}，你約 ${e.h} 分鐘後到。過去 ${n} 個${dayZh}、同一時段起始數量相近的情況下，${e.h} 分鐘後仍${what}的比例（小樣本會往全天平均收縮）是 <b>${pct(e.p)}</b>。</p>`;
  if (e.how === "none") return `<p><b>${st.name}</b>：這站沒有歷史資料，先以 50% 計。</p>`;
  return `<p><b>${st.name}</b>：你約 ${hhmm(w.min + e.h)} 到。過去 ${n} 個${dayZh}、這個時刻前後 30 分鐘的快照裡，${what}的比例（小樣本會往全天平均收縮）是 <b>${pct(e.p)}</b>。</p>`;
}
function renderText(B) {
  const row = S.plans[S.sel], w = when();
  if (!row) return;
  if (row.walkOnly) {
    $("rec").innerHTML = `直接走過去，大約 <em>${mins(row.time)} 分鐘</em>。`;
    $("facts").innerHTML = B.length ? "沒有任何借還組合比走路快、又達到把握門檻。" : `起點 ${S.walk} 公尺內沒有站；可以在「條件」放寬步行距離。`;
    $("basis").hidden = true;
  } else {
    const lead = row.b.walk_min < 0.5 ? `就在這裡的 <em>${row.b.name}</em> 借車` : `走 ${mins(row.b.walk_min)} 分鐘到 <em>${row.b.name}</em> 借車`;
    $("rec").innerHTML = `${lead}，騎到 <em>${row.r.name}</em> 還。`;
    const near = B[0]; let cmp = "";
    if (near && near.id !== row.b.id) { const pn = estimate(near, 0, near.walk_min, w).p;
      if (pn < row.pb - 0.05) cmp = ` 最近的${near.name}${near.walk_min < 0.5 ? "" : `（${mins(near.walk_min)} 分鐘）`}這時只有 <span class="bad">${pct(pn)}</span>。`; }
    $("facts").innerHTML = `走到時有車 <b>${pct(row.pb)}</b>・騎到時有位 <b>${pct(row.pr)}</b>・約 <b>${mins(row.exp)} 分鐘</b>（走 ${mins(row.b.walk_min)}・騎 ${mins(row.ride)}・走 ${mins(row.r.walk_min)}）。${row.ok ? "" : " <span class=\"bad\">未達你設的把握門檻。</span>"}${cmp}`;
    $("basis").hidden = false;
    $("basis-body").innerHTML = basisLine(row.b, 0, row.eb, w) + basisLine(row.r, 1, row.er, w) +
      `<p>撲空時改走到最近的另一站，多花的時間乘上撲空機率，加進期望時間。</p>`;
  }
  const list = S.plans.slice(0, 6);
  const walkRow = S.plans.find(x => x.walkOnly);
  if (!list.includes(walkRow)) list.push(walkRow);
  $("alts").innerHTML = list.map(x => { const i = S.plans.indexOf(x);
    const title = x.walkOnly ? "全程步行" : `${x.b.name} → ${x.r.name}`;
    const sub = x.walkOnly ? "不用借車，不會撲空" : `走 ${mins(x.b.walk_min)} 分・有車 ${pct(x.pb)}・有位 ${pct(x.pr)}${x.ok ? "" : "・未達門檻"}`;
    return `<button type="button" class="alt ${x.ok ? "" : "no"} ${i === S.sel ? "sel" : ""}" data-i="${i}"><div>${i + 1}. ${title}</div><b>${mins(x.exp)} 分</b><span>${sub}</span></button>`; }).join("");
  $("alts").querySelectorAll(".alt").forEach(el => el.onclick = () => { S.sel = +el.dataset.i; refresh(false); });
}
function renderClock() {
  if (S.liveMode) {
    const n = taipeiNow();
    $("clk").textContent = hhmm(n.min);
    $("mode").innerHTML = S.liveFail ? "現在出發・抓不到即時車數，改用歷史資料" : `現在出發・<b>即時車數</b>${S.liveStamp ? `（${S.liveStamp} 更新）` : ""}`;
    rng.value = Math.round(n.min / 15) * 15 % 1440;
  } else {
    $("clk").textContent = hhmm(S.t);
    $("mode").textContent = `選時間出發・${S.day === "holiday" ? "假日" : "平日"}・歷史資料`;
  }
  $("btn-now").hidden = S.liveMode;
  const dayNow = S.liveMode ? daytypeOf(taipeiNow().date) : S.day;
  document.querySelectorAll(".days button").forEach(b => b.classList.toggle("on", b.dataset.day === dayNow));
}

/* ---------- 主流程 ---------- */
let cache = { B: [], R: [] };
async function refresh(full = true) {
  renderClock();
  if (!S.o || !S.d) {
    $("rec").textContent = "輸入起點和終點，或點地圖選一個點。";
    $("facts").textContent = ""; $("alts").innerHTML = ""; $("basis").hidden = true; layer.clearLayers(); return;
  }
  if (full) {
    const B = nearby(S.o), R = nearby(S.d);
    await loadTables([...new Set([...B, ...R].map(s => s.id))]);
    if (S.liveMode) { await fetchLive(); if (S.liveFail) toast("抓不到即時車數，這次先用歷史資料估計。"); }
    cache = { B, R };
    S.plans = plan(B, R, when()); S.sel = 0;
    computeDial(B, R);
  } else if (S.sel >= S.plans.length) S.sel = 0;
  renderClock(); renderText(cache.B); drawMap(cache.B, cache.R); writeURL();
}

/* ---------- 輸入 ---------- */
function setPlace(which, place) {
  S[which] = place;
  $(which === "o" ? "in-o" : "in-d").value = place.name;
  fit(); refresh();
}
function writeURL() {
  const enc = p => p ? (p.id || `${p.lat.toFixed(5)},${p.lon.toFixed(5)}`) : "";
  const q = new URLSearchParams();
  if (S.o) q.set("o", enc(S.o)); if (S.d) q.set("d", enc(S.d));
  if (!S.liveMode) { q.set("t", hhmm(S.t)); q.set("day", S.day); }
  if (S.walk !== 400) q.set("walk", S.walk); if (S.thr !== 0.8) q.set("thr", S.thr);
  history.replaceState(null, "", `${location.pathname}?${q}`);
}
function parsePlace(v) {
  if (!v) return null;
  if (S.byId.has(v)) { const s = S.byId.get(v); return { id: s.id, name: s.name, lat: s.lat, lon: s.lon }; }
  const m = v.match(/^(-?\d+\.\d+),(-?\d+\.\d+)$/); return m ? { name: "地圖上的點", lat: +m[1], lon: +m[2] } : null;
}
let active = null;
function suggest(input, which) {
  const q = input.value.trim().replace(/臺/g, "台"), ul = $("sug");
  if (!q) { ul.hidden = true; return; }
  const hits = S.stations.filter(s => s.key.includes(q) || s.district.includes(q)).slice(0, 8);
  ul.innerHTML = hits.length ? hits.map((s, i) => `<li role="option" data-id="${s.id}" aria-selected="${i === 0}">${s.name}<small>${s.district}</small></li>`).join("")
    : `<li aria-disabled="true">找不到「${input.value}」，試試捷運站名或路名</li>`;
  ul.hidden = false; active = which;
}
function pickSug(li) {
  if (!li || !li.dataset.id) return;
  const s = S.byId.get(li.dataset.id); $("sug").hidden = true;
  setPlace(active, { id: s.id, name: s.name, lat: s.lat, lon: s.lon });
  document.activeElement.blur();
}
["o", "d"].forEach(w => {
  const input = $(w === "o" ? "in-o" : "in-d");
  input.addEventListener("input", () => suggest(input, w));
  input.addEventListener("focus", () => { input.select(); if (input.value) suggest(input, w); });
  input.addEventListener("keydown", e => {
    const items = [...$("sug").querySelectorAll("li[data-id]")]; if (!items.length) return;
    let i = items.findIndex(x => x.getAttribute("aria-selected") === "true");
    if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); items[i]?.setAttribute("aria-selected", "false");
      i = (i + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length; items[i].setAttribute("aria-selected", "true"); }
    else if (e.key === "Enter") { e.preventDefault(); pickSug(items[Math.max(0, i)]); }
    else if (e.key === "Escape") $("sug").hidden = true;
  });
});
$("sug").addEventListener("mousedown", e => { e.preventDefault(); pickSug(e.target.closest("li")); });
document.addEventListener("click", e => { if (!e.target.closest(".od")) $("sug").hidden = true; });
$("btn-loc").onclick = () => {
  if (!navigator.geolocation) return toast("這個瀏覽器不支援定位。");
  toast("定位中…", 8000);
  navigator.geolocation.getCurrentPosition(p => { $("toast").hidden = true; setPlace("o", { name: "我的位置", lat: p.coords.latitude, lon: p.coords.longitude }); },
    () => toast("無法取得位置，請改輸入站名。"), { enableHighAccuracy: true, timeout: 10000 });
};
$("btn-swap").onclick = () => { [S.o, S.d] = [S.d, S.o]; $("in-o").value = S.o ? S.o.name : ""; $("in-d").value = S.d ? S.d.name : ""; refresh(); };
rng.addEventListener("input", () => {
  S.liveMode = false; S.t = +rng.value;
  S.plans = plan(cache.B, cache.R, when()); S.sel = 0; refresh(false);
});
rng.addEventListener("change", () => computeDial(cache.B, cache.R));
$("btn-now").onclick = () => { S.liveMode = true; refresh(); };
document.querySelectorAll(".days button").forEach(b => b.onclick = () => {
  if (S.liveMode) { S.liveMode = false; S.t = taipeiNow().min - taipeiNow().min % 15; }
  S.day = b.dataset.day; refresh();
});
document.querySelectorAll(".segs").forEach(g => g.onclick = e => {
  const b = e.target.closest("button"); if (!b) return;
  g.querySelectorAll("button").forEach(x => x.classList.toggle("on", x === b));
  if (g.dataset.k === "walk") { S.walk = +b.dataset.v; $("c-walk").textContent = `${S.walk} 公尺`; }
  else { S.thr = +b.dataset.v; $("c-thr").textContent = pct(S.thr); }
  refresh();
});
$("grab").onclick = () => $("sheet").classList.toggle("min");
$("btn-about").onclick = () => $("about").showModal();
addEventListener("resize", drawDial);
setInterval(() => { if (S.liveMode && document.visibilityState === "visible" && S.o && S.d) refresh(); }, LIVE_TTL);

/* ---------- 啟動 ---------- */
(async function init() {
  try {
    const [meta, stations] = await Promise.all([fetch(DATA + "meta.json").then(r => r.json()), fetch(DATA + "stations.json").then(r => r.json())]);
    S.meta = meta;
    S.stations = stations.map(s => ({ ...s, key: (s.name + s.district).replace(/臺/g, "台") }));
    S.stations.forEach(s => S.byId.set(s.id, s));
    $("about-meta").textContent = `歷史資料 ${meta.period[0].slice(0, 10)} 至 ${meta.period[1].slice(0, 10)}（平日 ${meta.days_by_type.weekday} 天、假日 ${meta.days_by_type.holiday} 天），${meta.stations.toLocaleString()} 站，${meta.clean_rows.toLocaleString()} 筆快照；參數 ±${meta.params.window_min} 分鐘、m = ${meta.params.prior_strength}、τ = ${meta.params.similarity_scale}。`;
    const q = new URLSearchParams(location.search);
    const byName = n => S.stations.find(s => s.name === n);
    S.o = parsePlace(q.get("o")) || (q.has("o") ? null : (s => s && { id: s.id, name: s.name, lat: s.lat, lon: s.lon })(byName("臺大電機二館東南側")));
    S.d = parsePlace(q.get("d")) || (q.has("d") ? null : (s => s && { id: s.id, name: s.name, lat: s.lat, lon: s.lon })(byName("大安高工")));
    if (q.get("t")) { const [h, m] = q.get("t").split(":").map(Number); S.liveMode = false; S.t = (h * 60 + (m || 0)) % 1440; S.day = q.get("day") === "holiday" ? "holiday" : "weekday"; }
    if (q.get("walk")) S.walk = +q.get("walk") || 400;
    if (q.get("thr")) S.thr = +q.get("thr") || 0.8;
    document.querySelectorAll('.segs[data-k="walk"] button').forEach(b => b.classList.toggle("on", +b.dataset.v === S.walk));
    document.querySelectorAll('.segs[data-k="thr"] button').forEach(b => b.classList.toggle("on", +b.dataset.v === S.thr));
    $("c-walk").textContent = `${S.walk} 公尺`; $("c-thr").textContent = pct(S.thr);
    $("in-o").value = S.o ? S.o.name : ""; $("in-d").value = S.d ? S.d.name : "";
    if (!q.has("o")) toast("先放一個例子：從臺大電機二館到大安高工。改起點終點試試看。", 6000);
    fit(); await refresh(); fit();
  } catch (e) {
    console.error(e);
    $("rec").textContent = "資料載入失敗，請重新整理。";
  }
})();
