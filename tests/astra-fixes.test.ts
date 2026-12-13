import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import {
  collectCandidates,
  createCleaner,
  observedAttributes,
  selectorAttributes,
} from "../lib/dom";
import { evaluate } from "../lib/jev";
import {
  ANALYSIS_VERSION,
  POLICY_VERSION,
  createBoundedScheduler,
  createKeyedLock,
  mergeProfileRules,
  type Profile,
  type Snapshot,
} from "../lib/model";

const doc = (html: string) => new JSDOM(html, { url: "https://example.com" }).window.document;

test("W7-UNCLUTTER-02: consent recheck merges new rules without dropping saved rules and keeps disabled overrides", () => {
  const before: Profile = {
    key: "https://example.com|v1|article",
    label: "Article",
    origin: "https://example.com",
    enabled: true,
    version: POLICY_VERSION,
    analysisVersion: ANALYSIS_VERSION,
    analyzedAt: 1,
    candidateCount: 2,
    rules: [
      { selector: "div.ad-slot", category: "ad", enabled: true },
      { selector: "div.newsletter-box", category: "newsletter", enabled: false },
    ],
  };

  const mergedConsent = mergeProfileRules(
    before,
    [{ selector: "div.cookie-banner", category: "cookie", enabled: true }],
    "consent",
  );
  assert.deepEqual(mergedConsent, [
    { selector: "div.ad-slot", category: "ad", enabled: true },
    { selector: "div.newsletter-box", category: "newsletter", enabled: false },
    { selector: "div.cookie-banner", category: "cookie", enabled: true },
  ]);

  // Ordinary reanalysis preserves disabled rules even when absent from the new evaluation
  const reanalyzed = mergeProfileRules(
    before,
    [{ selector: "div.ad-slot", category: "ad", enabled: true }],
    "new",
  );
  assert.deepEqual(reanalyzed, [
    { selector: "div.ad-slot", category: "ad", enabled: true },
    { selector: "div.newsletter-box", category: "newsletter", enabled: false },
  ]);
});

test("W7-UNCLUTTER-03: ambiguous generic selector does not hide unrelated sibling elements", () => {
  const d = doc(
    '<main><div class="card" aria-label="Advertisement">Sponsored promo</div><div class="card">Useful editorial content</div></main>',
  );
  const candidates = collectCandidates(d);
  assert.equal(
    candidates.some((c) => c.selector === "div.card"),
    false,
    "shared generic selector div.card must not be emitted when matching multiple elements",
  );
  const cleaner = createCleaner(d);
  cleaner.apply(candidates.map((c) => ({ selector: c.selector, category: "ad", enabled: true })));
  const editorial = d.querySelectorAll("div.card")[1] as HTMLElement;
  assert.notEqual(editorial.style.display, "none");
});

test("W7-UNCLUTTER-04: keyed lock serializes concurrent mutations on the same profile key", async () => {
  const withLock = createKeyedLock();
  const state = { a: false, b: false };
  const p1 = withLock("key-1", async () => {
    const snap = { ...state };
    await new Promise((r) => setTimeout(r, 20));
    state.a = true;
    state.b = snap.b;
  });
  const p2 = withLock("key-1", async () => {
    const snap = { ...state };
    await new Promise((r) => setTimeout(r, 5));
    state.a = snap.a;
    state.b = true;
  });
  await Promise.all([p1, p2]);
  assert.deepEqual(state, { a: true, b: true });
});

test("W7-UNCLUTTER-06: Laya evaluation aborts sibling workers immediately when JSON parsing fails", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  const abortedSignals: boolean[] = [];
  globalThis.fetch = (async (_input, init) => {
    const index = ++calls;
    const signal = init?.signal as AbortSignal;
    if (index === 1) {
      return new Response("not-valid-json", { status: 200 });
    }
    return await new Promise<Response>((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        abortedSignals.push(true);
        reject(new DOMException("Aborted", "AbortError"));
      });
    });
  }) as typeof fetch;

  try {
    const snapshot: Snapshot = {
      url: "https://example.com/article",
      context: {
        key: "https://example.com|v1|article",
        label: "Article",
        origin: "https://example.com",
        kind: "article",
      },
      candidates: Array.from({ length: 12 }, (_, i) => ({
        id: `e${i + 1}`,
        selector: `div#ad-${i + 1}`,
        tag: "div",
        signals: "ad",
        text: "Sponsored",
        position: "top",
        count: 1,
      })),
    };
    await assert.rejects(() => evaluate(snapshot, "", "laya", "http://localhost:8000"));
    assert.equal(calls, 4, "no additional requests started beyond initial 4 concurrent workers");
    assert.equal(abortedSignals.length, 3, "all 3 pending sibling workers received abort");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("W7-UNCLUTTER-08: bounded scheduler fires within maxWait even under continuous mutations", () => {
  let now = 0;
  let nextId = 1;
  const tasks = new Map<number, { at: number; fn: () => void }>();
  const timers = {
    setTimeout: (fn: () => void, ms: number) => {
      const id = nextId++;
      tasks.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout: (id: number | undefined) => {
      if (id !== undefined) tasks.delete(id);
    },
  };
  const advance = (ms: number) => {
    const target = now + ms;
    while (true) {
      let soonestId: number | null = null;
      let soonestAt = Infinity;
      for (const [id, task] of tasks) {
        if (task.at <= target && task.at < soonestAt) {
          soonestAt = task.at;
          soonestId = id;
        }
      }
      if (soonestId === null) break;
      const task = tasks.get(soonestId)!;
      tasks.delete(soonestId);
      now = task.at;
      task.fn();
    }
    now = target;
  };

  let runs = 0;
  const scheduler = createBoundedScheduler(
    () => {
      runs++;
    },
    180,
    1000,
    timers,
  );

  for (let i = 0; i < 25; i++) {
    scheduler.schedule();
    advance(100);
  }
  assert.ok(
    runs >= 2,
    `expected at least 2 bounded sync runs during 2500ms of mutations, got ${runs}`,
  );
  scheduler.cancel();
  assert.equal(tasks.size, 0, "cancel clears both debounce and maxWait timers");
});

test("W7-UNCLUTTER-09: observedAttributes covers all selectorAttributes including data-test and data-qa", () => {
  for (const attr of selectorAttributes) {
    assert.ok(observedAttributes.includes(attr), `observedAttributes must include ${attr}`);
  }
  assert.ok(observedAttributes.includes("data-test"));
  assert.ok(observedAttributes.includes("data-qa"));

  const d = doc('<div data-qa="promo-box">Promo</div>');
  const el = d.querySelector("div") as HTMLElement;
  const cleaner = createCleaner(d);
  cleaner.apply([{ selector: 'div[data-qa="promo-box"]', category: "promotion", enabled: true }]);
  assert.equal(el.style.display, "none");
  el.setAttribute("data-qa", "editorial-box");
  cleaner.apply([{ selector: 'div[data-qa="promo-box"]', category: "promotion", enabled: true }]);
  assert.notEqual(el.style.display, "none");
});
