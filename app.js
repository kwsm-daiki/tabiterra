// Tabiterra（行った都道府県を塗る地図）
// 計画: Projects/travel-map/tabiterra-plan.md。計算は logic.js。
"use strict";
(function () {
  const L = window.TabiLogic;
  const VERSION = "1";
  const isDev = location.hostname === "localhost" || location.hostname === "127.0.0.1";
  const API = isDev ? location.origin + "/api" : "https://api.github.com";
  const K_DATA = "tabiterra:data", K_SET = "tabiterra:settings", K_UI = "tabiterra:ui";
  const TAP_MOVE = 10;          // これ以上指が動いたら押したとみなさない（px）
  const SMALL = 36;             // 画面の上でこれより小さい県は、近くを押すと候補を出す（px）
  const MAX_ZOOM = 14;

  const $ = (id) => document.getElementById(id);
  const SVGNS = "http://www.w3.org/2000/svg";

  // ---------- 小道具（文字は textContent でだけ入れる） ----------
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function svgEl(tag, attrs) {
    const e = document.createElementNS(SVGNS, tag);
    for (const k in attrs || {}) e.setAttribute(k, attrs[k]);
    return e;
  }
  function icon(id, cls) {
    const s = svgEl("svg", cls ? { class: cls } : {});
    s.appendChild(svgEl("use", { href: "#" + id }));
    return s;
  }
  function sw(level) { return el("span", "sw lv-" + level); }
  const nameOf = (code) => L.PREFS[Number(code) - 1];

  // ---------- 保存（localStorage が使えなければメモリ） ----------
  const mem = {};
  function sget(k) { try { return localStorage.getItem(k); } catch (e) { return mem[k] ?? null; } }
  function sset(k, v) { try { localStorage.setItem(k, v); } catch (e) { mem[k] = v; } }
  function readJSON(k) { try { return JSON.parse(sget(k) || "null"); } catch (e) { return null; } }

  function emptyData() {
    return { trips: null, home: "14", generatedAt: null, manual: { version: L.DATA_VERSION, prefs: {} },
      dirty: false, lastSync: null, tripsError: null, tooNew: false };
  }
  let lastRaw = null;
  function loadData() {
    lastRaw = sget(K_DATA);
    let d = null;
    try { d = JSON.parse(lastRaw || "null"); } catch (e) { d = null; }
    const out = Object.assign(emptyData(), d && typeof d === "object" ? d : {});
    if (!out.manual || typeof out.manual !== "object") out.manual = emptyData().manual;
    if (!out.manual.prefs) out.manual.prefs = {};
    return out;
  }
  // 保存の前に、ほかのタブ（ホーム画面のアプリとブラウザーの両方で開いたとき）が書いていないかを確かめる
  function saveData() {
    const cur = sget(K_DATA);
    if (cur !== lastRaw && cur) {
      try {
        const other = JSON.parse(cur);
        data.manual = L.mergeManual(data.manual, other.manual);
        data.dirty = data.dirty || !!other.dirty;
        if (other.lastSync && (!data.lastSync || other.lastSync > data.lastSync)) {
          data.trips = other.trips; data.home = other.home; data.generatedAt = other.generatedAt; data.lastSync = other.lastSync;
        }
      } catch (e) { /* 壊れていたら上書き */ }
    }
    lastRaw = JSON.stringify(data);
    sset(K_DATA, lastRaw);
  }

  let data = loadData();
  let set = Object.assign({ owner: "kwsm-daiki", repo: "tabiterra-data", token: "" }, readJSON(K_SET) || {});
  let ui = Object.assign({ opens: 0, bannerClosed: false }, readJSON(K_UI) || {});
  ui.opens++;
  sset(K_UI, JSON.stringify(ui));
  let editSeq = 0;

  window.addEventListener("storage", (e) => {
    if (e.key === K_DATA) { data = loadData(); renderAll(); if (syncing) syncAgain = true; }
    if (e.key === K_SET) { set = Object.assign(set, readJSON(K_SET) || {}); renderAll(); }
  });

  // ---------- 地図 ----------
  const mapEl = $("map");
  let svg = null, MAPW = 1000, MAPH = 1096;
  const paths = {};       // code -> path
  const focusBox = {};    // code -> 拡大するときの範囲（遠くの島を除く）
  let view = { x: 0, y: 0, w: 1000, h: 1096 };
  let hatchPattern = null, selHalo = null, selLine = null;

  async function loadMap() {
    const res = await fetch("./map.svg?v=" + VERSION);
    if (!res.ok) throw new Error("map.svg " + res.status);
    const doc = new DOMParser().parseFromString(await res.text(), "image/svg+xml");
    svg = document.importNode(doc.documentElement, true);
    const vb = (svg.getAttribute("viewBox") || "0 0 1000 1096").split(/\s+/).map(Number);
    MAPW = vb[2]; MAPH = vb[3];
    svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
    svg.setAttribute("role", "img");

    // 住んでいる県の斜線
    const defs = svgEl("defs");
    hatchPattern = svgEl("pattern", { id: "hatch", patternUnits: "userSpaceOnUse", width: 8, height: 8 });
    hatchPattern.appendChild(svgEl("rect", { class: "hatch-b", width: 8, height: 8 }));
    hatchPattern.appendChild(svgEl("rect", { class: "hatch-a", width: 4, height: 8 }));
    defs.appendChild(hatchPattern);
    svg.insertBefore(defs, svg.firstChild);

    // 選んだ県の縁取り（上に重ねる別の path）
    selHalo = svgEl("path", { class: "sel-halo" });
    selLine = svgEl("path", { class: "sel-line" });
    svg.appendChild(selHalo);
    svg.appendChild(selLine);

    for (const p of svg.querySelectorAll("#prefs path")) {
      const code = p.id.slice(1);
      paths[code] = p;
      p.setAttribute("aria-label", nameOf(code));
      focusBox[code] = mainBox(p.getAttribute("d"));
    }
    mapEl.appendChild(svg);
    setView(wholeView());
  }

  // いちばん大きい島と、その近くの島だけの範囲（東京の伊豆諸島・鹿児島の奄美などを除く）
  function mainBox(d) {
    const rings = d.split("M").filter(Boolean).map((s) => {
      const nums = s.replace(/[LZ]/g, " ").trim().split(/\s+/).map(Number);
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let i = 0; i < nums.length; i += 2) {
        x0 = Math.min(x0, nums[i]); x1 = Math.max(x1, nums[i]);
        y0 = Math.min(y0, nums[i + 1]); y1 = Math.max(y1, nums[i + 1]);
      }
      return { x0, y0, x1, y1, a: (x1 - x0) * (y1 - y0) };
    });
    rings.sort((a, b) => b.a - a.a);
    const m = Object.assign({}, rings[0]);
    const near = 70;
    for (const r of rings.slice(1)) {
      if (r.x0 < m.x1 + near && r.x1 > m.x0 - near && r.y0 < m.y1 + near && r.y1 > m.y0 - near) {
        m.x0 = Math.min(m.x0, r.x0); m.y0 = Math.min(m.y0, r.y0);
        m.x1 = Math.max(m.x1, r.x1); m.y1 = Math.max(m.y1, r.y1);
      }
    }
    return { x: m.x0, y: m.y0, w: m.x1 - m.x0, h: m.y1 - m.y0 };
  }

  function box() { const r = mapEl.getBoundingClientRect(); return { W: Math.max(1, r.width), H: Math.max(1, r.height), r }; }
  function wholeView() {
    const { W, H } = box();
    const s = Math.min(W / MAPW, H / MAPH);
    const w = W / s, h = H / s;
    return { x: (MAPW - w) / 2, y: (MAPH - h) / 2, w, h };
  }
  function clampView(v) {
    const whole = wholeView();
    const { W, H } = box();
    let w = Math.min(whole.w, Math.max(whole.w / MAX_ZOOM, v.w));
    const h = w * H / W;
    const cx = Math.min(MAPW, Math.max(0, v.x + v.w / 2));
    const cy = Math.min(MAPH, Math.max(0, v.y + v.h / 2));
    let x = cx - w / 2, y = cy - h / 2;
    if (w >= whole.w - 0.01) { x = whole.x; y = whole.y; }
    return { x, y, w, h };
  }
  function isWhole() { return view.w >= wholeView().w - 0.5; }
  function setView(v) {
    view = clampView(v);
    if (!svg) return;
    svg.setAttribute("viewBox", `${view.x.toFixed(2)} ${view.y.toFixed(2)} ${view.w.toFixed(2)} ${view.h.toFixed(2)}`);
    // 斜線の幅を画面の上でいつも同じくらいにする（拡大しても潰れない・太らない）
    const pxPerUnit = box().W / view.w;
    const period = 7 / pxPerUnit;
    hatchPattern.setAttribute("patternTransform", `rotate(45) scale(${(period / 8).toFixed(4)})`);
    $("whole").hidden = isWhole();
  }
  let anim = 0;
  function animateTo(target) {
    const from = Object.assign({}, view), to = clampView(target), t0 = performance.now(), my = ++anim;
    const step = (now) => {
      if (my !== anim) return;
      const k = Math.min(1, (now - t0) / 260), e = 1 - Math.pow(1 - k, 3);
      setView({ x: from.x + (to.x - from.x) * e, y: from.y + (to.y - from.y) * e,
        w: from.w + (to.w - from.w) * e, h: from.h + (to.h - from.h) * e });
      if (k < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  // 画面で見えている地図の部分（板に隠れていない所）
  function visibleRect() {
    const { r } = box();
    let left = r.left, right = r.right, top = r.top, bottom = r.bottom;
    if (layers.length) {
      if (window.matchMedia("(min-width: 900px)").matches) right = Math.min(right, innerWidth - 432);
      else if (sheet.dataset.state === "half") bottom = Math.min(bottom, innerHeight - innerHeight * 0.92 * 0.54);
    }
    return { left, right, top, bottom, r };
  }
  function zoomTo(code) {
    const b = focusBox[code];
    if (!b) return;
    const vr = visibleRect();
    const vw = Math.max(80, vr.right - vr.left), vh = Math.max(80, vr.bottom - vr.top);
    const pad = 2.4;
    const whole = wholeView();
    let s = Math.min(vw / (b.w * pad), vh / (b.h * pad));        // px / 単位
    s = Math.min(s, (box().W / whole.w) * MAX_ZOOM);
    s = Math.max(s, box().W / whole.w);
    const w = box().W / s, h = box().H / s;
    const cx = b.x + b.w / 2, cy = b.y + b.h / 2;
    const offX = (vr.left - vr.r.left + vw / 2) / s, offY = (vr.top - vr.r.top + vh / 2) / s;
    animateTo({ x: cx - offX, y: cy - offY, w, h });
  }

  function toSvg(cx, cy) {
    const m = svg.getScreenCTM();
    if (!m) return { x: 0, y: 0 };
    const p = new DOMPoint(cx, cy).matrixTransform(m.inverse());
    return { x: p.x, y: p.y };
  }

  // ---------- 地図の操作 ----------
  const pts = new Map();
  let gesture = null;
  function startGesture() {
    const list = [...pts.values()];
    if (list.length === 1) {
      gesture = { type: "one", sx: list[0].x, sy: list[0].y, view0: Object.assign({}, view), moved: false };
    } else if (list.length >= 2) {
      const [a, b] = list;
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      gesture = { type: "pinch", d0: Math.hypot(a.x - b.x, a.y - b.y) || 1, anchor: toSvg(mid.x, mid.y), view0: Object.assign({}, view), moved: true };
    }
  }
  mapEl.addEventListener("pointerdown", (e) => {
    if (!svg) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    mapEl.setPointerCapture(e.pointerId);
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY, target: e.target });
    anim++;
    hidePick();
    startGesture();
  });
  mapEl.addEventListener("pointermove", (e) => {
    if (!svg) return;
    if (!pts.has(e.pointerId)) {
      if (e.pointerType === "mouse") hover(e);
      return;
    }
    pts.get(e.pointerId).x = e.clientX;
    pts.get(e.pointerId).y = e.clientY;
    if (!gesture) return;
    const { W } = box();
    if (gesture.type === "one") {
      const dx = e.clientX - gesture.sx, dy = e.clientY - gesture.sy;
      if (!gesture.moved && Math.hypot(dx, dy) >= TAP_MOVE) gesture.moved = true;
      if (gesture.moved) {
        const u = gesture.view0.w / W;
        setView({ x: gesture.view0.x - dx * u, y: gesture.view0.y - dy * u, w: gesture.view0.w, h: gesture.view0.h });
      }
    } else if (gesture.type === "pinch") {
      const [a, b] = [...pts.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      const w = gesture.view0.w * gesture.d0 / d;
      const h = w * gesture.view0.h / gesture.view0.w;
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const { r } = box();
      const fx = (mid.x - r.left) / r.width, fy = (mid.y - r.top) / r.height;
      setView({ x: gesture.anchor.x - fx * w, y: gesture.anchor.y - fy * h, w, h });
    }
  });
  function endPointer(e) {
    if (!pts.has(e.pointerId)) return;
    const p = pts.get(e.pointerId);
    pts.delete(e.pointerId);
    if (e.type === "pointerup" && gesture && gesture.type === "one" && !gesture.moved && pts.size === 0) {
      handleTap(e.clientX, e.clientY, p.target);
    }
    if (pts.size === 0) gesture = null;
    else { startGesture(); if (gesture) gesture.moved = true; }
  }
  mapEl.addEventListener("pointerup", endPointer);
  mapEl.addEventListener("pointercancel", endPointer);
  mapEl.addEventListener("pointerleave", () => { $("tip").hidden = true; clearHover(); });
  mapEl.addEventListener("wheel", (e) => {
    if (!svg) return;
    e.preventDefault();
    anim++;
    const f = Math.exp(Math.max(-1, Math.min(1, e.deltaY * (e.deltaMode ? 0.05 : 0.0015))));
    const a = toSvg(e.clientX, e.clientY);
    const w = view.w * f, h = view.h * f;
    setView({ x: a.x - (a.x - view.x) * f, y: a.y - (a.y - view.y) * f, w, h });
  }, { passive: false });

  let hovered = null;
  function clearHover() { if (hovered) hovered.classList.remove("hover"); hovered = null; }
  function hover(e) {
    const t = e.target;
    const tip = $("tip");
    if (t && t.tagName === "path" && /^p\d\d$/.test(t.id)) {
      if (hovered !== t) { clearHover(); hovered = t; t.classList.add("hover"); }
      const { r } = box();
      tip.textContent = nameOf(t.id.slice(1));
      tip.style.left = (e.clientX - r.left) + "px";
      tip.style.top = (e.clientY - r.top) + "px";
      tip.hidden = false;
    } else { clearHover(); tip.hidden = true; }
  }

  // 押した所の周りにある県（多く当たった順）
  function nearby(cx, cy) {
    const hits = new Map();
    const R = 16;
    const probes = [[0, 0, 3]];
    for (let i = 0; i < 8; i++) probes.push([Math.cos(i * Math.PI / 4) * R, Math.sin(i * Math.PI / 4) * R, 1]);
    for (const [dx, dy, wgt] of probes) {
      for (const e of document.elementsFromPoint(cx + dx, cy + dy)) {
        if (e.tagName === "path" && /^p\d\d$/.test(e.id)) {
          const c = e.id.slice(1);
          hits.set(c, (hits.get(c) || 0) + wgt);
          break;
        }
      }
    }
    return [...hits.entries()].sort((a, b) => b[1] - a[1]).map(([code]) => {
      const r = paths[code].getBoundingClientRect();
      const fb = focusBox[code], s = box().W / view.w;
      return { code, size: Math.min(Math.max(r.width, r.height), Math.max(fb.w, fb.h) * s) };
    });
  }
  function handleTap(cx, cy, target) {
    const open = layers[layers.length - 1];
    if (open && open.type !== "pref") return;   // ③・一覧・設定などが開いているときは何もしない
    const direct = target && target.tagName === "path" && /^p\d\d$/.test(target.id) ? target.id.slice(1) : null;
    const cands = nearby(cx, cy);
    if (cands.length > 1 && cands.some((c) => c.size < SMALL)) { showPick(cx, cy, cands.slice(0, 4)); return; }
    const code = direct || (cands[0] && cands[0].code);
    if (code) openPref(code);
  }
  function showPick(cx, cy, cands) {
    const pick = $("pick");
    pick.replaceChildren(el("p", null, "どの県ですか？"));
    for (const c of cands) {
      const b = el("button");
      b.type = "button";
      b.append(sw(info(c.code).level), document.createTextNode(nameOf(c.code)));
      b.addEventListener("click", () => { hidePick(); openPref(c.code); });
      pick.appendChild(b);
    }
    const { r } = box();
    const x = Math.min(r.width - 90, Math.max(90, cx - r.left));
    const y = Math.min(r.height - 60 - cands.length * 48, cy - r.top);
    pick.style.left = x + "px";
    pick.style.top = y + "px";
    pick.hidden = false;
  }
  function hidePick() { $("pick").hidden = true; }

  // ---------- 段階 ----------
  function info(code) { return L.levelOf(code, data.trips || [], data.manual, data.home || "14"); }

  // ---------- 板（下から出る。「戻る」で閉じる） ----------
  const sheet = $("sheet"), body = $("sheetBody");
  let layers = [];         // [{type, code}]
  let viewBeforeSelect = null;

  function openLayer(layer, replace) {
    if (!layers.length) viewBeforeSelect = Object.assign({}, view);
    if (replace && layers.length) {
      layers[layers.length - 1] = layer;
      history.replaceState({ tabi: layers.length }, "");
    } else {
      layers.push(layer);
      history.pushState({ tabi: layers.length }, "");
    }
    showTop();
  }
  let backing = false;   // 「戻る」を押してから popstate が届くまで（2回目で履歴を戻りすぎないように）
  function back() { if (layers.length && !backing) { backing = true; history.back(); } }
  window.addEventListener("popstate", () => {
    backing = false;
    const depth = (history.state && history.state.tabi) || 0;
    if (layers.length > depth) { layers = layers.slice(0, depth); showTop(); }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { if (!$("pick").hidden) hidePick(); else back(); }
  });

  function openPref(code) {
    const top = layers[layers.length - 1];
    openLayer({ type: "pref", code }, top && top.type === "pref");
  }

  function showTop() {
    const top = layers[layers.length - 1];
    if (!top) {
      sheet.dataset.state = "closed";
      sheet.setAttribute("aria-hidden", "true");
      highlight(null);
      if (viewBeforeSelect) { animateTo(viewBeforeSelect); viewBeforeSelect = null; }
      return;
    }
    sheet.setAttribute("aria-hidden", "false");
    sheet.dataset.state = top.type === "pref" ? "half" : "full";
    body.scrollTop = 0;
    renderSheet();
    if (top.code) { highlight(top.code); zoomTo(top.code); } else highlight(null);
  }
  function renderSheet() {
    const top = layers[layers.length - 1];
    if (!top) return;
    const builders = { pref: prefSheet, edit: editSheet, list: listSheet, settings: settingsSheet, export: exportSheet };
    body.replaceChildren(...builders[top.type](top.code));
  }

  // 板の取っ手: 押すと半分⇔全部、引っぱると半分・全部・閉じる
  (function () {
    const handle = $("handle");
    let y0 = null, h = 0, start = 0, moved = false;
    handle.addEventListener("pointerdown", (e) => {
      handle.setPointerCapture(e.pointerId);
      y0 = e.clientY; h = sheet.getBoundingClientRect().height; moved = false;
      start = sheet.dataset.state === "full" ? 0 : h * 0.46;
      sheet.classList.add("dragging");
    });
    handle.addEventListener("pointermove", (e) => {
      if (y0 == null) return;
      const dy = e.clientY - y0;
      if (Math.abs(dy) > 6) moved = true;
      sheet.style.transform = `translateY(${Math.max(0, start + dy)}px)`;
    });
    const end = (e) => {
      if (y0 == null) return;
      const pos = Math.max(0, start + (e.clientY - y0));
      y0 = null;
      sheet.classList.remove("dragging");
      sheet.style.transform = "";
      if (!moved) { sheet.dataset.state = sheet.dataset.state === "full" ? "half" : "full"; return; }
      if (pos > h * 0.75) back();
      else sheet.dataset.state = pos > h * 0.23 ? "half" : "full";
    };
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
  })();

  function highlight(code) {
    if (code && !paths[code]) code = null;
    for (const c in paths) paths[c].classList.toggle("on", c === code);
    mapEl.classList.toggle("selecting", !!code);
    const d = code ? paths[code].getAttribute("d") : "";
    if (selHalo) { selHalo.setAttribute("d", d); selLine.setAttribute("d", d); }
  }

  // ---------- ② 県の板 ----------
  function levelLine(code) {
    const i = info(code);
    const wrap = el("div");
    const line = el("p", "lv-line");
    line.appendChild(sw(i.level));
    if (i.source === "home") line.append("住んでいる");
    else if (i.source === "manual") {
      line.append("自分で塗った：" + L.NAME[i.level]);
      if (i.auto && i.auto !== i.level) line.appendChild(el("span", "muted", "（旅行ノートでは " + L.NAME[i.auto] + "）"));
    } else if (i.source === "auto") {
      line.append(L.NAME[i.level]);
      line.appendChild(el("span", "muted", "旅行ノートから"));
    } else line.append("まだ");
    wrap.appendChild(line);
    const memoText = memoOf(code);
    if (memoText) wrap.appendChild(el("p", "memo", memoText));
    return wrap;
  }

  function tripCard(t) {
    const card = el("div", "trip");
    card.appendChild(el("p", "trip-title", t.title || t.id));
    const [y, m] = String(t.start || "").split("-");
    const days = Math.round((Date.parse(t.end) - Date.parse(t.start)) / 86400000);
    const meta = [y && m ? `${y}年${Number(m)}月` : "", days > 0 ? `${days}泊` : (days === 0 ? "日帰り" : ""), t.who || ""].filter(Boolean);
    card.appendChild(el("p", "trip-meta", meta.join("・")));
    const places = Array.isArray(t.places) ? t.places : [];
    if (places.length) {
      const more = places.length > 4 ? `　ほか ${places.length - 4} か所` : "";
      card.appendChild(el("p", "trip-places", places.slice(0, 4).join("、") + more));
    }
    if (t.good) card.appendChild(el("p", "trip-good", t.good));
    return card;
  }

  function prefSheet(code) {
    const out = [el("h2", null, nameOf(code)), levelLine(code)];
    if (code !== (data.home || "14")) {
      const b = el("button", "btn wide", "手で塗り直す");
      b.type = "button";
      b.addEventListener("click", () => openLayer({ type: "edit", code }));
      out.push(b);
    }
    if (data.trips == null) {
      out.push(el("h3", null, "旅行の記録"));
      out.push(el("p", "muted", set.token ? "旅行の記録を読み込み中です" : "設定でトークンを入れると、旅行の記録が出ます"));
      return out;
    }
    const list = L.tripsOf(code, data.trips);
    out.push(el("h3", null, `旅行の記録（${list.length}件）`));
    if (!list.length) { out.push(el("p", "muted", "この県の旅行の記録は、まだありません")); return out; }
    const box = el("div");
    list.slice(0, 3).forEach((t) => box.appendChild(tripCard(t)));
    out.push(box);
    if (list.length > 3) {
      const b = el("button", "btn wide", `ほか ${list.length - 3} 件`);
      b.type = "button";
      b.addEventListener("click", () => { list.slice(3).forEach((t) => box.appendChild(tripCard(t))); b.remove(); });
      out.push(b);
    }
    return out;
  }

  // ---------- ③ 手で塗り直す ----------
  function editSheet(code) {
    const i = info(code);
    let chosen = i.source === "manual" ? i.level : (i.auto || "none");
    const out = [el("h2", null, nameOf(code) + "を塗り直す")];
    out.push(el("p", "muted", i.auto ? "旅行ノートから：" + L.NAME[i.auto] : "旅行ノートには、まだありません"));
    const grid = el("div", "levels");
    const btns = {};
    const labels = { stay: "泊まった", play: "遊んだ", pass: "通っただけ", none: "まだ（行っていない）" };
    for (const lv of L.LEVELS) {
      const b = el("button", "lv-btn");
      b.type = "button";
      b.append(sw(lv), document.createTextNode(labels[lv]), icon("i-check", "ck"));
      b.addEventListener("click", () => { chosen = lv; for (const k in btns) btns[k].setAttribute("aria-pressed", String(k === lv)); });
      b.setAttribute("aria-pressed", String(lv === chosen));
      btns[lv] = b;
      grid.appendChild(b);
    }
    out.push(grid);
    const field = el("label", "field", "メモ（40字まで）");
    const memo = el("input");
    memo.type = "text"; memo.maxLength = 40; memo.placeholder = "例：新幹線で通った";
    memo.value = memoOf(code);
    field.appendChild(memo);
    out.push(field);
    const row = el("div", "row");
    const cancel = el("button", "btn", "やめる");
    cancel.type = "button";
    cancel.addEventListener("click", back);
    const save = el("button", "btn primary", "保存");
    save.type = "button";
    save.addEventListener("click", () => {
      const prev = data.manual.prefs[code] || {};
      const entry = Object.assign({}, prev, { level: chosen, updatedAt: L.stampAfter(prev.updatedAt, now()) });
      delete entry.cleared;
      // 手で塗っていない県で、旅行ノートと同じ段階を選んだときは固定しない（あとで旅行ノートが変われば地図も変わる）
      if (i.source !== "manual" && chosen === i.auto) delete entry.level;
      const m = memo.value.trim().slice(0, 40);
      if (m) entry.memo = m; else delete entry.memo;
      if (!entry.level && !m && !prev.memo) { back(); toast("変わっていません"); return; }
      putManual(code, entry);
      back();
      toast("保存しました");
    });
    row.append(cancel, save);
    out.push(row);
    if (i.source === "manual") {
      const rv = el("div", "revert");
      rv.appendChild(el("p", "muted", "手で塗った段階を消して、旅行ノートからの段階に戻します"));
      const b = el("button", "btn wide", "自動に戻す");
      b.type = "button";
      b.addEventListener("click", () => {
        const prev = data.manual.prefs[code] || {};
        const entry = Object.assign({}, prev, { cleared: true, updatedAt: L.stampAfter(prev.updatedAt, now()) });
        delete entry.level; delete entry.memo;
        putManual(code, entry);
        back();
        toast("戻しました");
      });
      rv.appendChild(b);
      out.push(rv);
    }
    return out;
  }
  // 手のメモ（段階を固定していないメモだけの直しも含む）
  function memoOf(code) {
    const m = data.manual.prefs[code];
    return m && !m.cleared && typeof m.memo === "string" ? m.memo : "";
  }
  // 記録する時刻。GitHub の時計との差（PUT の返事でわかる）を足す（端末の時計がずれていても、新しい直しが負けないように）
  function now() { return Date.now() + (Number(data.clockOffset) || 0); }

  function putManual(code, entry) {
    data.manual.prefs[code] = entry;
    data.dirty = true;
    editSeq++;
    saveData();
    renderAll();
    scheduleSync(1500);
  }

  // ---------- 県の一覧 ----------
  function listSheet() {
    const out = [el("h2", null, "県の一覧")];
    for (const [name, a, b] of L.REGIONS) {
      const sec = el("section", "region");
      const codes = L.CODES.slice(a - 1, b);
      const n = codes.filter((c) => info(c).level !== "none").length;
      const h = el("h3");
      h.append(el("span", null, name), el("span", null, `${n} / ${codes.length}`));
      sec.appendChild(h);
      for (const c of codes) {
        const i = info(c);
        const row = el("button", "pref-row");
        row.type = "button";
        row.append(sw(i.level), el("span", "name", nameOf(c)),
          el("span", "lv", L.NAME[i.level] + (i.source === "manual" ? "（自分で塗った）" : "")));
        row.addEventListener("click", () => openLayer({ type: "pref", code: c }));
        sec.appendChild(row);
      }
      out.push(sec);
    }
    return out;
  }

  // ---------- 設定 ----------
  function settingsSheet() {
    const out = [el("h2", null, "設定")];
    const wrap = el("div", "settings");
    wrap.appendChild(el("p", null, "旅行の記録と手で塗った県は、GitHub の非公開のリポジトリに置きます。トークンはこの端末の中だけに保存します。"));
    const mk = (label, value, type) => {
      const f = el("label", "field", label);
      const i = el("input");
      i.type = type || "text"; i.value = value; i.autocomplete = "off"; i.spellcheck = false;
      f.appendChild(i);
      wrap.appendChild(f);
      return i;
    };
    const owner = mk("GitHub のユーザー名", set.owner);
    const repo = mk("リポジトリ", set.repo);
    const token = mk("トークン", set.token, "password");
    const result = el("p", "muted", "");
    const row = el("div", "row");
    const test = el("button", "btn", "つながるか試す");
    test.type = "button";
    const save = el("button", "btn primary", "保存");
    save.type = "button";
    const read = () => ({ owner: owner.value.trim(), repo: repo.value.trim(), token: token.value.trim() });
    test.addEventListener("click", async () => {
      result.textContent = "確かめています…";
      result.textContent = await testConnection(read());
    });
    save.addEventListener("click", () => {
      set = read();
      sset(K_SET, JSON.stringify(set));
      back();
      toast("保存しました");
      renderAll();
      sync();
    });
    row.append(test, save);
    wrap.append(row, result);
    const credit = el("div", "credit");
    credit.append(
      el("p", null, "出典：国土地理院ウェブサイト（https://www.gsi.go.jp/kankyochiri/gm_jpn.html）"),
      el("p", null, "都道府県の境界は『地球地図日本』（国土地理院）をもとに加工して作成"),
      el("p", null, "遠くの島（北方領土・小笠原諸島・大東諸島など）は省いています。奄美・沖縄は左上の枠に入れています"),
      el("p", null, "Tabiterra 版 " + VERSION));
    wrap.appendChild(credit);
    out.push(wrap);
    return out;
  }

  // ---------- ④ 画像にする ----------
  // いつも明るい地。旅行の中身（誰と・メモ）は入れない。色は style.css の明るい地と同じ値
  const EX = { W: 1080, H: 1350, bg: "#faf6f3", text: "#2f231e", sub: "#685a54", accent: "#9f4325", line: "#ffffff",
    frame: "#c9bfb9", stay: "#933b23", play: "#c26b49", pass: "#dda68b", none: "#e4deda" };
  let exportUrl = null;

  function exportSheet() {
    const out = [el("h2", null, "画像にする")];
    out.push(el("p", "muted", "行った県の数と地図だけの画像です。旅行の中身（誰と・メモ）は入りません。"));
    const img = el("img", "ex-preview");
    img.alt = "書き出す画像";
    const msg = el("p", "muted", "画像を作っています…");
    const row = el("div", "row");
    const shareBtn = el("button", "btn primary", "送る");
    shareBtn.type = "button";
    shareBtn.hidden = true;
    const saveBtn = el("button", "btn", "保存する");
    saveBtn.type = "button";
    saveBtn.disabled = true;
    row.append(shareBtn, saveBtn);
    out.push(img, msg, row);

    // 開いたときに作っておく（「送る」を押してから作ると share が拒まれることがあるため）
    makePng().then((blob) => {
      if (exportUrl) URL.revokeObjectURL(exportUrl);
      exportUrl = URL.createObjectURL(blob);
      img.src = exportUrl;
      msg.textContent = "";
      const d = new Date();
      const name = `tabiterra-${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}.png`;
      const file = new File([blob], name, { type: "image/png" });
      saveBtn.disabled = false;
      saveBtn.onclick = () => {
        const a = el("a");
        a.href = exportUrl; a.download = name;
        document.body.appendChild(a); a.click(); a.remove();
      };
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        shareBtn.hidden = false;
        shareBtn.onclick = async () => {
          try { await navigator.share({ files: [file], title: "Tabiterra" }); }
          catch (e) { if (e && e.name !== "AbortError") toast("送れませんでした。「保存する」を使ってください", 4000); }
        };
      }
    }).catch((e) => { msg.textContent = "画像を作れませんでした：" + (e && e.message || e); });
    return out;
  }

  // 書き出し用に地図の SVG を複製し、色は fill 属性で入れる（canvas に描く SVG には style.css が効かない）
  function exportSvg() {
    const c = L.counts(data.trips || [], data.manual, data.home || "14");
    const s = svgEl("svg", { xmlns: SVGNS, viewBox: `0 0 ${MAPW} ${MAPH}`, width: MAPW, height: MAPH });
    const defs = svgEl("defs");
    const pat = svgEl("pattern", { id: "hx", patternUnits: "userSpaceOnUse", width: 6, height: 6, patternTransform: "rotate(45)" });
    pat.appendChild(svgEl("rect", { width: 6, height: 6, fill: EX.pass }));
    pat.appendChild(svgEl("rect", { width: 3, height: 6, fill: EX.stay }));
    defs.appendChild(pat);
    s.appendChild(defs);
    const fr = svg.querySelector("#inset-frame");
    if (fr) {
      const f = fr.cloneNode(false);
      f.removeAttribute("id");
      f.setAttribute("fill", "none"); f.setAttribute("stroke", EX.frame);
      f.setAttribute("stroke-width", "2"); f.setAttribute("stroke-dasharray", "6 5");
      s.appendChild(f);
    }
    for (const code of L.CODES) {
      const lv = info(code).level;
      s.appendChild(svgEl("path", { d: paths[code].getAttribute("d"),
        fill: lv === "home" ? "url(#hx)" : EX[lv], stroke: EX.line, "stroke-width": 1.6, "stroke-linejoin": "round" }));
    }
    return { text: new XMLSerializer().serializeToString(s), counts: c };
  }

  function loadImage(url) {
    return new Promise((ok, ng) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => ng(new Error("地図を描けませんでした")); i.src = url; });
  }

  async function makePng() {
    if (!svg) throw new Error("地図がまだ読めていません");
    const { text, counts } = exportSvg();
    const url = URL.createObjectURL(new Blob([text], { type: "image/svg+xml" }));
    let img;
    try { img = await loadImage(url); } finally { URL.revokeObjectURL(url); }
    if (document.fonts && document.fonts.ready) await document.fonts.ready;

    const cv = document.createElement("canvas");
    cv.width = EX.W; cv.height = EX.H;
    const g = cv.getContext("2d");
    g.fillStyle = EX.bg;
    g.fillRect(0, 0, EX.W, EX.H);

    // 地図は枠いっぱい（上の見出しの下）
    const top = 150, s = Math.min((EX.W - 40) / MAPW, (EX.H - top - 40) / MAPH);
    const mx = (EX.W - MAPW * s) / 2, my = top;
    g.drawImage(img, mx, my, MAPW * s, MAPH * s);

    const font = (w, px) => `${w} ${px}px system-ui, -apple-system, "Hiragino Sans", "Yu Gothic UI", "Meiryo", sans-serif`;
    // 見出し
    const d = new Date();
    g.textBaseline = "alphabetic";
    g.fillStyle = EX.accent; g.font = font(700, 44); g.fillText("Tabiterra", 56, 92);
    const tw = g.measureText("Tabiterra").width;
    g.fillStyle = EX.sub; g.font = font(400, 30);
    g.fillText(`${d.getFullYear()}年${d.getMonth() + 1}月`, 56 + tw + 20, 92);

    // 右上（北海道の上）に大きな数
    g.textAlign = "right";
    g.font = font(600, 44); const slash = "/ 47"; const sw47 = g.measureText(slash).width;
    g.fillStyle = EX.text; g.fillText(slash, EX.W - 48, 128);
    g.font = font(800, 110); g.fillText(String(counts.visited), EX.W - 48 - sw47 - 10, 128);
    const nw = g.measureText(String(counts.visited)).width;
    g.fillStyle = EX.sub; g.font = font(600, 30); g.fillText("行った県", EX.W - 48 - sw47 - 10 - nw - 16, 128);
    g.textAlign = "left";

    // 太平洋の空いた所（右下）に凡例
    const bx = mx + 690 * s;
    const rows = [["home", "住んでいる"], ["stay", "泊まった"], ["play", "遊んだ"], ["pass", "通っただけ"], ["none", "まだ"]];
    let ry = EX.H - 60 - 46 * 4;
    for (const [lv, label] of rows) {
      if (lv === "home") {
        g.save();
        g.beginPath(); g.rect(bx, ry - 26, 32, 32); g.clip();
        g.fillStyle = EX.pass; g.fillRect(bx, ry - 26, 32, 32);
        g.strokeStyle = EX.stay; g.lineWidth = 4;
        for (let k = -32; k < 64; k += 8) { g.beginPath(); g.moveTo(bx + k, ry + 6); g.lineTo(bx + k + 32, ry - 26); g.stroke(); }
        g.restore();
      } else {
        g.fillStyle = EX[lv]; g.fillRect(bx, ry - 26, 32, 32);
      }
      g.strokeStyle = "rgba(0,0,0,.12)"; g.lineWidth = 1; g.strokeRect(bx + .5, ry - 25.5, 31, 31);
      g.fillStyle = EX.text; g.font = font(500, 30); g.fillText(label, bx + 48, ry);
      g.font = font(700, 30);
      const cn = String(counts[lv]);
      g.fillText(cn, bx + 280 - g.measureText(cn).width, ry);
      ry += 46;
    }

    // 出典（小さく）
    g.fillStyle = EX.sub; g.font = font(400, 18);
    g.fillText("出典：国土地理院「地球地図日本」をもとに加工して作成", 40, EX.H - 22);

    return await new Promise((ok, ng) => cv.toBlob((b) => b ? ok(b) : ng(new Error("PNG を作れませんでした")), "image/png"));
  }

  // ---------- 上の数・チップ・帯 ----------
  function renderAll() {
    const c = L.counts(data.trips || [], data.manual, data.home || "14");
    $("total").textContent = String(c.visited);
    const chips = $("chips");
    chips.replaceChildren();
    for (const lv of ["home", "stay", "play", "pass", "none"]) {
      const chip = el("span", "chip");
      chip.setAttribute("role", "listitem");
      chip.append(sw(lv), document.createTextNode(L.NAME[lv] + " "), el("b", null, String(c[lv])));
      chips.appendChild(chip);
    }
    for (const code in paths) {
      const lv = info(code).level;
      const p = paths[code];
      for (const k of ["lv-home", "lv-stay", "lv-play", "lv-pass", "lv-none"]) p.classList.toggle(k, k === "lv-" + lv);
    }
    $("hint").hidden = ui.opens > 3;
    renderBanner();
    renderSync();
    // 入力中の板（③・設定）は作り直さない
    const top = layers[layers.length - 1];
    if (top && (top.type === "pref" || top.type === "list")) renderSheet();
  }

  function renderBanner() {
    const b = $("banner"), text = $("bannerText"), act = $("bannerAct"), close = $("bannerClose");
    let msg = null, label = null, fn = null, closable = true;
    if (data.tooNew) { msg = "データが新しい版です。アプリを開き直してください"; closable = false; }
    else if (!set.token) { if (!ui.bannerClosed) { msg = "設定でトークンを入れると、旅行の記録が出ます"; label = "設定を開く"; fn = () => openLayer({ type: "settings" }); } }
    else if (data.tripsError && data.trips == null) { msg = "旅行の記録を読めませんでした"; label = "もう一度"; fn = () => sync(); closable = false; }
    else if (data.trips && data.trips.length === 0 && !ui.bannerClosed) msg = "旅行ノートから地図を作るまで、手で塗れます";
    b.hidden = !msg;
    if (!msg) return;
    text.textContent = msg;
    act.hidden = !label;
    act.textContent = label || "";
    act.onclick = fn;
    close.hidden = !closable;
  }
  $("bannerClose").addEventListener("click", () => { ui.bannerClosed = true; sset(K_UI, JSON.stringify(ui)); renderBanner(); });

  // ---------- 同期（GitHub の Contents API） ----------
  let syncing = false, syncAgain = false, syncTimer = null;
  let status = { state: "none", msg: "" };
  function setStatus(state, msg) { status = { state, msg: msg || "" }; renderSync(); }
  function renderSync() {
    const b = $("sync");
    let st = status.state;
    if (!set.token) st = "none";
    else if (st === "ok" && data.dirty) st = "pending";
    b.dataset.state = st;
    $("syncText").textContent = { none: "未設定", ok: "同期済み", pending: "送信待ち", offline: "オフライン", error: "エラー", busy: "同期中" }[st] || "";
  }
  $("sync").addEventListener("click", () => {
    if (!set.token) { openLayer({ type: "settings" }); return; }
    const when = data.lastSync ? new Date(data.lastSync).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "まだ";
    toast(`最後に同期：${when}` + (status.msg ? `\n${status.msg}` : (data.dirty ? "\n送っていない直しがあります" : "")), 4000);
    sync();
  });

  function b64dec(s) {
    const bin = atob(String(s).replace(/\s/g, ""));
    return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
  }
  function b64enc(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }
  function apiUrl(s, name) {
    const base = `${API}/repos/${encodeURIComponent(s.owner)}/${encodeURIComponent(s.repo)}`;
    return name ? `${base}/contents/${name}` : base;
  }
  function gh(s, method, name, bodyObj, accept) {
    return fetch(apiUrl(s, name), {
      method, cache: "no-store",
      headers: Object.assign({ Authorization: "Bearer " + s.token, Accept: accept || "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28" }, bodyObj ? { "Content-Type": "application/json" } : {}),
      body: bodyObj ? JSON.stringify(bodyObj) : undefined
    });
  }
  class SyncError extends Error { constructor(kind, msg) { super(msg || kind); this.kind = kind; } }
  function check(res) {
    if (res.status === 401) throw new SyncError("auth");
    return res;
  }

  async function testConnection(s) {
    if (!s.token) return "トークンを入れてください";
    try {
      const r = await gh(s, "GET", null);
      if (r.ok) return "つながりました";
      if (r.status === 401) return "トークンが使えません。トークンを確かめてください";
      if (r.status === 404) return "リポジトリが見つかりません。名前と、トークンの対象のリポジトリを確かめてください";
      return "つながりませんでした（" + r.status + "）";
    } catch (e) { return "つながりませんでした。電波を確かめてください"; }
  }

  function scheduleSync(ms) {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(sync, ms);
  }

  async function sync() {
    if (!set.token) { setStatus("none"); return; }
    if (navigator.onLine === false) { setStatus("offline"); return; }
    if (syncing) { syncAgain = true; return; }
    syncing = true;
    data.tooNew = false;   // 毎回確かめ直す（データの版が戻ったら、また書けるように）
    const s = Object.assign({}, set);
    try {
      // trips.json（読むだけ）
      const r = check(await gh(s, "GET", "trips.json", null, "application/vnd.github.raw+json"));
      if (r.ok) {
        const t = JSON.parse(await r.text());
        if (!L.readable(t)) data.tooNew = true;
        else {
          data.trips = Array.isArray(t.trips) ? t.trips : [];
          data.home = typeof t.home === "string" ? t.home : "14";
          data.generatedAt = t.generatedAt || null;
          data.tripsError = null;
          data.tooNew = false;
        }
      } else if (r.status === 404) { data.trips = data.trips || []; data.tripsError = null; }
      else data.tripsError = "HTTP " + r.status;

      // manual.json（合わせて、変わっていれば書き戻す。ぶつかったら3回まで）
      let sent = false;
      for (let i = 0; i < 3 && !data.tooNew; i++) {
        const g = check(await gh(s, "GET", "manual.json"));
        let remote = null, sha = null;
        if (g.ok) {
          const j = await g.json();
          sha = j.sha;
          remote = JSON.parse(b64dec(j.content));
        } else if (g.status !== 404) throw new SyncError("http", "manual.json を読めませんでした（" + g.status + "）");
        if (remote && !L.readable(remote)) { data.tooNew = true; break; }
        const seq = editSeq;
        const merged = L.mergeManual(data.manual, remote);
        data.manual = merged;
        if (remote && L.sameJSON(merged, remote)) { if (seq === editSeq) data.dirty = false; sent = true; break; }
        if (!remote && Object.keys(merged.prefs).length === 0) { data.dirty = false; sent = true; break; }
        const body = { message: "Tabiterra: 手で塗った県を更新", content: b64enc(JSON.stringify(merged, null, 1) + "\n") };
        if (sha) body.sha = sha;
        const p = check(await gh(s, "PUT", "manual.json", body));
        if (p.ok) {
          const j = await p.json().catch(() => null);
          const when = Date.parse(j && j.commit && j.commit.committer && j.commit.committer.date || "");
          if (!isNaN(when)) {
            const off = when - Date.now();
            data.clockOffset = Math.abs(off) > 60000 ? off : 0;   // 返事の時刻は秒まで・通信の遅れもあるので、1分より小さい差は見ない
          }
          if (seq === editSeq) data.dirty = false; else syncAgain = true;
          sent = true; break;
        }
        if (p.status === 409 || p.status === 422) { await new Promise((ok) => setTimeout(ok, 400 * (i + 1))); continue; }
        throw new SyncError("http", "manual.json を書けませんでした（" + p.status + "）");
      }
      if (sent) data.lastSync = new Date().toISOString();
      saveData();
      if (data.tooNew) setStatus("error", "データの版が新しいので書きませんでした。アプリを開き直してください");
      else if (!sent) { setStatus("pending", "ほかの端末とぶつかったので、あとで送り直します"); scheduleSync(10000); }
      else setStatus(data.dirty ? "pending" : "ok");
    } catch (e) {
      saveData();
      if (e instanceof SyncError && e.kind === "auth") setStatus("error", "トークンが使えません（401）。設定を確かめてください");
      else if (e instanceof SyncError) setStatus("error", e.message);
      else if (e instanceof TypeError) setStatus("offline", "つながりませんでした");
      else setStatus("error", String(e && e.message || e));
    } finally {
      syncing = false;
      renderAll();
      if (syncAgain) { syncAgain = false; scheduleSync(300); }
    }
  }
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") sync(); });
  window.addEventListener("online", () => sync());
  window.addEventListener("offline", () => setStatus("offline"));

  // ---------- その他 ----------
  let toastTimer = null;
  function toast(msg, ms) {
    const t = $("toast");
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, ms || 2000);
  }
  $("gear").addEventListener("click", () => openLayer({ type: "settings" }));
  $("openList").addEventListener("click", () => openLayer({ type: "list" }));
  $("openExport").addEventListener("click", () => openLayer({ type: "export" }));
  $("whole").addEventListener("click", () => { viewBeforeSelect = null; animateTo(wholeView()); });

  let lastW = 0;
  window.addEventListener("resize", () => {
    if (!svg) return;
    const { W } = box();
    if (isWhole() || !lastW) setView(wholeView());
    else {
      const cx = view.x + view.w / 2, cy = view.y + view.h / 2, w = view.w * W / lastW;
      setView({ x: cx - w / 2, y: cy - (w * box().H / W) / 2, w, h: w * box().H / W });
    }
    lastW = W;
  });

  // 「戻る」で板を閉じたあと、もう1回「戻る」でアプリを出られるように、最初の履歴をそろえる
  history.replaceState({ tabi: 0 }, "");

  // オフラインで開けるようにする。新しい版が入ったら知らせる（開き直すと変わる）
  if ("serviceWorker" in navigator) {
    const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.register("./sw.js").then((reg) => {
      reg.addEventListener("updatefound", () => {
        const w = reg.installing;
        if (!w) return;
        w.addEventListener("statechange", () => { if (w.state === "activated" && hadController) $("notice").hidden = false; });
      });
    }).catch(() => {});
  }

  loadMap().then(() => { lastW = box().W; renderAll(); }).catch((e) => toast("地図を読めませんでした：" + e.message, 6000));
  renderAll();
  sync();

  window.__tabiterra = { get data() { return data; }, get view() { return view; }, openPref, sync, makePng };
})();
