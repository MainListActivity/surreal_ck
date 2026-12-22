import { canContinueLegacyWorkspaceCheckout, checkoutCustomData, checkoutOffers, checkoutOverlaySettings, isHostedCheckoutOffer, readFixedCheckoutEntry, readWorkspaceCheckout, workspaceCheckoutReturnUrl } from "../checkout";
import { CHECKOUT_LINK_STATUS_PATH } from "@surreal-ck/shared/public-entry";
import { isRegionId } from "../regions/region";

type OverlaySettings = { displayMode: "overlay"; locale?: "zh-Hans" | "en"; allowLogout?: boolean; showAddDiscounts?: boolean; successUrl?: string };

type PaddleCheckoutEvent = { name: string; data?: { transaction_id?: unknown } };

interface PaddleV2 {
  Environment: { set(environment: "sandbox"): void };
  Initialize(options: {
    token: string; eventCallback: (event: PaddleCheckoutEvent) => void; checkout?: { settings: OverlaySettings };
  }): void;
  Checkout: {
    open(options: {
      settings: OverlaySettings;
      items: { priceId: string; quantity: number }[];
      customData: ReturnType<typeof checkoutCustomData> & { workspace_claim_token?: string };
      customer?: { id: string };
    } | { settings: OverlaySettings; transactionId: string }): void;
  };
}

declare global {
  interface Window {
    Paddle?: PaddleV2;
  }
}

const checkoutError = "Checkout could not be opened. Please try again or request early access.";

export function paymentCompleteMessage(language: string): string {
  return language.toLowerCase().startsWith("zh")
    ? "付款已完成，正在开通，通常很快完成。请回工作区设置查看开通状态。过一段时间仍未开通，请联系支持。不要重复付款。"
    : "Payment complete. Activation is in progress and usually completes soon. Return to workspace settings to check activation. If it still has not activated after some time, contact support. Do not pay again.";
}

function currentPaymentCompleteMessage(): string {
  return paymentCompleteMessage(document.documentElement.lang);
}

function loadPaddle(token: string, onEvent: (event: PaddleCheckoutEvent) => void, settings?: OverlaySettings): Promise<PaddleV2> {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://cdn.paddle.com/paddle/v2/paddle.js";
    script.async = true;
    const fail = () => {
      script.remove();
      reject(new Error(checkoutError));
    };
    script.addEventListener("error", fail, { once: true });
    script.addEventListener("load", () => {
      const paddle = window.Paddle;
      if (!paddle) {
        fail();
        return;
      }
      try {
        if (token.startsWith("test_")) paddle.Environment.set("sandbox");
        paddle.Initialize({ token, eventCallback: onEvent, checkout: settings && { settings } });
        resolve(paddle);
      } catch {
        fail();
      }
    }, { once: true });
    document.head.append(script);
  });
}

function wirePaymentLink(transactionId: string, returnContext?: { slug: string; reference: string }) {
  const panel = document.querySelector<HTMLElement>("[data-paddle-payment-link]");
  if (!panel) return;
  panel.hidden = false;
  const token = panel.dataset.paddlePaymentLink;
  const consent = panel.querySelector<HTMLInputElement>("input");
  const open = panel.querySelector<HTMLButtonElement>("button");
  const status = panel.querySelector<HTMLElement>("[data-payment-link-status]");
  if (!status) return;
  const chinese = document.documentElement.lang.toLowerCase().startsWith("zh");
  if (!token || !consent || !open) {
    status.textContent = chinese ? "暂时无法打开付款页面，请联系支持。" : "The payment page is unavailable. Please contact support.";
    return;
  }

  const settings = { displayMode: "overlay", locale: chinese ? "zh-Hans" : "en", allowLogout: false, ...(returnContext ? { showAddDiscounts: false } : {}) } as const;
  let paddle: PaddleV2 | undefined;
  let loading = false;
  let paid = false;
  let replaced = false;
  const update = () => { open.disabled = !consent.checked || loading || paid || replaced; };
  const showError = () => {
    status.textContent = chinese ? "无法打开付款页面，请稍后重试。" : "Could not open the payment page. Please try again shortly.";
  };
  async function showReplacementIfConfirmed() {
    if (paid || !returnContext) return false;
    try {
      const response = await fetch(new URL(CHECKOUT_LINK_STATUS_PATH, "https://l.maplayer.top"), {
        method: "POST", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
        signal: AbortSignal.timeout(2500),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ slug: returnContext.slug, reference: returnContext.reference, transactionId }),
      });
      if (!response.ok || (await response.json()).replaced !== true || paid) return false;
      replaced = true;
      status!.textContent = chinese
        ? "这笔订单已更换，请回到产品里打开最新的付款页。"
        : "This order has been replaced. Return to the app and open the latest payment page.";
      update();
      return true;
    } catch { return false; }
  }
  consent.addEventListener("change", update);
  open.addEventListener("click", async () => {
    if (open.disabled) return;
    loading = true;
    update();
    status.textContent = "";
    try {
      if (await showReplacementIfConfirmed()) return;
      if (paddle) {
        paddle.Checkout.open({ settings, transactionId });
      } else {
        // 首次初始化时 Paddle.js 自动打开 URL 中的 _ptxn。
        paddle = await loadPaddle(token, ({ name, data }) => {
          if (name === "checkout.error") {
            showError();
            void showReplacementIfConfirmed();
          }
          if (name === "checkout.completed") {
            paid = true;
            status.textContent = currentPaymentCompleteMessage();
            const link = document.querySelector<HTMLAnchorElement>("[data-workspace-checkout-return]");
            if (returnContext && link && data?.transaction_id === transactionId) {
              const href = workspaceCheckoutReturnUrl(returnContext.slug, returnContext.reference, transactionId);
              if (href) {
                link.href = href;
                link.textContent = document.documentElement.lang.startsWith("zh") ? "返回工作区账单" : "Return to workspace billing";
                link.hidden = false;
              }
            }
            update();
          }
        }, settings);
      }
    } catch {
      showError();
    } finally {
      loading = false;
      update();
    }
  });
  update();
}

