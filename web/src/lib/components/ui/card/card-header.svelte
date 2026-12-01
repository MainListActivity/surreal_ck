<script lang="ts">
	import type { HTMLAttributes } from "svelte/elements";
	import { cn, type WithElementRef } from "$lib/utils.js";

	let {
		ref = $bindable(null),
		class: className,
		children,
		...restProps
	}: WithElementRef<HTMLAttributes<HTMLElement>> = $props();
</script>

<header bind:this={ref} data-slot="card-header" class={cn("flex flex-wrap items-start justify-between gap-3", className)} {...restProps}>
	{@render children?.()}
</header>
