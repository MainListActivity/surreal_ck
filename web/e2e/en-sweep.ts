import "../src/app.css";
import { mount } from "svelte";
import ContentEntry from "../src/screens/ContentEntryScreen.svelte";
import ContentReader from "../src/screens/ContentReaderScreen.svelte";
import Console from "../src/screens/AdminConsoleScreen.svelte";
import Billing from "../src/screens/BillingQuotaScreen.svelte";
import Delivery from "../src/screens/DeliveryWizardScreen.svelte";
import Quota from "../src/components/quota/QuotaOverview.svelte";

const target = document.getElementById("screen")!;
switch (location.search) {
  case "?trial-expiry": {
    const role = location.hash.slice(1);
    mount((await import("../src/components/quota/TrialExpiryReminder.svelte")).default, {
      target, props: { slug: "example", database: "ws_example", subject: role, admin: role !== "participant" },
    });
    const below = document.createElement("main");
    below.textContent = "Synthetic workspace content";
    target.append(below);
    break;
  }
  case "?shared-usage": mount((await import("../src/screens/WorkspaceBillingScreen.svelte")).default, {
    target, props: { slug: "example", workspaceName: "Example", canManage: location.hash !== "#participant" },
  }); break;
  case "?checkout": mount((await import("../src/screens/WorkspaceSettingsScreen.svelte")).default, { target }); break;
  case "?home": mount((await import("../src/screens/HomeScreen.svelte")).default, { target }); break;
  case "?profile": mount((await import("../src/screens/ProfileScreen.svelte")).default, { target }); break;
  case "?editor": mount((await import("../src/features/editor/EditorToolbar.svelte")).default, { target }); break;
  case "?content": mount(ContentEntry, { target, props: { onopen: () => {} } }); break;
  case "?discover": {
    history.replaceState({}, "", "/discover");
    mount((await import("../src/App.svelte")).default, { target });
    break;
  }
  case "?reader": mount(ContentReader, { target, props: { publicId: "a-v1", slug: "fixture", onback: () => {} } }); break;
  case "?console": mount(Console, { target }); break;
  case "?billing": mount(Billing, { target, props: { accountKey: "example" } }); break;
  case "?delivery": mount(Delivery, { target, props: { orderId: "example" } }); break;
  case "?settings": mount(Quota, { target, props: { slug: "example" } }); break;
}

if (location.search === "?quota-toast") {
  const { apiNotice, notifyQuota } = await import("../src/lib/quota/rejection");
  const { setPageLocale } = await import("../src/lib/i18n/locale");
  mount((await import("../src/components/quota/QuotaToast.svelte")).default, { target });
  for (const action of ["permission-denied", "quota-fields-exceeded", "zh", "en"] as const) {
    const button = document.createElement("button");
    button.textContent = action;
    button.onclick = () => {
      if (action === "zh" || action === "en") setPageLocale(action);
      else notifyQuota(apiNotice({ error: { code: action, details: { current: 24, limit: 24 } } }));
    };
    target.append(button);
  }
}
