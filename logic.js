// Tabiterra の計算（段階の決め方・数・手の直しのマージ）。画面には触らない。
// app.js と試験のページ（dev/test-logic.html）の両方から使う。
"use strict";
(function (root) {
  const PREFS = ["北海道", "青森県", "岩手県", "宮城県", "秋田県", "山形県", "福島県", "茨城県", "栃木県",
    "群馬県", "埼玉県", "千葉県", "東京都", "神奈川県", "新潟県", "富山県", "石川県", "福井県",
    "山梨県", "長野県", "岐阜県", "静岡県", "愛知県", "三重県", "滋賀県", "京都府", "大阪府",
    "兵庫県", "奈良県", "和歌山県", "鳥取県", "島根県", "岡山県", "広島県", "山口県", "徳島県",
    "香川県", "愛媛県", "高知県", "福岡県", "佐賀県", "長崎県", "熊本県", "大分県", "宮崎県",
    "鹿児島県", "沖縄県"];
  const CODES = PREFS.map((_, i) => String(i + 1).padStart(2, "0"));
  const REGIONS = [
    ["北海道・東北", 1, 7], ["関東", 8, 14], ["中部", 15, 23], ["近畿", 24, 30],
    ["中国", 31, 35], ["四国", 36, 39], ["九州・沖縄", 40, 47]
  ];
  const LEVELS = ["stay", "play", "pass", "none"];          // 手で選べる段階
  const RANK = { none: 0, pass: 1, play: 2, stay: 3 };
  const NAME = { home: "住んでいる", stay: "泊まった", play: "遊んだ", pass: "通っただけ", none: "まだ" };
  const DATA_VERSION = 1;
  const KNOWN = ["level", "memo", "cleared", "updatedAt"];   // このアプリが分かる県の中の項目                                  // このアプリが読み書きできるデータの版

  const t = (s) => { const v = Date.parse(s || ""); return isNaN(v) ? 0 : v; };

  // 旅行ノートからの段階（その県の旅行のいちばん高い段階。「通っただけ」も入る）。なければ null
  function autoLevel(code, trips) {
    let best = null;
    for (const trip of trips || []) {
      const v = trip && trip.prefs && trip.prefs[code];
      if ((v === "stay" || v === "play" || v === "pass") && (!best || RANK[v] > RANK[best])) best = v;
    }
    return best;
  }

  // 手の直し（cleared や知らない段階は「なし」）
  function manualOf(code, manual) {
    const m = manual && manual.prefs && manual.prefs[code];
    if (!m || m.cleared || !LEVELS.includes(m.level)) return null;
    return m;
  }

  // 出す段階: 住んでいる → 手 → 自動 → まだ
  function levelOf(code, trips, manual, home) {
    const auto = autoLevel(code, trips);
    if (code === home) return { level: "home", source: "home", auto, manual: null };
    const m = manualOf(code, manual);
    if (m) return { level: m.level, source: "manual", auto, manual: m };
    if (auto) return { level: auto, source: "auto", auto, manual: null };
    return { level: "none", source: "none", auto: null, manual: null };
  }

  function counts(trips, manual, home) {
    const c = { home: 0, stay: 0, play: 0, pass: 0, none: 0 };
    for (const code of CODES) c[levelOf(code, trips, manual, home).level]++;
    c.visited = 47 - c.none;
    return c;
  }

  function tripsOf(code, trips) {
    return (trips || []).filter((x) => x && x.prefs && x.prefs[code])
      .sort((a, b) => String(b.start).localeCompare(String(a.start)) || String(b.id).localeCompare(String(a.id)));
  }

  // 県ごとに updatedAt の新しいほうを残す。同じ時刻ならサーバーの方。
  // サーバーの知らない項目（上の階層も県の中も）は消さずに残す。
  function mergeManual(local, remote) {
    const base = remote && typeof remote === "object" ? JSON.parse(JSON.stringify(remote)) : {};
    if (base.version == null) base.version = DATA_VERSION;
    const out = Object.assign({}, base, { prefs: Object.assign({}, base.prefs || {}) });
    const lp = (local && local.prefs) || {};
    for (const code of Object.keys(lp)) {
      const r = out.prefs[code];
      if (!r || t(lp[code].updatedAt) > t(r.updatedAt)) {
        const keep = {};
        for (const k in r || {}) if (!KNOWN.includes(k)) keep[k] = r[k];
        out.prefs[code] = Object.assign(keep, lp[code]);
      }
    }
    return out;
  }

  // 新しく書く時刻: 今と「前の時刻 + 1ms」の新しいほう（端末の時計が遅れていても、前の直しに負けないように）
  function stampAfter(prev, now) {
    return new Date(Math.max(now == null ? Date.now() : now, t(prev) + 1)).toISOString();
  }

  function sameJSON(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

  // 読めるデータか（版が新しすぎないか）
  function readable(data) {
    const v = data && data.version;
    return v == null || (Number.isInteger(v) && v <= DATA_VERSION);
  }

  root.TabiLogic = { PREFS, CODES, REGIONS, LEVELS, NAME, RANK, DATA_VERSION,
    autoLevel, manualOf, levelOf, counts, tripsOf, mergeManual, stampAfter, sameJSON, readable };
})(typeof window !== "undefined" ? window : globalThis);
