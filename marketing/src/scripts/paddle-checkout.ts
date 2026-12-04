import { checkoutCustomData, checkoutOffers } from "../checkout";
import { isRegionId } from "../regions/region";

interface PaddleV2 {
  Environment: { set(environment: "sandbox"): void };
  Initialize(options: { token: string; eventCallback: (event: { name: string }) => void }): void;
  Checkout: {
    open(options: {
      settings: { displayMode: "overlay" };
      items: { priceId: string; quantity: number }[];
      customData: ReturnType<typeof checkoutCustomData>;
    }): void;
  };
}

declare global {
  interface Window {
    Paddle?: PaddleV2;
  }
}

const checkoutError = "Checkout could not be opened. Please try again or request early access.";

function loadPaddle(token: string, onError: () => void): Promise<PaddleV2> {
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
        paddle.Environment.set("sandbox");
        paddle.Initialize({ token, eventCallback: (event) => {
          if (event.name === "checkout.error") onError();
        } });
        resolve(paddle);
      } catch {
        fail();
      }
    }, { once: true });
    document.head.append(script);
  });
}

export function wirePaddleCheckout() {
  const root = document.querySelector<HTMLElement>("[data-paddle-token]");
  const token = root?.dataset.paddleToken;
  if (!root || !token) return;

  const siteRegion = document.documentElement.dataset.siteRegion;
  const region = isRegionId(siteRegion) ? siteRegion : "intl";
  const panel = root.querySelector<HTMLElement>(`[data-checkout-region="${region}"]`);
  const consent = panel?.querySelector<HTMLInputElement>("[data-checkout-consent]");
  const status = panel?.querySelector<HTMLElement>("[data-checkout-status]");
  if (!panel || !consent || !status) return;

  const buttons = [...panel.querySelectorAll<HTMLButtonElement>("button[data-plan-code]")];
  let paddlePromise: Promise<PaddleV2> | undefined;
  let loading = false;
  const updateButtons = () => {
    for (const button of buttons) button.disabled = !consent.checked || loading;
  };
  const showError = () => { status.textContent = checkoutError; };
  consent.addEventListener("change", updateButtons);
  updateButtons();

  for (const button of buttons) {
    button.addEventListener("click", async () => {
      const { planCode, priceId } = button.dataset;
      const offer = checkoutOffers(region).find((item) => item.planCode === planCode);
      if (!consent.checked || loading || !offer || !priceId) return;

      loading = true;
      updateButtons();
      status.textContent = "";
      try {
        paddlePromise ??= loadPaddle(token, showError).catch((error: unknown) => {
          paddlePromise = undefined;
          throw error;
        });
        const paddle = await paddlePromise;
        if (!consent.checked) return;
        paddle.Checkout.open({
          settings: { displayMode: "overlay" },
          items: [{ priceId, quantity: offer.quantity }],
          customData: checkoutCustomData(region, offer.planCode),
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
