<script lang="ts" module>
	import { tv, type VariantProps } from "tailwind-variants";

	export const alertVariants = tv({
		base: "flex items-start gap-2.5 rounded-lg border px-3.5 py-2.5 text-sm leading-relaxed [&>svg]:mt-0.5 [&>svg]:size-4 [&>svg]:shrink-0",
		variants: {
			variant: {
				info: "border-info/25 bg-info-bg text-info",
				success: "border-success/25 bg-success-bg text-success",
				warning: "border-warning/25 bg-warning-bg text-warning",
				destructive: "border-destructive/25 bg-error-bg text-destructive",
				neutral: "border-border bg-muted text-muted-foreground",
			},
		},
		defaultVariants: { variant: "neutral" },
	});

	export type AlertVariant = VariantProps<typeof alertVariants>["variant"];
</script>

<script lang="ts">
	import type { HTMLAttributes } from "svelte/elements";
	import { cn, type WithElementRef } from "$lib/utils.js";

	let {
		ref = $bindable(null),
		class: className,
		variant = "neutral",
		role,
		children,
		...restProps
	}: WithElementRef<HTMLAttributes<HTMLDivElement>> & { variant?: AlertVariant } = $props();
</script>

<!-- 默认语义：错误用 alert，其余用 status；调用方可显式覆盖 role。 -->
<div
	bind:this={ref}
	data-slot="alert"
	role={role ?? (variant === "destructive" ? "alert" : "status")}
	class={cn(alertVariants({ variant }), className)}
	{...restProps}
>
	{@render children?.()}
</div>