export function wirePaddleCheckout() {
  const entry = readFixedCheckoutEntry(window.location.search, window.location.hash);
  const root = document.querySelector<HTMLElement>("[data-paddle-token]");
  // During a pre-cutover drain, let an already-issued unexpired old link continue as before.
  // This flag must be off before any fixed transaction can be issued.
  if (entry.kind === "retired" && canContinueLegacyWorkspaceCheckout(root?.dataset.workspaceLegacyGrace === "on",
    window.location.search, window.location.hash, Date.now())) {
    wireLegacyCheckout();
    return;
  }
  if (entry.kind !== "public") {
    if (root) root.hidden = true;
    if (entry.kind === "transaction") {
      // Keep the private checkout reference in this page closure, out of URLs exposed to payment JS.
      if (entry.returnContext) {
        window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
      }
      wirePaymentLink(entry.transactionId, entry.returnContext);
      return;
    }
    if (entry.kind === "retired") {
      // Strip the old token while retaining the denial if the visitor reloads.
      window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search + "#workspace_checkout=retired");
    }
    const status = document.querySelector<HTMLElement>("[data-workspace-checkout-status]");
    if (status) {
      status.hidden = false;
      status.textContent = document.documentElement.lang.startsWith("zh")
        ? "这条工作区付款链接已不可用。请回到原工作区账单重新选择套餐；如果已经付款，请不要再付。"
        : "This workspace payment link can no longer be used. Return to its billing page to select a plan. If you already paid, do not pay again.";
    }
    return;
  }

  const token = root?.dataset.paddleToken;
  if (!root || !token || root.dataset.paddleEnvironment === "production") return;
  const siteRegion = document.documentElement.dataset.siteRegion;
  const region = isRegionId(siteRegion) ? siteRegion : "intl";
  const panel = root.querySelector<HTMLElement>(`[data-checkout-region="${region}"]`);
  const consent = panel?.querySelector<HTMLInputElement>("[data-checkout-consent]");
  const status = panel?.querySelector<HTMLElement>("[data-checkout-status]");
  if (!panel || !consent || !status) return;

  const buttons = [...panel.querySelectorAll<HTMLButtonElement>("button[data-plan-code]")];
  let paddlePromise: Promise<PaddleV2> | undefined;
  let loading = false;
  const canCheckout = () => consent.checked;
  const updateButtons = () => { for (const button of buttons) button.disabled = !canCheckout() || loading; };
  const showError = () => { status.textContent = checkoutError; };
  const onEvent = ({ name }: PaddleCheckoutEvent) => {
    if (name === "checkout.error") showError();
  };
  consent.addEventListener("change", updateButtons);
  updateButtons();

  for (const button of buttons) {
    button.addEventListener("click", async () => {
      const { planCode, priceId } = button.dataset;
      const offer = checkoutOffers(region).find((item) => item.planCode === planCode);
      if (!offer || !priceId || button.disabled || !canCheckout()) return;

      loading = true;
      updateButtons();
      status.textContent = "";
      try {
        paddlePromise ??= loadPaddle(token, onEvent).catch((error: unknown) => {
          paddlePromise = undefined;
          throw error;
        });
        const paddle = await paddlePromise;
        if (!canCheckout()) return;
        const customData = checkoutCustomData(region, offer.planCode);
        paddle.Checkout.open({
          settings: checkoutOverlaySettings("public", offer.planCode, window.location.origin, navigator.language),
          items: [{ priceId, quantity: offer.quantity }],
          customData,
        });
      } catch {
        showError();
      } finally {
        loading = false;
        updateButtons();
      }
    });
  }
}

