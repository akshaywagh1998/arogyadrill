"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.resolve(__dirname, "..");
const INDEX_HTML = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
const SW_JS = fs.readFileSync(path.join(ROOT, "sw.js"), "utf8");
const MANIFEST_RAW = fs.readFileSync(path.join(ROOT, "manifest.webmanifest"), "utf8");
const plain = v => JSON.parse(JSON.stringify(v));

function extractInlineScript(html) {
  const match = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(match, "Expected inline <script> block in index.html");
  return match[1];
}

function createFakeDom(html) {
  class FakeClassList {
    constructor(initial = []) {
      this._set = new Set(initial);
    }
    add(...cls) { cls.forEach(c => this._set.add(c)); }
    remove(...cls) { cls.forEach(c => this._set.delete(c)); }
    toggle(c, force) {
      if (force === undefined) {
        if (this._set.has(c)) { this._set.delete(c); return false; }
        this._set.add(c); return true;
      }
      if (force) this._set.add(c); else this._set.delete(c);
      return !!force;
    }
    contains(c) { return this._set.has(c); }
  }

  class FakeElement {
    constructor(tag, attrs = {}) {
      this.tagName = tag.toUpperCase();
      this.id = attrs.id || "";
      this.dataset = {};
      if (attrs["data-i18n"] !== undefined) this.dataset.i18n = attrs["data-i18n"];
      this.classList = new FakeClassList((attrs.class || "").split(/\s+/).filter(Boolean));
      this._className = attrs.class || "";
      this.style = {};
      this.children = [];
      this.textContent = "";
      this._innerHTML = "";
      this.value = attrs.value || "";
      this.disabled = false;
      this.focused = false;
      this.onclick = null;
      this._listeners = {};
      this.attributes = { ...attrs };
    }
    get className() { return this._className; }
    set className(v) {
      this._className = v;
      this.classList = new FakeClassList(String(v).split(/\s+/).filter(Boolean));
    }
    get innerHTML() { return this._innerHTML; }
    set innerHTML(v) {
      this._innerHTML = String(v);
      if (v === "") this.children = [];
    }
    appendChild(child) {
      this.children.push(child);
      return child;
    }
    addEventListener(type, fn) {
      (this._listeners[type] ||= []).push(fn);
    }
    dispatchEvent(event) {
      event.target = event.target || this;
      for (const fn of (this._listeners[event.type] || [])) fn(event);
    }
    hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name); }
    focus() { this.focused = true; }
  }

  const byId = new Map();
  const i18nElements = [];
  let logoTagline = null;

  // Parse static elements with id or data-i18n from index.html
  const tagRe = /<([a-z0-9]+)\b([^>]*)>/gi;
  let m;
  while ((m = tagRe.exec(html)) !== null) {
    const tag = m[1];
    const attrStr = m[2];
    const attrs = {};
    const attrRe = /([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g;
    let am;
    while ((am = attrRe.exec(attrStr)) !== null) {
      attrs[am[1]] = am[2] !== undefined ? am[2] : "";
    }
    if (!attrs.id && attrs["data-i18n"] === undefined && attrs.class !== "s") continue;
    const el = new FakeElement(tag, attrs);
    if (attrs.id) byId.set(attrs.id, el);
    if (attrs["data-i18n"] !== undefined) i18nElements.push(el);
    if (attrs.class === "s" && attrs["data-i18n"] === "tag") logoTagline = el;
  }

  const documentElement = { lang: "en" };

  const document = {
    documentElement,
    getElementById(id) { return byId.get(id) || null; },
    createElement(tag) { return new FakeElement(tag); },
    querySelector(sel) {
      if (sel === ".logo .s") return logoTagline;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === "[data-i18n]") return i18nElements;
      if (sel === "#dqOpts .opt") {
        const box = byId.get("dqOpts");
        return box ? box.children : [];
      }
      return [];
    },
  };

  return { document, byId, i18nElements };
}

