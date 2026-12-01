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

<section
	bind:this={ref}
	data-slot="card"
	class={cn("bg-card text-card-foreground grid gap-4 rounded-xl border p-5 shadow-[var(--shadow-xs)]", className)}
	{...restProps}
>
	{@render children?.()}
</section>
