"use client";

import { useEffect } from "react";
import { usePathname } from "next/navigation";

type ValidatableControl = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

const hydratedSeenAt = new WeakMap<Element, number>();
const HYDRATION_SETTLE_MS = 220;

function hasCommittedReactProps(node: Element): boolean {
  for (const key of Object.keys(node)) {
    if (key.startsWith("__reactProps$")) {
      return true;
    }
  }
  return false;
}

function isStableHydratedNode(node: Element, now: number): boolean {
  const anchor = node.closest("form") ?? node;
  if (!hasCommittedReactProps(anchor) || !hasCommittedReactProps(node)) {
    return false;
  }
  const firstSeen = hydratedSeenAt.get(anchor);
  if (firstSeen === undefined) {
    hydratedSeenAt.set(anchor, now);
    return false;
  }
  return now - firstSeen >= HYDRATION_SETTLE_MS;
}

function isEligibleFormControl(node: Element): node is ValidatableControl {
  const tag = node.tagName.toLowerCase();
  if (tag === "select" || tag === "textarea") return true;
  if (tag === "input") {
    const type = ((node as HTMLInputElement).getAttribute("type") ?? "text").toLowerCase();
    // Preserve file-input static/runtime interaction manifest signature (no synthetic label mutation on file inputs).
    return type !== "hidden" && type !== "file" && type !== "submit" && type !== "button" && type !== "reset";
  }
  return false;
}

/**
 * Enhances hydrated DOM nodes inside <main id="main-content">.
 * Returns `true` if any unhydrated or still-settling SSR candidate was encountered so the caller
 * retries once React commits hydration (guaranteeing zero hydration mismatches even on cold dev compiles).
 */
function enhanceMainAccessibility(root: HTMLElement): boolean {
  const now = performance.now();
  let needsAnotherPass = false;

  // 1. Pair unlinked sibling <label> elements with their field control so CDP Accessibility Tree
  //    and screen readers (NVDA / Narrator) expose programmatic label names across all forms.
  const labels = root.querySelectorAll<HTMLLabelElement>("label:not([for])");
  let seq = 0;
  for (const label of labels) {
    if (label.querySelector("input, select, textarea")) continue;
    const parent = label.parentElement;
    if (!parent) continue;
    const candidateControls = Array.from(parent.children).filter(isEligibleFormControl);
    if (candidateControls.length !== 1) continue;
    const control = candidateControls[0]!;
    if (!isStableHydratedNode(label, now) || !isStableHydratedNode(control, now)) {
      needsAnotherPass = true;
      continue;
    }
    if (!control.id) {
      const nameSlug = (control.getAttribute("name") ?? "field").replace(/[^a-zA-Z0-9_-]/g, "-");
      seq += 1;
      control.id = `mas-field-${nameSlug}-${seq}`;
    }
    label.htmlFor = control.id;
  }

  // 2. Ensure inline server-rendered error banners expose role="alert" & aria-live="assertive".
  const errorBanners = root.querySelectorAll<HTMLElement>(
    'div.tint-neg.text-neg:not([role]), div.text-neg[class*="border-neg"]:not([role])',
  );
  let hasServerErrorAlert = root.querySelector('[role="alert"]') !== null;
  for (const banner of errorBanners) {
    if ((banner.textContent ?? "").trim().length === 0) continue;
    if (!isStableHydratedNode(banner, now)) {
      needsAnotherPass = true;
      continue;
    }
    banner.setAttribute("role", "alert");
    banner.setAttribute("aria-live", "assertive");
    banner.setAttribute("aria-atomic", "true");
    if (!banner.hasAttribute("tabindex")) {
      banner.setAttribute("tabindex", "-1");
    }
    hasServerErrorAlert = true;
  }

  // 3. When a form error summary/alert is present on the page, mark empty required controls aria-invalid="true".
  if (hasServerErrorAlert) {
    const requiredControls = root.querySelectorAll<ValidatableControl>(
      "form input[required], form select[required], form textarea[required]",
    );
    for (const ctrl of requiredControls) {
      if (!isStableHydratedNode(ctrl, now)) {
        needsAnotherPass = true;
        continue;
      }
      if (!ctrl.checkValidity()) {
        ctrl.setAttribute("aria-invalid", "true");
      }
    }
  }

  return needsAnotherPass;
}

export function A11yWorkspaceBridge() {
  const pathname = usePathname();

  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let retryCount = 0;

    const runEnhancePass = () => {
      if (disposed) return;
      const main = document.getElementById("main-content");
      if (!main) return;
      const needsRetry = enhanceMainAccessibility(main);
      if (needsRetry && retryCount < 100) {
        retryCount += 1;
        timer = setTimeout(runEnhancePass, 80);
      }
    };

    const schedulePass = (delayMs = 80) => {
      if (disposed) return;
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(runEnhancePass, delayMs);
    };

    schedulePass(80);

    const mainElForObserver = document.getElementById("main-content");
    const observer =
      mainElForObserver !== null
        ? new MutationObserver(() => {
            retryCount = 0;
            schedulePass(80);
          })
        : null;
    if (observer && mainElForObserver) {
      observer.observe(mainElForObserver, { childList: true, subtree: true });
    }

    const onSkipClick = (event: MouseEvent) => {
      const target =
        event.target instanceof Element
          ? event.target.closest('a.skip-to-main[href="#main-content"]')
          : null;
      if (!target) return;
      const mainEl = document.getElementById("main-content");
      if (!mainEl) return;
      event.preventDefault();
      if (window.location.hash !== "#main-content") {
        window.history.replaceState(null, "", "#main-content");
      }
      mainEl.focus();
    };

    const onInvalid = (event: Event) => {
      const target = event.target;
      if (target instanceof HTMLElement && isEligibleFormControl(target) && hasCommittedReactProps(target)) {
        target.setAttribute("aria-invalid", "true");
      }
    };

    const onInputOrChange = (event: Event) => {
      const target = event.target;
      if (target instanceof HTMLElement && isEligibleFormControl(target) && hasCommittedReactProps(target)) {
        if (target.checkValidity()) {
          target.removeAttribute("aria-invalid");
        } else if (target.hasAttribute("aria-invalid")) {
          target.setAttribute("aria-invalid", "true");
        }
      }
    };

    document.addEventListener("click", onSkipClick);
    document.addEventListener("invalid", onInvalid, true);
    document.addEventListener("input", onInputOrChange, true);
    document.addEventListener("change", onInputOrChange, true);

    return () => {
      disposed = true;
      if (timer !== null) clearTimeout(timer);
      observer?.disconnect();
      document.removeEventListener("click", onSkipClick);
      document.removeEventListener("invalid", onInvalid, true);
      document.removeEventListener("input", onInputOrChange, true);
      document.removeEventListener("change", onInputOrChange, true);
    };
  }, [pathname]);

  return null;
}
