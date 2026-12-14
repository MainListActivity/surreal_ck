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
  case "?home": mount((await import("../src/screens/HomeScreen.svelte")).default, { target }); break;
  case "?profile": mount((await import("../src/screens/ProfileScreen.svelte")).default, { target }); break;
  case "?editor": mount((await import("../src/features/editor/EditorToolbar.svelte")).default, { target }); break;
  case "?content": mount(ContentEntry, { target, props: { onopen: () => {} } }); break;
  case "?reader": mount(ContentReader, { target, props: { publicId: "a-v1", slug: "fixture", onback: () => {} } }); break;
  case "?console": mount(Console, { target }); break;
  case "?billing": mount(Billing, { target, props: { accountKey: "example" } }); break;
  case "?delivery": mount(Delivery, { target, props: { orderId: "example" } }); break;
  case "?settings": mount(Quota, { target, props: { slug: "example" } }); break;
}
