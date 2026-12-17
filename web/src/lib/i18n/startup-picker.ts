import { startupPickerEn } from "./startup-picker.en";
import { startupPickerZh } from "./startup-picker.zh";

// The approved sign-in picker is the same row view, but does not need the
// post-login account settings, trial, and billing message bundles or icons.
export const startupPickerCopy = {
  zh: startupPickerZh,
  en: startupPickerEn,
} as const;
