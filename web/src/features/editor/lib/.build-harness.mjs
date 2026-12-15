import 'svelte/internal/init-operations';
import 'svelte/internal/disclose-version';
import * as $ from 'svelte/internal/client';
import { watchFormDrafts } from "./.build-form-capture.mjs";

export default function Harness($$anchor, $$props) {
	$.push($$props, true);

	let draft = $.state($.proxy({}));
	let restoredState = $.state(false);

	watchFormDrafts({
		sheetId: () => $$props.sheetId,
		values: () => $.get(draft),
		restored: () => $.get(restoredState),
		pagePath: () => "/forms"
	});

	function type_(key, value) {
		$.set(draft, { ...$.get(draft), [key]: value }, true);
	}

	function setRestored(v) {
		$.set(restoredState, v, true);
	}

	var $$exports = { type_, setRestored };

	return $.pop($$exports);
}