import {
  CLICK_TRACKING_MODES,
  ClickTrackingMode,
} from "isomorphic-lib/src/publications";

import { RecordValue } from "../publications/settingsShared";

export const clickModeLabels: Record<ClickTrackingMode, string> = {
  off: "Off",
  provider: "Provider click tracking (links rewritten by the sending provider)",
};

export function isClickMode(value: unknown): value is ClickTrackingMode {
  return CLICK_TRACKING_MODES.some((mode) => mode === value);
}

// effective mode
export function clickSettingSummary(
  defaults: RecordValue,
  override?: RecordValue,
): ClickTrackingMode | null {
  if (isClickMode(override?.mode)) return override.mode;
  return isClickMode(defaults.mode) ? defaults.mode : null;
}
