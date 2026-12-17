import { mount } from "svelte";
import QuotaOverview from "../src/components/quota/QuotaOverview.svelte";
import QuotaNotificationMenu from "../src/components/quota/QuotaNotificationMenu.svelte";
import BillingQuotaScreen from "../src/screens/BillingQuotaScreen.svelte";
import DeliveryWizardScreen from "../src/screens/DeliveryWizardScreen.svelte";

const target = document.querySelector("main")!;
switch (location.search) {
  case "?billing":
    mount(BillingQuotaScreen, { target, props: { accountKey: "example" } });
    break;
  case "?delivery":
    mount(DeliveryWizardScreen, { target, props: { orderId: "example" } });
    break;
  default:
    mount(QuotaNotificationMenu, { target, props: {} });
    mount(QuotaOverview, { target, props: { slug: "example" } });
}
target.dataset.mounted = "true";
