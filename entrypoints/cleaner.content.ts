import { browser } from "wxt/browser";
import { collectCandidates, createCleaner, observedAttributes, uncoveredConsent } from "../lib/dom";
import { pageContext } from "../lib/page-context";
import {
  ANALYSIS_VERSION,
  createBoundedScheduler,
  unwrap,
  type PageState,
  type Profile,
  type Reply,
} from "../lib/model";

export default defineContentScript({
  matches: ["http://*/*", "https://*/*"],
  runAt: "document_idle",
  main(ctx) {
    if (
      !browser?.runtime?.onMessage ||
      typeof browser.runtime.onMessage.addListener !== "function" ||
      typeof browser.runtime.sendMessage !== "function"
    )
      return;
    const cleaner = createCleaner(document);
    let state: PageState = {
      context: pageContext(document, location.href),
      profile: null,
      enabled: true,
      hiddenCount: 0,
    };
    let revision = 0;
    let lastUrl = location.href;
    let autoTimer: number | undefined;
    let autoPendingKey: string | null = null;
    const autoRequested = new Set<string>();
    let autoEnabled = false;
    const requestAuto = () => {
      if (
        !autoEnabled ||
        !state.enabled ||
        document.visibilityState !== "visible" ||
        state.profile?.enabled === false ||
        (state.profile && state.profile.analysisVersion >= ANALYSIS_VERSION)
      )
        return;
      const key = state.context.key;
      if (autoRequested.has(key) || autoPendingKey === key) return;
      clearTimeout(autoTimer);
      autoPendingKey = key;
      // Let client-rendered banners/ads mount; DOM mutation never schedules
      // additional paid calls. The background also persists attempt deduplication.
      autoTimer = ctx.setTimeout(() => {
        autoPendingKey = null;
        if (
          ctx.isInvalid ||
          !autoEnabled ||
          !state.enabled ||
          document.visibilityState !== "visible" ||
          pageContext(document, location.href).key !== key
        )
          return;
        autoRequested.add(key);
        void browser?.runtime
          ?.sendMessage({ type: "visit", context: state.context })
          .catch(() => undefined);
      }, 1500);
    };
    const consentRequested = new Set<string>();
    let consentTimer: number | undefined;
    // A banner that mounts after the template was saved is visible despite the rules. Ask once
    // per page load; the background persists the attempt so it never repeats across loads.
    const requestConsentRecheck = () => {
      const key = state.context.key;
      if (
        !autoEnabled ||
        !state.enabled ||
        !state.profile?.enabled ||
        state.profile.analysisVersion < ANALYSIS_VERSION ||
        consentRequested.has(key) ||
        consentTimer !== undefined ||
        !uncoveredConsent(document)
      )
        return;
      consentTimer = ctx.setTimeout(() => {
        consentTimer = undefined;
        if (
          ctx.isInvalid ||
          document.visibilityState !== "visible" ||
          pageContext(document, location.href).key !== key ||
          !uncoveredConsent(document)
        )
          return;
        consentRequested.add(key);
        void browser?.runtime
          ?.sendMessage({ type: "visit", context: state.context, reason: "consent" })
          .catch(() => undefined);
      }, 1500);
    };
    const sync = async () => {
      const version = ++revision;
      const context = pageContext(document, location.href);
      if (context.key !== state.context.key || lastUrl !== location.href) {
        cleaner.restore();
        state.hiddenCount = 0;
      }
      lastUrl = location.href;
      if (typeof browser?.runtime?.sendMessage !== "function") {
        cleaner.restore();
        state.hiddenCount = 0;
        return state;
      }
      const result = unwrap(
        (await browser.runtime.sendMessage({
          type: "sync",
          context,
          hiddenCount: state.hiddenCount,
        })) as Reply<{ profile: Profile | null; enabled: boolean; autoEnabled: boolean }>,
      );
      if (version !== revision || ctx.isInvalid) return state;
      autoEnabled = result.autoEnabled;
      state = { context, ...result, hiddenCount: 0 };
      state.hiddenCount = cleaner.apply(
        state.enabled && state.profile?.enabled ? state.profile.rules : [],
      );
      // Update badge with actual match count, not count of stored selectors.
      await browser.runtime.sendMessage({ type: "sync", context, hiddenCount: state.hiddenCount });
      requestAuto();
      requestConsentRecheck();
      return state;
    };
    const safelySync = () =>
      void sync().catch(() => {
        cleaner.restore();
      });
    const { schedule, cancel: cancelScheduled } = createBoundedScheduler(safelySync, 180, 1000, {
      setTimeout: (fn, ms) => ctx.setTimeout(fn, ms),
      clearTimeout: (id) => clearTimeout(id),
    });
    const observer = new MutationObserver(schedule);
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: observedAttributes,
    });
    ctx.addEventListener(document, "visibilitychange", () => {
      if (document.visibilityState === "visible") safelySync();
    });
    ctx.addEventListener(window, "wxt:locationchange", () => {
      clearTimeout(autoTimer);
      clearTimeout(consentTimer);
      consentTimer = undefined;
      autoPendingKey = null;
      revision++;
      cleaner.restore();
      state.hiddenCount = 0;
      schedule();
    });
    const listener = (
      message: { type?: string },
      sender: { id?: string },
      sendResponse: (reply: Reply<unknown>) => void,
    ) => {
      if (!browser?.runtime?.id || sender.id !== browser.runtime.id) return;
      const respond = async () => {
        if (message.type === "refresh" || message.type === "state") return sync();
        if (message.type === "snapshot")
          return {
            context: pageContext(document, location.href),
            candidates: collectCandidates(document),
            url: location.href,
          };
        throw new Error("Unknown page request.");
      };
      void respond().then(
        (data) => sendResponse({ ok: true, data }),
        () => sendResponse({ ok: false, error: "Page connection unavailable. Refresh this tab." }),
      );
      return true;
    };
    browser.runtime.onMessage.addListener(listener);
    ctx.onInvalidated(() => {
      revision++;
      cancelScheduled();
      clearTimeout(autoTimer);
      clearTimeout(consentTimer);
      observer.disconnect();
      cleaner.restore();
      browser?.runtime?.onMessage?.removeListener(listener);
    });
    safelySync();
  },
});