function loadApp({ initialStorage = {}, now = Date.UTC(2026, 11, 20, 12, 0, 0) } = {}) {
  const store = new Map(Object.entries(initialStorage));
  const localStorage = {
    getItem(k) { return store.has(k) ? store.get(k) : null; },
    setItem(k, v) { store.set(k, String(v)); },
    removeItem(k) { store.delete(k); },
    clear() { store.clear(); },
  };

  let currentNow = now;
  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(currentNow);
      else super(...args);
    }
    static now() { return currentNow; }
  }

  let nextTimerId = 1;
  const intervals = new Map();
  const timeouts = new Map();
  let scrolledTo = null;

  const { document, byId, i18nElements } = createFakeDom(INDEX_HTML);

  const windowObj = {
    scrollTo(x, y) { scrolledTo = [x, y]; },
    addEventListener() {},
  };

  const sandbox = {
    console,
    Math,
    JSON,
    Object,
    Array,
    String,
    Number,
    Boolean,
    parseInt,
    Date: FakeDate,
    localStorage,
    document,
    window: windowObj,
    navigator: {},
    setInterval(fn, ms) {
      const id = nextTimerId++;
      intervals.set(id, { fn, ms, cleared: false });
      return id;
    },
    clearInterval(id) {
      if (intervals.has(id)) {
        intervals.get(id).cleared = true;
        intervals.delete(id);
      }
    },
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      timeouts.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      timeouts.delete(id);
    },
  };

  const ctx = vm.createContext(sandbox);
  const script = extractInlineScript(INDEX_HTML);
  // Expose `const` / `let` bindings onto `globalThis` via a tiny trailing export snippet
  const wrapped = `${script}
;globalThis.__exports = {
  QUESTIONS, TOPICS, I18N, DAY, LANGS, LANG_LABEL,
  getS: () => S, setS: (v) => { S = v; },
  getQueue: () => queue, getQi: () => qi, getAnswered: () => answered,
  getTimerInt: () => timerInt,
  load, fresh, save, today, loc, tname, t, card, isDue, isNew, mastered,
  topicStats, weakestTopic, buildQueue, answer, liveStreak, grade,
  applyLang, toggleLang, show, toast, render,
  openDrill, startToday, drillTopic, drillErrors, showQ, startTimer, pick, nextQ, endDrill
};`;
  vm.runInContext(wrapped, ctx, { filename: "index.html" });

  return {
    api: ctx.__exports,
    document,
    byId,
    i18nElements,
    localStorage,
    store,
    intervals,
    timeouts,
    getScrolledTo: () => scrolledTo,
    setNow(ts) { currentNow = ts; },
    advanceTime(ms) { currentNow += ms; },
    tickInterval(steps = 1) {
      for (let i = 0; i < steps; i++) {
        for (const [, entry] of Array.from(intervals.entries())) {
          if (!entry.cleared) entry.fn();
        }
      }
    },
  };
}

function loadServiceWorker() {
  const listeners = {};
  const cacheStorage = new Map();
  let skipWaitingCalled = false;
  let clientsClaimCalled = false;
  let fetchImpl = async () => { throw new Error("fetch not mocked"); };

  function makeCache(name) {
    if (!cacheStorage.has(name)) cacheStorage.set(name, new Map());
    const map = cacheStorage.get(name);
    return {
      async addAll(urls) {
        for (const u of urls) map.set(u, { url: u, status: 200, cached: true });
      },
      async put(req, res) {
        const key = typeof req === "string" ? req : req.url;
        map.set(key, res);
      },
      async match(req) {
        const key = typeof req === "string" ? req : req.url;
        return map.get(key);
      },
    };
  }

  const caches = {
    async open(name) { return makeCache(name); },
    async keys() { return Array.from(cacheStorage.keys()); },
    async delete(name) { return cacheStorage.delete(name); },
    async match(req) {
      const key = typeof req === "string" ? req : req.url;
      for (const map of cacheStorage.values()) {
        if (map.has(key)) return map.get(key);
      }
      return undefined;
    },
  };

  const selfObj = {
    addEventListener(type, fn) { listeners[type] = fn; },
    async skipWaiting() { skipWaitingCalled = true; },
    clients: { async claim() { clientsClaimCalled = true; } },
  };

  const ctx = vm.createContext({
    self: selfObj,
    caches,
    URL,
    Promise,
    location: { origin: "https://arogyadrill.example" },
    fetch: (...args) => fetchImpl(...args),
  });

  vm.runInContext(SW_JS, ctx, { filename: "sw.js" });

  return {
    listeners,
    cacheStorage,
    setFetch(fn) { fetchImpl = fn; },
    wasSkipWaitingCalled: () => skipWaitingCalled,
    wasClientsClaimCalled: () => clientsClaimCalled,
  };
}

