<script lang="ts">
  let { formal, ordinaryLabel, formalLabel, acknowledgement, onack }: {
    formal: boolean; ordinaryLabel: string; formalLabel: string; acknowledgement: string; onack: () => void;
  } = $props();
</script>
<p>{formal ? formalLabel : ordinaryLabel}</p>
<label><input type="checkbox" onchange={(event) => { if (event.currentTarget.checked) onack(); }} /> {acknowledgement}</label>
