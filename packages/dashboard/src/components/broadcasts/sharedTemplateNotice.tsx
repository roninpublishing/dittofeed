import { Alert, Button } from "@mui/material";
import { CompletionStatus } from "isomorphic-lib/src/types";
import { useMemo } from "react";

import { useAppStorePick } from "../../lib/appStore";
import { useBroadcastQuery } from "../../lib/useBroadcastQuery";
import { useMessageTemplateQuery } from "../../lib/useMessageTemplateQuery";
import { describeBroadcastError } from "./broadcastErrors";
import { sharedTemplateName } from "./startFrom";
import { useSeparateBroadcastTemplateMutation } from "./useDuplicateBroadcastMutation";

export default function SharedTemplateNotice({
  broadcastId,
  onSeparated,
}: {
  broadcastId: string;
  onSeparated: () => void;
}) {
  const { workspace } = useAppStorePick(["workspace"]);
  const { data: broadcast } = useBroadcastQuery(broadcastId);
  const { data: template } = useMessageTemplateQuery(
    broadcast?.messageTemplateId,
  );
  const separate = useSeparateBroadcastTemplateMutation(broadcastId);

  const name = useMemo(() => {
    if (!broadcast || workspace.type !== CompletionStatus.Successful) {
      return null;
    }
    return sharedTemplateName({
      broadcast,
      workspaceId: workspace.value.id,
      templateName: template?.name,
    });
  }, [broadcast, workspace, template?.name]);

  if (name === null) {
    return null;
  }
  return (
    <Alert
      severity={separate.isError ? "error" : "info"}
      sx={{ mt: 1 }}
      action={
        <Button
          color="inherit"
          size="small"
          disabled={separate.isPending}
          onClick={() =>
            separate.mutate(undefined, { onSuccess: () => onSeparated() })
          }
        >
          Make a separate copy
        </Button>
      }
    >
      {separate.isError
        ? describeBroadcastError(
            separate.error,
            "Could not make a separate copy",
          )
        : `Uses template ${name} (shared)`}
    </Alert>
  );
}