/* =========================================================================
 * 1. Static data checks
 * ========================================================================= */
describe("1. Static data (QUESTIONS, TOPICS, I18N, manifest.webmanifest)", () => {
  const { api, i18nElements } = loadApp();
  const { QUESTIONS, TOPICS, I18N } = api;

  it("has 66 questions with unique ids and valid topics", () => {
    assert.equal(QUESTIONS.length, 66);
    const ids = new Set();
    for (const q of QUESTIONS) {
      assert.equal(typeof q.id, "string");
      assert.ok(q.id.length > 0);
      assert.ok(!ids.has(q.id), `Duplicate question id: ${q.id}`);
      ids.add(q.id);
      assert.ok(Object.prototype.hasOwnProperty.call(TOPICS, q.topic), `Unknown topic ${q.topic} on ${q.id}`);
    }
  });

  it("gives every question 4 non-empty options, in-range answer index, and non-empty q/why", () => {
    for (const q of QUESTIONS) {
      assert.equal(typeof q.q, "string");
      assert.ok(q.q.trim().length > 0, `Empty q on ${q.id}`);
      assert.equal(typeof q.why, "string");
      assert.ok(q.why.trim().length > 0, `Empty why on ${q.id}`);
      assert.ok(Array.isArray(q.o) && q.o.length === 4, `Expected 4 options on ${q.id}`);
      for (const opt of q.o) {
        assert.equal(typeof opt, "string");
        assert.ok(opt.trim().length > 0, `Empty option on ${q.id}`);
      }
      assert.ok(Number.isInteger(q.a) && q.a >= 0 && q.a < q.o.length, `Out-of-range answer index on ${q.id}`);
    }
  });

  it("has complete hi and kn translations matching English answer index and option counts", () => {
    for (const q of QUESTIONS) {
      for (const lang of ["hi", "kn"]) {
        const tr = q[lang];
        assert.ok(tr && typeof tr === "object", `Missing ${lang} translation on ${q.id}`);
        assert.ok(typeof tr.q === "string" && tr.q.trim().length > 0, `Empty ${lang}.q on ${q.id}`);
        assert.ok(typeof tr.why === "string" && tr.why.trim().length > 0, `Empty ${lang}.why on ${q.id}`);
        assert.ok(Array.isArray(tr.o) && tr.o.length === q.o.length, `${lang}.o length mismatch on ${q.id}`);
        for (const opt of tr.o) {
          assert.ok(typeof opt === "string" && opt.trim().length > 0, `Empty ${lang} option on ${q.id}`);
        }
        assert.equal(tr.a, q.a, `${lang}.a mismatch on ${q.id}`);
      }
    }
  });

  it("has every data-i18n key and every I18N key present in en, hi, and kn", () => {
    const enKeys = Object.keys(I18N.en).sort();
    assert.deepEqual(Object.keys(I18N.hi).sort(), enKeys);
    assert.deepEqual(Object.keys(I18N.kn).sort(), enKeys);

    for (const el of i18nElements) {
      const key = el.dataset.i18n;
      for (const lang of ["en", "hi", "kn"]) {
        assert.ok(
          Object.prototype.hasOwnProperty.call(I18N[lang], key),
          `Missing data-i18n key "${key}" in I18N.${lang}`
        );
        assert.ok(I18N[lang][key].length > 0, `Empty data-i18n key "${key}" in I18N.${lang}`);
      }
    }
  });

  it("has valid manifest.webmanifest with existing icon asset and matching SW scope", () => {
    const manifest = JSON.parse(MANIFEST_RAW);
    assert.equal(manifest.start_url, "./");
    assert.equal(manifest.scope, "./");
    assert.ok(Array.isArray(manifest.icons) && manifest.icons.length > 0);
    for (const icon of manifest.icons) {
      assert.ok(fs.existsSync(path.join(ROOT, icon.src)), `Missing icon file: ${icon.src}`);
    }
  });
});

