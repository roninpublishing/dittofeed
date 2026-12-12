import { defaultEmailoContent, emptyEmailoContent } from "emailo";
import { defaultEmailBody } from "isomorphic-lib/src/email";
import { deepEquals } from "isomorphic-lib/src/equality";
import {
  EmailContentsType,
  EmailTemplateResource,
} from "isomorphic-lib/src/types";

export const MODE_SWITCH_CONFIRMATION =
  "Switching replaces the current email with a blank template.";

export function isUntouchedDefaultEmail(
  definition: EmailTemplateResource | null | undefined,
): boolean {
  if (!definition) {
    return true;
  }
  if (definition.previewText?.trim()) {
    return false;
  }
  if (definition.emailContentsType === EmailContentsType.LowCode) {
    return (
      deepEquals(definition.body, defaultEmailoContent) ||
      deepEquals(definition.body, emptyEmailoContent)
    );
  }
  return definition.body === defaultEmailBody;
}

export function shouldConfirmModeSwitch({
  definition,
  currentMode,
  nextMode,
}: {
  definition: EmailTemplateResource | null | undefined;
  currentMode: EmailContentsType | null;
  nextMode: EmailContentsType | null;
}): boolean {
  if (nextMode === null || nextMode === currentMode) {
    return false;
  }
  return !isUntouchedDefaultEmail(definition);
}