function wireLegacyCheckout() {
  const claim = readWorkspaceCheckout(window.location.hash, Date.now());
  if (claim.kind === "public") return;
  const workspaceStatus = document.querySelector<HTMLElement>("[data-workspace-checkout-status]");
  const showWorkspaceStatus = (message: string) => {
    if (!workspaceStatus) return;
    workspaceStatus.hidden = false;
    workspaceStatus.textContent = message;
  };
  // Never reload an old-link visit into a public new-order form.
  window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search + "#workspace_checkout=retired");

  const root = document.querySelector<HTMLElement>("[data-paddle-token]");
  const token = root?.dataset.paddleToken;
  const environment = root?.dataset.paddleEnvironment;
  if (claim.kind === "invalid") {
    if (root) root.hidden = true;
    showWorkspaceStatus("This workspace checkout link has expired or is invalid. Start again from workspace settings.");
    return;
  }
  if (claim.kind === "workspace" && (!root || !token || claim.environment !== environment)) {
    showWorkspaceStatus("Workspace checkout is unavailable. Return to workspace settings to try again later.");
    return;
  }
  if (!root || !token) return;

  const siteRegion = document.documentElement.dataset.siteRegion;
  const region = isRegionId(siteRegion) ? siteRegion : "intl";
  const panel = root.querySelector<HTMLElement>(`[data-checkout-region="${region}"]`);
  const consent = panel?.querySelector<HTMLInputElement>("[data-checkout-consent]");
  const status = panel?.querySelector<HTMLElement>("[data-checkout-status]");
  const seatControl = panel?.querySelector<HTMLElement>("[data-workspace-quantity]");
  const seats = seatControl?.querySelector("input");
  const workspaceCheckout = claim.kind === "workspace";
  if (workspaceCheckout) {
    for (const offer of root.querySelectorAll<HTMLElement>("[data-checkout-offer]:not([data-hosted-offer])")) {
      offer.hidden = true;
    }
    if (!panel?.querySelector("[data-hosted-offer] button") || !seatControl || !seats) {
      root.hidden = true;
      showWorkspaceStatus("Hosted checkout is unavailable for your selected region. Return to workspace settings to try again.");
      return;
    }
    seatControl.hidden = false;
    root.hidden = false;
    showWorkspaceStatus("This checkout links the purchase to the workspace you selected. Complete payment within 30 minutes of starting the upgrade.");
  }
  if (!panel || !consent || !status) return;

  const buttons = [...panel.querySelectorAll<HTMLButtonElement>("button[data-plan-code]")];
  let paddlePromise: Promise<PaddleV2> | undefined;
  let loading = false;
  let completed = false;
  const expired = () => claim.kind === "workspace" && Date.now() >= claim.expiresAt;
  const canCheckout = () => consent.checked && !completed && !expired()
    && (!workspaceCheckout || Boolean(seats?.validity.valid && Number.isInteger(seats.valueAsNumber)));
  const updateButtons = () => {
    for (const button of buttons) button.disabled = !canCheckout() || loading
      || (workspaceCheckout && !isHostedCheckoutOffer(button.dataset.planCode ?? ""));
    if (!completed && expired()) showWorkspaceStatus("This workspace checkout link has expired. Start again from workspace settings.");
  };
  const showError = () => { status.textContent = checkoutError; };
  const onEvent = ({ name, data }: PaddleCheckoutEvent) => {
    if (name === "checkout.error") showError();
    if (claim.kind === "workspace" && !completed && name === "checkout.completed") {
      completed = true;
      showWorkspaceStatus(currentPaymentCompleteMessage());
      const link = document.querySelector<HTMLAnchorElement>("[data-workspace-checkout-return]");
      const href = claim.returnContext && workspaceCheckoutReturnUrl(claim.returnContext.slug, claim.returnContext.reference, data?.transaction_id);
      if (link && href) {
        link.href = href;
        link.textContent = document.documentElement.lang.startsWith("zh") ? "返回工作区账单" : "Return to workspace billing";
        link.hidden = false;
      }
      updateButtons();
    }
  };
  consent.addEventListener("change", updateButtons);
  seats?.addEventListener("input", updateButtons);
  if (claim.kind === "workspace") window.setTimeout(updateButtons, Math.max(0, claim.expiresAt - Date.now()));
  updateButtons();

  for (const button of buttons) {
    button.addEventListener("click", async () => {
      const { planCode, priceId } = button.dataset;
      const offer = checkoutOffers(region).find((item) => item.planCode === planCode);
      if (!offer || !priceId || button.disabled || !canCheckout()) return;

      loading = true;
      updateButtons();
      status.textContent = "";
      try {
        paddlePromise ??= loadPaddle(token, onEvent).catch((error: unknown) => {
          paddlePromise = undefined;
          throw error;
        });
        const paddle = await paddlePromise;
        if (!canCheckout()) return;
        const customData = checkoutCustomData(region, offer.planCode);
        paddle.Checkout.open({
          settings: checkoutOverlaySettings(claim.kind, offer.planCode, window.location.origin, navigator.language),
          items: [{ priceId, quantity: workspaceCheckout && seats ? seats.valueAsNumber : offer.quantity }],
          customData: claim.kind === "workspace" ? { ...customData, workspace_claim_token: claim.token } : customData,
          ...(claim.kind === "workspace" ? { customer: { id: claim.customerId } } : {}),
        });
      } catch {
        showError();
      } finally {
        loading = false;
        updateButtons();
      }
    });
  }
}