/* =========================================================================
 * 2. State handling (load, fresh, save)
 * ========================================================================= */
describe("2. State handling (load, fresh, save)", () => {
  it("returns fresh default state when localStorage is empty", () => {
    const { api } = loadApp();
    assert.deepEqual(plain(api.load()), plain(api.fresh()));
    assert.deepEqual(plain(api.fresh()), {
      lang: "en",
      goal: 10,
      day: "",
      streak: 0,
      doneToday: 0,
      cards: {},
      log: [],
      seen: 0,
      correct: 0,
    });
  });

  it("falls back to fresh state when localStorage holds corrupt JSON", () => {
    const { api } = loadApp({ initialStorage: { arogyaDrill: "{not valid json" } });
    assert.deepEqual(plain(api.load()), plain(api.fresh()));
  });

  it("round-trips state via save() and load()", () => {
    const { api, localStorage } = loadApp();
    const s = api.getS();
    s.lang = "hi";
    s.goal = 15;
    s.streak = 4;
    s.seen = 7;
    s.correct = 5;
    api.save();

    assert.ok(localStorage.getItem("arogyaDrill"));
    assert.deepEqual(plain(api.load()), plain(s));
  });
});

/* =========================================================================
 * 3. Lookup helpers with English fallback (loc, tname, t)
 * ========================================================================= */
describe("3. Lookup helpers with English fallback (loc, tname, t)", () => {
  it("loc(q) returns active language entry and falls back to English root", () => {
    const { api } = loadApp();
    const q = api.QUESTIONS[0];

    api.getS().lang = "en";
    assert.equal(api.loc(q), q);

    api.getS().lang = "hi";
    assert.equal(api.loc(q), q.hi);

    api.getS().lang = "kn";
    assert.equal(api.loc(q), q.kn);

    api.getS().lang = "ta"; // unsupported locale -> fallback
    assert.equal(api.loc(q), q);
  });

  it("tname(k) returns localized topic name with English fallback", () => {
    const { api } = loadApp();
    api.getS().lang = "hi";
    assert.equal(api.tname("maternal"), api.TOPICS.maternal.hi);

    api.getS().lang = "kn";
    assert.equal(api.tname("maternal"), api.TOPICS.maternal.kn);

    api.getS().lang = "ta";
    assert.equal(api.tname("maternal"), api.TOPICS.maternal.en);
  });

  it("t(k) resolves active locale, falls back to English, then to key name", () => {
    const { api } = loadApp();
    api.getS().lang = "kn";
    assert.equal(api.t("navToday"), api.I18N.kn.navToday);

    api.getS().lang = "ta";
    assert.equal(api.t("navToday"), api.I18N.en.navToday);

    assert.equal(api.t("nonExistentKey"), "nonExistentKey");
  });
});

/* =========================================================================
 * 4. Language cycling and persistence (applyLang, toggleLang)
 * ========================================================================= */
