import { checkoutCustomData, checkoutOffers, isHostedCheckoutOffer, readWorkspaceCheckout } from "../checkout";
import { isRegionId } from "../regions/region";

interface PaddleV2 {
  Environment: { set(environment: "sandbox"): void };
  Initialize(options: { token: string; eventCallback: (event: { name: string }) => void }): void;
  Checkout: {
    open(options: {
      settings: { displayMode: "overlay"; allowLogout?: boolean };
      items: { priceId: string; quantity: number }[];
      customData: ReturnType<typeof checkoutCustomData> & { workspace_claim_token?: string };
      customer?: { id: string };
    }): void;
  };
}

declare global {
  interface Window {
    Paddle?: PaddleV2;
  }
}

const checkoutError = "Checkout could not be opened. Please try again or request early access.";

function loadPaddle(token: string, sandbox: boolean, onEvent: (name: string) => void): Promise<PaddleV2> {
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
        if (sandbox) paddle.Environment.set("sandbox");
        paddle.Initialize({ token, eventCallback: (event) => onEvent(event.name) });
        resolve(paddle);
      } catch {
        fail();
      }
    }, { once: true });
    document.head.append(script);
  });
}

export function wirePaddleCheckout() {
  const claim = readWorkspaceCheckout(window.location.hash, Date.now());
  const workspaceStatus = document.querySelector<HTMLElement>("[data-workspace-checkout-status]");
  const showWorkspaceStatus = (message: string) => {
    if (!workspaceStatus) return;
    workspaceStatus.hidden = false;
    workspaceStatus.textContent = message;
  };
  if (claim.kind !== "public") {
    // 片段不发送到服务端，读取后立即从地址栏和当前历史记录移除。
    window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
  }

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
  if (environment === "production" && claim.kind === "public") return;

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
  const onEvent = (name: string) => {
    if (name === "checkout.error") showError();
    if (workspaceCheckout && name === "checkout.completed") {
      completed = true;
      showWorkspaceStatus("Payment complete. Return to workspace settings to check activation.");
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
        paddlePromise ??= loadPaddle(token, environment === "sandbox", onEvent).catch((error: unknown) => {
          paddlePromise = undefined;
          throw error;
        });
        const paddle = await paddlePromise;
        if (!canCheckout()) return;
        const customData = checkoutCustomData(region, offer.planCode);
        paddle.Checkout.open({
          settings: { displayMode: "overlay", ...(workspaceCheckout ? { allowLogout: false } : {}) },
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
