<script lang="ts">
  import WorkspaceLanguagePicker from "../components/WorkspaceLanguagePicker.svelte";
  import { billingCatalog } from "../lib/i18n/billing";
  import { localeTag } from "../lib/i18n/locale";

  const copy = $derived($billingCatalog.messages.claim);
</script>

<main lang={localeTag($billingCatalog.language)}>
  <header>
    <a href="/">{copy.home}</a>
    <WorkspaceLanguagePicker />
  </header>
  <h1>{copy.title}</h1>
  <p>{copy.instructions}</p>
  <ul>
    <li>{copy.receipt}</li>
    <li>{copy.email}</li>
    <li>{copy.workspace}</li>
  </ul>
  <p>{copy.eta}</p>
</main>

<style>
  main { max-width: 42rem; margin-inline: auto; padding: 2rem 1.25rem; }
  header { display: flex; justify-content: space-between; align-items: center; gap: 1rem; }
  h1 { margin-block: 1.5rem 1rem; }
  p, li { line-height: 1.65; }
</style>