describe("4. Language cycling and persistence (applyLang, toggleLang)", () => {
  it("cycles en -> hi -> kn -> en, persists to localStorage, and updates DOM", () => {
    const { api, document, byId, localStorage } = loadApp();
    assert.equal(api.getS().lang, "en");
    assert.equal(document.documentElement.lang, "en");
    assert.equal(byId.get("langbtn").textContent, "[EN] · हिं · ಕ");

    api.toggleLang();
    assert.equal(api.getS().lang, "hi");
    assert.equal(document.documentElement.lang, "hi");
    assert.equal(byId.get("langbtn").textContent, "EN · [हिं] · ಕ");
    assert.equal(byId.get("tab-today").innerHTML, api.I18N.hi.navToday);
    assert.equal(JSON.parse(localStorage.getItem("arogyaDrill")).lang, "hi");

    api.toggleLang();
    assert.equal(api.getS().lang, "kn");
    assert.equal(document.documentElement.lang, "kn");
    assert.equal(byId.get("langbtn").textContent, "EN · हिं · [ಕ]");
    assert.equal(byId.get("tab-today").innerHTML, api.I18N.kn.navToday);
    assert.equal(JSON.parse(localStorage.getItem("arogyaDrill")).lang, "kn");

    api.toggleLang();
    assert.equal(api.getS().lang, "en");
    assert.equal(document.documentElement.lang, "en");
    assert.equal(JSON.parse(localStorage.getItem("arogyaDrill")).lang, "en");
  });
});

/* =========================================================================
 * 5. Spaced-repetition predicates (isDue, isNew, mastered)
 * ========================================================================= */
describe("5. Spaced-repetition predicates (isDue, isNew, mastered)", () => {
  it("evaluates isNew and isDue including the exact due === now boundary", () => {
    const t0 = Date.UTC(2026, 11, 20, 12, 0, 0);
    const { api } = loadApp({ now: t0 });
    const id = api.QUESTIONS[0].id;

    assert.equal(api.isNew(id), true);
    assert.equal(api.isDue(id), true);

    api.getS().cards[id] = { reps: 1, ease: 2.5, interval: 1, due: t0 + 1 };
    assert.equal(api.isNew(id), false);
    assert.equal(api.isDue(id), false);

    api.getS().cards[id].due = t0; // exact boundary
    assert.equal(api.isDue(id), true);

    api.getS().cards[id].due = t0 - 1;
    assert.equal(api.isDue(id), true);
  });

  it("evaluates mastered at the reps >= 3 and interval >= 21 threshold", () => {
    const { api } = loadApp();
    const id = api.QUESTIONS[0].id;

    assert.ok(!api.mastered(id));

    api.getS().cards[id] = { reps: 2, ease: 2.5, interval: 21, due: 0 };
    assert.equal(api.mastered(id), false);

    api.getS().cards[id] = { reps: 3, ease: 2.5, interval: 20, due: 0 };
    assert.equal(api.mastered(id), false);

    api.getS().cards[id] = { reps: 3, ease: 2.5, interval: 21, due: 0 };
    assert.equal(api.mastered(id), true);
  });
});

/* =========================================================================
 * 6. Topic stats, weakest topic, queue, answer, streak, and grade
 * ========================================================================= */
