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
import {
  HELD_MAILBOX_MAX_HOURS,
  HELD_MAILBOX_MIN_HOURS,
} from "isomorphic-lib/src/publications";
import { useState } from "react";

import { useAppStorePick } from "../../lib/appStore";
import {
  errorText,
  record,
  RecordValue,
  rows,
  text,
} from "../publications/settingsShared";
import {
  canManageHeldMailboxes,
  heldModeLabels,
  heldReasonLabel,
  heldSettingSummary,
  heldStatusLabel,
  heldWaitsForManualAction,
  isHeldMode,
  parseHeldHours,
} from "./heldMailboxState";
import { DataTable, date, EditorDialog } from "./infrastructureShared";

const pageSize = 25;
const inherit = "inherit";

function useCanManage(workspaceId: string): boolean {
  const { authMode, memberRoles } = useAppStorePick([
    "authMode",
    "memberRoles",
  ]);
  return canManageHeldMailboxes(authMode ?? "", memberRoles, workspaceId);
}

function useHeldSettings(apiBase: string, workspaceId: string) {
  return useQuery({
    queryKey: ["held-mailbox-settings", apiBase, workspaceId],
    staleTime: 15_000,
    queryFn: async ({ signal }) => {
      const response = await axios.get<{ data: unknown }>(
        `${apiBase}/api/publications/held-mailboxes/settings`,
        { params: { workspaceId }, signal },
      );
      return record(response.data.data);
    },
  });
}

export function HeldMailboxes({
  workspaceId,
  apiBase,
}: {
  workspaceId: string;
  apiBase: string;
}) {
  const canManage = useCanManage(workspaceId);
  const queryClient = useQueryClient();
  const [offset, setOffset] = useState(0);
  const [pending, setPending] = useState<{
    item: RecordValue;
    action: "release" | "suppress";
  } | null>(null);
  const held = useQuery({
    queryKey: ["held-mailboxes", apiBase, workspaceId, offset],
    staleTime: 15_000,
    queryFn: async ({ signal }) => {
      const response = await axios.get<{ data: unknown }>(
        `${apiBase}/api/publications/held-mailboxes`,
        { params: { workspaceId, limit: pageSize, offset }, signal },
      );
      return rows(response.data.data);
    },
  });
  const items = held.data ?? [];
  const defaults = useHeldSettings(apiBase, workspaceId).data ?? {};
  const refresh = async () => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: ["held-mailboxes", apiBase, workspaceId],
      }),
      queryClient.invalidateQueries({
        queryKey: ["publication-management", apiBase, workspaceId],
      }),
      queryClient.invalidateQueries({
        queryKey: ["publisher-history", apiBase, workspaceId],
      }),
    ]);
  };
  const columns = [
    { label: "Mailbox", render: (item: RecordValue) => text(item.mailbox) },
    {
      label: "Newsletter",
      render: (item: RecordValue) =>
        item.newsletterName ? text(item.newsletterName) : "Unmatched",
    },
    {
      label: "Reason",
      render: (item: RecordValue) => heldReasonLabel(item.reason),
    },
    {
      label: "Held since",
      render: (item: RecordValue) => date(item.heldSince),
    },
    {
      label: "Automatic handling",
      render: (item: RecordValue) => {
        const override = rows(defaults.newsletters).find(
          (entry) => entry.newsletterId === item.newsletterId,
        );
        return heldWaitsForManualAction(
          heldSettingSummary(defaults, override).mode,
          item.reason,
        )
          ? "Manual action"
          : "";
      },
    },
    {
      label: "Receipt status",
      render: (item: RecordValue) => heldStatusLabel(item.status),
    },
    ...(canManage
      ? [
          {
            label: "Actions",
            render: (item: RecordValue) => (
              <Stack direction="row" spacing={1}>
                <Button
                  size="small"
                  onClick={() => setPending({ item, action: "release" })}
                >
                  Release
                </Button>
                <Button
                  size="small"
                  color="error"
                  onClick={() => setPending({ item, action: "suppress" })}
                >
                  Suppress
                </Button>
              </Stack>
            ),
          },
        ]
      : []),
  ];
  return (
    <Stack spacing={1.5}>
      <Typography variant="h4">Held mailboxes</Typography>
      {held.isError && (
        <Alert
          severity="error"
          action={
            <Button color="inherit" onClick={() => void held.refetch()}>
              Retry
            </Button>
          }
        >
          {errorText(held.error)}
        </Alert>
      )}
      <DataTable
        label="Held mailboxes"
        columns={columns}
        data={items.map((item) => ({ ...item, id: item.receiptId }))}
      />
      <Stack direction="row" spacing={2} alignItems="center">
        <Button
          disabled={held.isFetching || offset === 0}
          onClick={() => setOffset(Math.max(0, offset - pageSize))}
        >
          Previous page
        </Button>
        <Button
          disabled={held.isFetching || items.length < pageSize}
          onClick={() => setOffset(offset + pageSize)}
        >
          Next page
        </Button>
      </Stack>
      {pending && (
        <EditorDialog
          title={
            pending.action === "release"
              ? "Release mailbox"
              : "Suppress mailbox"
          }
          action={pending.action === "release" ? "Release" : "Suppress"}
          confirmation={
            pending.action === "release"
              ? "Queued mail to this mailbox may go out."
              : "Queued mail to this mailbox will end."
          }
          onClose={() => setPending(null)}
          onSubmit={async () => {
            await axios.post(
              `${apiBase}/api/publications/held-mailboxes/${pending.action}`,
              { workspaceId, receiptId: pending.item.receiptId },
            );
            setPending(null);
            await refresh();
          }}
        >
          <Typography>{text(pending.item.mailbox)}</Typography>
        </EditorDialog>
      )}
    </Stack>
  );
}

