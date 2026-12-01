<script lang="ts">
	import type { HTMLSelectAttributes } from "svelte/elements";
	import { cn, type WithElementRef } from "$lib/utils.js";

	let {
		ref = $bindable(null),
		value = $bindable(),
		class: className,
		children,
		...restProps
	}: WithElementRef<HTMLSelectAttributes> = $props();
</script>

<!--
  原生下拉：需要 bind:value、表单提交或移动端系统选择器时使用；
  外观与 Input / SelectMenu 一致（高度、圆角、描边、焦点环）。
-->
<select
	bind:this={ref}
	data-slot="native-select"
	class={cn(
		"border-input focus-visible:border-ring focus-visible:ring-ring/50 aria-invalid:border-destructive aria-invalid:ring-destructive/20 h-8 w-full min-w-0 cursor-pointer appearance-none rounded-lg border bg-card bg-[length:16px] bg-[right_8px_center] bg-no-repeat py-1 pr-8 pl-2.5 text-sm text-foreground outline-none transition-colors focus-visible:ring-3 aria-invalid:ring-3 disabled:cursor-not-allowed disabled:opacity-50",
		"bg-[url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%237a7161' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E\")]",
		className
	)}
	bind:value
	{...restProps}
>
	{@render children?.()}
</select>