describe("6. Topic stats, weakest topic, queue, answer, streak, and grade", () => {
  it("computes topicStats and picks weakestTopic by lowest mastery ratio", () => {
    const t0 = Date.UTC(2026, 11, 20, 12, 0, 0);
    const { api } = loadApp({ now: t0 });
    const maternalQs = api.QUESTIONS.filter(q => q.topic === "maternal");

    // Mark 1 mastered, 1 overdue, 1 scheduled future in maternal
    api.getS().cards[maternalQs[0].id] = { reps: 3, ease: 2.5, interval: 21, due: t0 + api.DAY };
    api.getS().cards[maternalQs[1].id] = { reps: 1, ease: 2.5, interval: 1, due: t0 - 1000 };
    api.getS().cards[maternalQs[2].id] = { reps: 1, ease: 2.5, interval: 1, due: t0 + api.DAY };

    assert.deepEqual(plain(api.topicStats("maternal")), {
      total: maternalQs.length,
      m: 1,
      due: 1,
      fresh: maternalQs.length - 3,
    });

    // All other topics have 0% mastery, so first 0% topic ("immunization") is weakest
    assert.equal(api.weakestTopic(), "immunization");
  });

  it("buildQueue puts overdue cards first (oldest due first) then new cards from weakest topic", () => {
    const t0 = Date.UTC(2026, 11, 20, 12, 0, 0);
    const { api } = loadApp({ now: t0 });
    api.getS().goal = 5;

    const qA = api.QUESTIONS.find(q => q.topic === "ncd");
    const qB = api.QUESTIONS.find(q => q.topic === "ipc");
    api.getS().cards[qA.id] = { reps: 1, ease: 2.5, interval: 1, due: t0 - 5000 };
    api.getS().cards[qB.id] = { reps: 1, ease: 2.5, interval: 1, due: t0 - 10000 };

    // Master 1 maternal question so immunization becomes weakest
    const m0 = api.QUESTIONS.find(q => q.topic === "maternal");
    api.getS().cards[m0.id] = { reps: 3, ease: 2.5, interval: 21, due: t0 + api.DAY };

    const queue = api.buildQueue();
    assert.equal(queue.length, 5);
    assert.equal(queue[0].id, qB.id);
    assert.equal(queue[1].id, qA.id);
    assert.deepEqual(plain(queue.slice(2).map(q => q.topic)), ["immunization", "immunization", "immunization"]);
  });

  it("answer() updates SM-2 intervals, ease bounds, mistake log, streak, and grade", () => {
    const t0 = Date.UTC(2026, 11, 20, 12, 0, 0);
    const { api, advanceTime } = loadApp({ now: t0 });
    const id = api.QUESTIONS[0].id;

    assert.equal(api.grade(), "–");
    assert.equal(api.liveStreak(), 0);

    // Wrong answer -> reps 0, ease floored from 2.5 -> 2.3, 10-min retry, added to log once
    api.answer(id, false);
    assert.equal(api.getS().cards[id].reps, 0);
    assert.equal(api.getS().cards[id].interval, 1);
    assert.equal(api.getS().cards[id].due, t0 + 10 * 60e3);
    assert.equal(api.getS().log.length, 1);
    assert.equal(api.getS().streak, 1);
    assert.equal(api.grade(), "0%");

    // Repeated wrong answers deduplicate in log and floor ease at 1.3
    for (let i = 0; i < 10; i++) api.answer(id, false);
    assert.equal(api.getS().log.length, 1);
    assert.equal(api.getS().cards[id].ease, 1.3);

    // Consecutive day correct answer -> clears mistake log, increments streak to 2, interval 1 -> 3 -> round(3*ease)
    advanceTime(api.DAY);
    api.answer(id, true);
    assert.equal(api.getS().streak, 2);
    assert.equal(api.getS().doneToday, 1);
    assert.equal(api.getS().log.length, 0);
    assert.equal(api.getS().cards[id].reps, 1);
    assert.equal(api.getS().cards[id].interval, 1);

    api.answer(id, true);
    assert.equal(api.getS().cards[id].reps, 2);
    assert.equal(api.getS().cards[id].interval, 3);

    api.answer(id, true);
    assert.equal(api.getS().cards[id].reps, 3);
    assert.ok(api.getS().cards[id].interval >= 4);

    // Ease caps at 2.8
    api.getS().cards[id].ease = 2.78;
    api.answer(id, true);
    assert.equal(api.getS().cards[id].ease, 2.8);

    // Missing a day drops liveStreak() to 0 and resets streak to 1 on next answer
    advanceTime(2 * api.DAY);
    assert.equal(api.liveStreak(), 0);
    api.answer(id, true);
    assert.equal(api.getS().streak, 1);
  });
});

/* =========================================================================
 * 7. UI rendering & drill lifecycle (including 60s timer, 10s warning, cleanup)
 * ========================================================================= */
