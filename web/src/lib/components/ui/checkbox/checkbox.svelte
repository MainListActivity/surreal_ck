<script lang="ts">
	import type { HTMLInputAttributes } from "svelte/elements";
	import { cn, type WithElementRef } from "$lib/utils.js";

	let {
		ref = $bindable(null),
		checked = $bindable(false),
		class: className,
		...restProps
	}: WithElementRef<Omit<HTMLInputAttributes, "type">> = $props();
</script>

<!-- 原生复选框保留键盘与表单语义，只统一尺寸、主色和焦点环。 -->
<input
	bind:this={ref}
	type="checkbox"
	data-slot="checkbox"
	class={cn(
		"size-4 shrink-0 cursor-pointer rounded border-input accent-primary focus-visible:ring-3 focus-visible:ring-ring/40 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50",
		className
	)}
	bind:checked
	{...restProps}
/>
