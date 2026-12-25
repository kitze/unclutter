import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { createCleaner } from "../lib/dom";
import { ANALYSIS_VERSION, POLICY_VERSION, mergeProfileRules, type Profile } from "../lib/model";

const doc = (html: string) => new JSDOM(html, { url: "http://example.com" }).window.document;

test("issue #11: createCleaner works in insecure contexts where crypto.randomUUID is undefined", () => {
  const originalCrypto = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  const realGetRandomValues = globalThis.crypto.getRandomValues.bind(globalThis.crypto);
  Object.defineProperty(globalThis, "crypto", {
    value: { getRandomValues: realGetRandomValues },
    configurable: true,
  });

  try {
    const d = doc('<main><div class="ad-banner">Buy now</div></main>');
    const cleaner = createCleaner(d);
    const hidden = cleaner.apply([{ selector: "div.ad-banner", category: "ad", enabled: true }]);
    assert.equal(hidden, 1);
    cleaner.restore();
  } finally {
    if (originalCrypto) {
      Object.defineProperty(globalThis, "crypto", originalCrypto);
    }
  }
});

test("issue #13: mergeProfileRules preserves new consent rules when profile is at 60-rule cap", () => {
  const before: Profile = {
    key: "https://example.com|v1|article",
    label: "Article",
    origin: "https://example.com",
    enabled: true,
    version: POLICY_VERSION,
    analysisVersion: ANALYSIS_VERSION,
    analyzedAt: 1,
    candidateCount: 60,
    rules: Array.from({ length: 60 }, (_, i) => ({
      selector: `div.ad-${i}`,
      category: "ad" as const,
      enabled: i !== 5,
    })),
  };

  const merged = mergeProfileRules(
    before,
    [{ selector: "div.cookie-banner", category: "cookie", enabled: true }],
    "consent",
  );
  assert.equal(merged.length, 60);
  assert.equal(
    merged.some((r) => r.selector === "div.cookie-banner"),
    true,
  );
  assert.equal(
    merged.some((r) => r.selector === "div.ad-5" && !r.enabled),
    true,
  );
});

test("issue #13: mergeProfileRules preserves disabled overrides when re-analysis emits 60 rules", () => {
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
      { selector: "div.keep-me-1", category: "promotion", enabled: false },
      { selector: "div.keep-me-2", category: "newsletter", enabled: false },
    ],
  };

  const evaluated = Array.from({ length: 60 }, (_, i) => ({
    selector: `div.new-ad-${i}`,
    category: "ad" as const,
    enabled: true,
  }));

  const merged = mergeProfileRules(before, evaluated, "new");
  assert.equal(merged.length, 60);
  assert.equal(
    merged.some((r) => r.selector === "div.keep-me-1" && !r.enabled),
    true,
  );
  assert.equal(
    merged.some((r) => r.selector === "div.keep-me-2" && !r.enabled),
    true,
  );
});