describe("7. UI rendering & drill lifecycle", () => {
  it("goal selector has no dead inline onchange and updates S.goal via change listener", () => {
    const { api, byId, localStorage } = loadApp();
    const sel = byId.get("goalSel");
    assert.equal(sel.hasAttribute("onchange"), false);

    sel.value = "15";
    sel.dispatchEvent({ type: "change" });

    assert.equal(api.getS().goal, 15);
    assert.equal(JSON.parse(localStorage.getItem("arogyaDrill")).goal, 15);
  });

  it("switches tabs with show() and hides/shows #logBtn based on S.log", () => {
    const { api, byId } = loadApp();
    api.show("progress");
    assert.equal(byId.get("view-progress").classList.contains("hidden"), false);
    assert.equal(byId.get("view-today").classList.contains("hidden"), true);
    assert.equal(byId.get("tab-progress").classList.contains("active"), true);
    assert.equal(byId.get("logBtn").style.display, "none");

    api.answer(api.QUESTIONS[0].id, false);
    api.render();
    assert.equal(byId.get("logBtn").style.display, "");
    assert.ok(byId.get("logList").innerHTML.includes(api.QUESTIONS[0].q));
  });

  it("guards openDrill([]) with toast without opening overlay", () => {
    const { api, byId } = loadApp();
    api.openDrill([]);
    assert.equal(byId.get("drill").classList.contains("open"), false);
    assert.equal(byId.get("toast").classList.contains("show"), true);
  });

  it("startToday, drillTopic, and drillErrors build expected queues", () => {
    const { api, byId } = loadApp();
    api.getS().goal = 5;
    api.startToday();
    assert.equal(api.getQueue().length, 5);
    api.endDrill();

    // Extra-practice branch when daily goal is already reached
    api.getS().day = api.today();
    api.getS().doneToday = 5;
    api.startToday();
    assert.equal(api.getQueue().length, 5);
    assert.ok(api.getQueue().every(q => q.topic === api.weakestTopic()));
    api.endDrill();

    // Topic drill
    api.drillTopic("ncd");
    assert.equal(api.getQueue().length, 8);
    assert.ok(api.getQueue().every(q => q.topic === "ncd"));
    api.endDrill();

    // Error drill
    api.answer(api.QUESTIONS[0].id, false);
    api.drillErrors();
    assert.equal(byId.get("drill").classList.contains("open"), true);
    assert.equal(api.getQueue().length, 1);
    assert.equal(api.getQueue()[0].id, api.QUESTIONS[0].id);
    api.endDrill();
  });

  it("runs drill lifecycle: 60s countdown, 10s red warning, pick, nextQ, and interval cleanup", () => {
    const { api, byId, intervals, tickInterval } = loadApp();
    const twoQs = api.QUESTIONS.slice(0, 2);

    api.openDrill(twoQs);
    assert.equal(byId.get("drill").classList.contains("open"), true);
    assert.equal(byId.get("dqText").textContent, twoQs[0].q);
    assert.equal(byId.get("dqOpts").children.length, 4);
    assert.equal(byId.get("dtimer").textContent, "1:00");
    assert.equal(byId.get("dtimer").style.color, "var(--muted)");
    assert.equal(intervals.size, 1);

    // Tick 49 seconds -> 0:11 (still muted), then 1 more -> 0:10 (red warning)
    tickInterval(49);
    assert.equal(byId.get("dtimer").textContent, "0:11");
    assert.equal(byId.get("dtimer").style.color, "var(--muted)");

    tickInterval(1);
    assert.equal(byId.get("dtimer").textContent, "0:10");
    assert.equal(byId.get("dtimer").style.color, "var(--red)");

    // Tick to 0:00 -> interval self-clears
    tickInterval(10);
    assert.equal(byId.get("dtimer").textContent, "0:00");
    assert.equal(intervals.size, 0);

    // Restart timer on Q1, then pick correct answer -> clears timer, disables options, shows #nextBtn
    api.startTimer();
    assert.equal(intervals.size, 1);
    const optBtns = byId.get("dqOpts").children;
    api.pick(twoQs[0].a, optBtns[twoQs[0].a]);
    assert.equal(intervals.size, 0);
    assert.ok(optBtns.every(b => b.disabled));
    assert.equal(optBtns[twoQs[0].a].classList.contains("correct"), true);
    assert.equal(byId.get("nextBtn").classList.contains("hidden"), false);

    // Advance to Q2 -> fresh timer started
    api.nextQ();
    assert.equal(api.getQi(), 1);
    assert.equal(byId.get("dqText").textContent, twoQs[1].q);
    assert.equal(intervals.size, 1);

    // Pick wrong answer on Q2, then finish drill -> closes overlay, clears timer, navigates to progress
    const wrongIdx = (twoQs[1].a + 1) % 4;
    const q2Btns = byId.get("dqOpts").children;
    api.pick(wrongIdx, q2Btns[wrongIdx]);
    assert.equal(q2Btns[wrongIdx].classList.contains("wrong"), true);
    assert.equal(q2Btns[twoQs[1].a].classList.contains("correct"), true);

    api.nextQ();
    assert.equal(byId.get("drill").classList.contains("open"), false);
    assert.equal(intervals.size, 0);
    assert.equal(byId.get("view-progress").classList.contains("hidden"), false);
  });
});

