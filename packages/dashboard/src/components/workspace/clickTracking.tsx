import {
  Alert,
  Button,
  MenuItem,
  Paper,
  Stack,
  TextField,
  Typography,
} from "@mui/material";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import axios from "axios";
import { useState } from "react";

import { useAppStorePick } from "../../lib/appStore";
import { errorText, record, rows } from "../publications/settingsShared";
import {
  clickModeLabels,
  clickSettingSummary,
  isClickMode,
} from "./clickTrackingState";
import { canManageHeldMailboxes } from "./heldMailboxState";

const inherit = "inherit";

export function ClickTrackingSettings({
  workspaceId,
  apiBase,
  newsletterId,
}: {
  workspaceId: string;
  apiBase: string;
  newsletterId?: string;
}) {
  const { authMode, memberRoles } = useAppStorePick([
    "authMode",
    "memberRoles",
  ]);
  const canManage = canManageHeldMailboxes(
    authMode ?? "",
    memberRoles,
    workspaceId,
  );
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const settings = useQuery({
    queryKey: ["click-tracking-settings", apiBase, workspaceId],
    staleTime: 15_000,
    queryFn: async ({ signal }) => {
      const response = await axios.get<{ data: unknown }>(
        `${apiBase}/api/publications/click-tracking/settings`,
        { params: { workspaceId }, signal },
      );
      return record(response.data.data);
    },
  });
  const defaults = settings.data ?? {};
  const override = newsletterId
    ? rows(defaults.newsletters).find(
        (item) => item.newsletterId === newsletterId,
      )
    : undefined;
  const workspaceMode = clickSettingSummary(defaults);
  const stored = newsletterId
    ? isClickMode(override?.mode)
      ? override.mode
      : inherit
    : workspaceMode ?? "";
  const current = draft ?? stored;
  const valid = isClickMode(current) || (!!newsletterId && current === inherit);
  const legacy =
    settings.isSuccess &&
    clickSettingSummary(defaults, override) === null &&
    (!newsletterId || current === inherit);
  const save = async () => {
    if (saving || !valid) return;
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      await axios.put(`${apiBase}/api/publications/click-tracking/settings`, {
        workspaceId,
        ...(newsletterId ? { newsletterId } : {}),
        mode: isClickMode(current) ? current : null,
      });
      await queryClient.invalidateQueries({
        queryKey: ["click-tracking-settings", apiBase, workspaceId],
      });
      await queryClient.invalidateQueries({
        queryKey: ["publisher-history", apiBase, workspaceId],
      });
      setDraft(null);
      setSaved(true);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setSaving(false);
    }
  };
  return (
    <Paper
      component="form"
      variant="outlined"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
      sx={{ p: 2, borderRadius: 1, maxWidth: 560 }}
    >
      <Stack spacing={2}>
        <Typography variant="h4">Click tracking</Typography>
        {settings.isError && (
          <Alert severity="error">{errorText(settings.error)}</Alert>
        )}
        {legacy && (
          <Alert severity="warning">
            Click tracking currently follows each SendGrid account&apos;s own
            setting. Choose provider click tracking or Off for the workspace.
          </Alert>
        )}
        <TextField
          select
          size="small"
          label="Mode"
          value={current}
          disabled={!canManage || saving || settings.isPending}
          onChange={(event) => {
            setDraft(event.target.value);
            setSaved(false);
          }}
        >
          {newsletterId && <MenuItem value={inherit}>Inherit</MenuItem>}
          {Object.entries(clickModeLabels).map(([mode, label]) => (
            <MenuItem key={mode} value={mode}>
              {label}
            </MenuItem>
          ))}
        </TextField>
        {error && <Alert severity="error">{error}</Alert>}
        {saved && <Alert severity="success">Saved.</Alert>}
        {canManage && (
          <Button
            type="submit"
            variant="contained"
            disabled={saving || !valid || settings.isPending}
            sx={{ alignSelf: "flex-start" }}
          >
            {saving ? "Saving…" : "Save"}
          </Button>
        )}
      </Stack>
    </Paper>
  );
}
