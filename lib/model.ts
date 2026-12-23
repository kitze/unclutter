import { z } from "zod";
import { isConfigured, type Provider } from "./providers";

export const POLICY_VERSION = 1;
export const ANALYSIS_VERSION = 2;
export const categories = [
  "keep",
  "ad",
  "promotion",
  "newsletter",
  "social",
  "cookie",
  "uncertain",
] as const;
export type Category = (typeof categories)[number];
export const ruleSchema = z.object({
  selector: z.string().min(1).max(400),
  category: z.enum(categories),
  enabled: z.boolean(),
});
export type Rule = z.infer<typeof ruleSchema>;
export const profileSchema = z.object({
  key: z.string(),
  label: z.string(),
  origin: z.string(),
  enabled: z.boolean(),
  version: z.number(),
  analysisVersion: z.number().default(1),
  analyzedAt: z.number(),
  candidateCount: z.number(),
  rules: z.array(ruleSchema).max(60),
});
export type Profile = z.infer<typeof profileSchema>;
export const contextSchema = z.object({
  key: z.string().max(200),
  label: z.string().max(200),
  origin: z.string().max(300),
  kind: z.enum(["home", "article", "product", "search", "listing", "page"]),
});
export type PageContext = z.infer<typeof contextSchema>;
export const candidateSchema = z.object({
  id: z.string().regex(/^e\d+$/),
  selector: z.string().min(1).max(400),
  tag: z.string().max(30),
  signals: z.string().max(300),
  text: z.string().max(450),
  position: z.string().max(30),
  count: z.number().int().min(1).max(20),
});
export type Candidate = z.infer<typeof candidateSchema>;
export const snapshotSchema = z.object({
  context: contextSchema,
  candidates: z.array(candidateSchema).max(60),
  url: z.string().max(4000),
});
export type Snapshot = z.infer<typeof snapshotSchema>;
export type PageState = {
  context: PageContext;
  profile: Profile | null;
  enabled: boolean;
  hiddenCount: number;
};
export type Settings = {
  enabled: boolean;
  apiKey: string;
  provider: Provider;
  endpoint: string;
  mode: "manual" | "auto";
};
export function shouldAutoAnalyze(
  settings: Settings,
  profile: Profile | null,
  attempted: boolean,
): boolean {
  return (
    settings.enabled &&
    settings.mode === "auto" &&
    isConfigured(settings) &&
    !attempted &&
    (!profile || (profile.enabled && profile.analysisVersion < ANALYSIS_VERSION))
  );
}
// A saved template can predate a consent banner that mounts late. Automatic mode re-analyzes
// such a template once per analysis version; the persisted attempt prevents repeats.
export function shouldRecheckConsent(
  settings: Settings,
  profile: Profile | null,
  attempted: boolean,
): boolean {
  return (
    settings.enabled &&
    settings.mode === "auto" &&
    isConfigured(settings) &&
    !attempted &&
    !!profile?.enabled
  );
}
export type Reply<T> = { ok: true; data: T } | { ok: false; error: string };
export function unwrap<T>(reply: Reply<T>): T {
  if (!reply.ok) throw new Error(reply.error);
  return reply.data;
}

export function hash(value: string): string {
  let result = 2166136261;
  for (let i = 0; i < value.length; i++) result = Math.imul(result ^ value.charCodeAt(i), 16777619);
  return (result >>> 0).toString(36);
}

/**
 * Merge newly evaluated rules with a previously saved profile:
 * - For consent rechecks, preserve all existing rules (including disabled choices) and append
 *   newly detected selectors without discarding unrelated rules.
 * - For ordinary re-analysis, preserve disabled choices on matching selectors and retain
 *   disabled rules absent from the new result so keep-visible overrides are not lost.
 */
const MAX_PROFILE_RULES = 60;

export function mergeProfileRules(
  before: Profile | null,
  evaluated: Rule[],
  reason: "new" | "consent",
): Rule[] {
  const previous = before?.rules ?? [];
  const disabledSelectors = new Set(previous.filter((r) => !r.enabled).map((r) => r.selector));
  if (reason === "consent") {
    const existing: Rule[] = previous.map((r) => ({ ...r }));
    const seen = new Set(existing.map((r) => r.selector));
    const added: Rule[] = [];
    for (const rule of evaluated) {
      if (seen.has(rule.selector)) continue;
      seen.add(rule.selector);
      added.push({
        ...rule,
        enabled: disabledSelectors.has(rule.selector) ? false : rule.enabled,
      });
    }
    const keptAdded = added.slice(0, MAX_PROFILE_RULES);
    const budget = MAX_PROFILE_RULES - keptAdded.length;
    if (existing.length <= budget) return [...existing, ...keptAdded];
    // Preserve disabled overrides when trimming existing rules to make room for new consent rules.
    const disabledCount = existing.filter((r) => !r.enabled).length;
    let enabledBudget = Math.max(0, budget - disabledCount);
    const keptExisting: Rule[] = [];
    for (const rule of existing) {
      if (keptExisting.length >= budget) break;
      if (!rule.enabled) {
        keptExisting.push(rule);
      } else if (enabledBudget > 0) {
        keptExisting.push(rule);
        enabledBudget--;
      }
    }
    return [...keptExisting, ...keptAdded];
  }
  const next: Rule[] = evaluated.map((rule) => ({
    ...rule,
    enabled: disabledSelectors.has(rule.selector) ? false : rule.enabled,
  }));
  const present = new Set(next.map((r) => r.selector));
  const preservedDisabled: Rule[] = [];
  for (const old of previous) {
    if (!old.enabled && !present.has(old.selector)) {
      present.add(old.selector);
      preservedDisabled.push({ ...old });
    }
  }
  const keptDisabled = preservedDisabled.slice(0, MAX_PROFILE_RULES);
  const keptNext = next.slice(0, MAX_PROFILE_RULES - keptDisabled.length);
  return [...keptNext, ...keptDisabled];
}

/**
 * Serialize async operations sharing the same key while allowing distinct keys to run concurrently.
 */
export function createKeyedLock() {
  const tails = new Map<string, Promise<unknown>>();
  return async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const prev = tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => gate);
    tails.set(key, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (tails.get(key) === tail) tails.delete(key);
    }
  };
}

/**
 * Trailing-edge debounce with a bounded maximum wait so continuous mutations cannot postpone sync indefinitely.
 */
export function createBoundedScheduler(
  run: () => void,
  debounceMs: number,
  maxWaitMs: number,
  timers: {
    setTimeout: (fn: () => void, ms: number) => number;
    clearTimeout: (id: number | undefined) => void;
  },
) {
  let debounceId: number | undefined;
  let maxWaitId: number | undefined;
  const cancel = () => {
    timers.clearTimeout(debounceId);
    timers.clearTimeout(maxWaitId);
    debounceId = undefined;
    maxWaitId = undefined;
  };
  const flush = () => {
    cancel();
    run();
  };
  const schedule = () => {
    timers.clearTimeout(debounceId);
    debounceId = timers.setTimeout(flush, debounceMs);
    if (maxWaitId === undefined) maxWaitId = timers.setTimeout(flush, maxWaitMs);
  };
  return { schedule, cancel };
}
