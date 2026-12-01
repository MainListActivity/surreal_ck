<script lang="ts" module>
	import { tv, type VariantProps } from "tailwind-variants";

	export const badgeVariants = tv({
		base: "inline-flex w-fit shrink-0 items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-xs font-medium [&>svg]:size-3",
		variants: {
			variant: {
				neutral: "border-border bg-muted text-muted-foreground",
				primary: "border-transparent bg-primary text-primary-foreground",
				success: "border-transparent bg-success-bg text-success",
				warning: "border-transparent bg-warning-bg text-warning",
				destructive: "border-transparent bg-error-bg text-destructive",
				info: "border-transparent bg-info-bg text-info",
				outline: "border-border bg-transparent text-foreground",
			},
		},
		defaultVariants: { variant: "neutral" },
	});

	export type BadgeVariant = VariantProps<typeof badgeVariants>["variant"];
</script>

<script lang="ts">
	import type { HTMLAttributes } from "svelte/elements";
	import { cn, type WithElementRef } from "$lib/utils.js";

	let {
		ref = $bindable(null),
		class: className,
		variant = "neutral",
		children,
		...restProps
	}: WithElementRef<HTMLAttributes<HTMLSpanElement>> & { variant?: BadgeVariant } = $props();
</script>

<span bind:this={ref} data-slot="badge" class={cn(badgeVariants({ variant }), className)} {...restProps}>
	{@render children?.()}
</span>
