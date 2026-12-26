<script lang="ts">
  let { size = 42 }: { size?: number } = $props();
</script>
<svg width={size} height={size} viewBox="0 0 48 48" fill="none" aria-hidden="true" class="jiji">
  <path d="M5 22 6 6Q6 3 9 5L18 11Q24 9 30 11L39 5Q42 3 42 6L43 22C47 39 34 42 24 42S1 39 5 22Z" fill="#19191b"/>
  <g class="eyes" fill="#ffda39"><ellipse cx="15.5" cy="25" rx="5" ry="6"/><ellipse cx="32.5" cy="25" rx="5" ry="6"/><g fill="#17171a"><ellipse cx="16.5" cy="25" rx="1.9" ry="3.8"/><ellipse cx="31.5" cy="25" rx="1.9" ry="3.8"/></g></g>
  <path d="M22 31q2 3 4 0" stroke="white" stroke-width="1.5" stroke-linecap="round"/>
</svg>
