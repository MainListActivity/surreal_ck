<script lang="ts">
	import type { HTMLLabelAttributes } from "svelte/elements";
	import { cn, type WithElementRef } from "$lib/utils.js";

	let {
		ref = $bindable(null),
		class: className,
		children,
		...restProps
	}: WithElementRef<HTMLLabelAttributes> = $props();
</script>

<!-- 字段标签：标签文字在上、控件在下，间距统一。 -->
<label
	bind:this={ref}
	data-slot="label"
	class={cn("grid gap-1.5 text-sm font-medium text-foreground has-[:disabled]:opacity-70", className)}
	{...restProps}
>
	{@render children?.()}
</label>