export function HeldMailboxSettings({
  workspaceId,
  apiBase,
  newsletterId,
}: {
  workspaceId: string;
  apiBase: string;
  newsletterId?: string;
}) {
  const canManage = useCanManage(workspaceId);
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<{ mode: string; hours: string } | null>(
    null,
  );
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const settings = useHeldSettings(apiBase, workspaceId);
  const defaults = settings.data ?? {};
  const override = newsletterId
    ? rows(defaults.newsletters).find(
        (item) => item.newsletterId === newsletterId,
      )
    : undefined;
  const summary = heldSettingSummary(defaults);
  const stored: { mode: string; hours: string } = newsletterId
    ? {
        mode: isHeldMode(override?.mode) ? override.mode : inherit,
        hours:
          typeof override?.afterHours === "number"
            ? String(override.afterHours)
            : "",
      }
    : { mode: summary.mode, hours: String(summary.afterHours) };
  const current = draft ?? stored;
  const inheritedHours = String(summary.afterHours);
  const hours = current.hours.trim();
  const parsedHours = parseHeldHours(hours);
  const invalid = hours !== "" ? parsedHours === null : !newsletterId;
  const save = async () => {
    if (
      saving ||
      invalid ||
      (!isHeldMode(current.mode) && current.mode !== inherit)
    )
      return;
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      await axios.put(`${apiBase}/api/publications/held-mailboxes/settings`, {
        workspaceId,
        ...(newsletterId ? { newsletterId } : {}),
        mode: isHeldMode(current.mode) ? current.mode : null,
        afterHours: parsedHours,
      });
      await queryClient.invalidateQueries({
        queryKey: ["held-mailbox-settings", apiBase, workspaceId],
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
        <Typography variant="h4">Held mailbox handling</Typography>
        {settings.isError && (
          <Alert severity="error">{errorText(settings.error)}</Alert>
        )}
        <TextField
          select
          size="small"
          label="Mode"
          value={current.mode}
          disabled={!canManage || saving || settings.isPending}
          onChange={(event) => {
            setDraft({ ...current, mode: event.target.value });
            setSaved(false);
          }}
        >
          {newsletterId && <MenuItem value={inherit}>Inherit</MenuItem>}
          {Object.entries(heldModeLabels).map(([mode, label]) => (
            <MenuItem key={mode} value={mode}>
              {label}
            </MenuItem>
          ))}
        </TextField>
        <TextField
          size="small"
          label="After (hours)"
          value={current.hours}
          placeholder={newsletterId ? inheritedHours : undefined}
          disabled={!canManage || saving || settings.isPending}
          error={hours !== "" && parsedHours === null}
          helperText={
            hours !== "" && parsedHours === null
              ? `${HELD_MAILBOX_MIN_HOURS}-${HELD_MAILBOX_MAX_HOURS}`
              : undefined
          }
          onChange={(event) => {
            setDraft({ ...current, hours: event.target.value });
            setSaved(false);
          }}
          inputProps={{ inputMode: "numeric" }}
        />
        {error && <Alert severity="error">{error}</Alert>}
        {saved && <Alert severity="success">Saved.</Alert>}
        {canManage && (
          <Button
            type="submit"
            variant="contained"
            disabled={saving || invalid || settings.isPending}
            sx={{ alignSelf: "flex-start" }}
          >
            {saving ? "Saving…" : "Save"}
          </Button>
        )}
      </Stack>
    </Paper>
  );
}