/* =========================================================================
 * 8. Service worker (sw.js: install, activate, fetch + offline fallback)
 * ========================================================================= */
describe("8. Service worker (sw.js)", () => {
  it("install precaches all ASSETS into arogyadrill-v3 and calls skipWaiting()", async () => {
    const sw = loadServiceWorker();
    let waited;
    sw.listeners.install({ waitUntil(p) { waited = p; } });
    await waited;

    assert.equal(sw.wasSkipWaitingCalled(), true);
    const cached = sw.cacheStorage.get("arogyadrill-v3");
    assert.ok(cached);
    for (const asset of ["./", "./index.html", "./manifest.webmanifest", "./icon.svg"]) {
      assert.ok(cached.has(asset), `Expected ${asset} to be precached`);
    }
  });

  it("activate deletes old caches, keeps arogyadrill-v3, and calls clients.claim()", async () => {
    const sw = loadServiceWorker();
    sw.cacheStorage.set("arogyadrill-v1", new Map());
    sw.cacheStorage.set("arogyadrill-v2", new Map());
    sw.cacheStorage.set("arogyadrill-v3", new Map());

    let waited;
    sw.listeners.activate({ waitUntil(p) { waited = p; } });
    await waited;

    assert.equal(sw.wasClientsClaimCalled(), true);
    assert.deepEqual(Array.from(sw.cacheStorage.keys()), ["arogyadrill-v3"]);
  });

  it("fetch ignores non-GET and cross-origin requests", () => {
    const sw = loadServiceWorker();
    let responded = false;

    sw.listeners.fetch({
      request: { method: "POST", url: "https://arogyadrill.example/index.html" },
      respondWith() { responded = true; },
    });
    sw.listeners.fetch({
      request: { method: "GET", url: "https://other.example/index.html" },
      respondWith() { responded = true; },
    });

    assert.equal(responded, false);
  });

  it("fetch uses network-first when online and caches response, then falls back offline", async () => {
    const sw = loadServiceWorker();
    // Seed precache first
    let installP;
    sw.listeners.install({ waitUntil(p) { installP = p; } });
    await installP;

    // Online: returns network response and stores clone in cache
    const reqUrl = "https://arogyadrill.example/icon.svg";
    const netRes = { status: 200, body: "fresh-svg", clone() { return { status: 200, body: "fresh-svg-clone" }; } };
    sw.setFetch(async () => netRes);

    let resP;
    sw.listeners.fetch({
      request: { method: "GET", url: reqUrl },
      respondWith(p) { resP = p; },
    });
    assert.equal(await resP, netRes);
    assert.deepEqual(sw.cacheStorage.get("arogyadrill-v3").get(reqUrl), { status: 200, body: "fresh-svg-clone" });

    // Offline with cached hit: returns cached response
    sw.setFetch(async () => { throw new Error("offline"); });
    let offlineHitP;
    sw.listeners.fetch({
      request: { method: "GET", url: reqUrl },
      respondWith(p) { offlineHitP = p; },
    });
    assert.deepEqual(await offlineHitP, { status: 200, body: "fresh-svg-clone" });

    // Offline with uncached path: falls back to cached ./index.html
    let offlineFallbackP;
    sw.listeners.fetch({
      request: { method: "GET", url: "https://arogyadrill.example/unknown-route" },
      respondWith(p) { offlineFallbackP = p; },
    });
    assert.deepEqual(await offlineFallbackP, { url: "./index.html", status: 200, cached: true });
  });
});
