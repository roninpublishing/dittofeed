import {
  Alert,
  Box,
  Button,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Paper,
  Stack,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Typography,
} from "@mui/material";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import axios from "axios";
import { ReactNode, useCallback, useEffect, useRef, useState } from "react";

import { errorText, RecordValue, text } from "../publications/settingsShared";
import { date } from "./infrastructureShared";
import {
  actionErrorMessage,
  buildChanges,
  canConfirmSettingsPlan,
  canConfirmWebhookPlan,
  ChangeDraft,
  draftValue,
  editGate,
  errorMessageFor,
  failedPreconditions,
  groupErrorLabel,
  groupLabel,
  groupRows,
  isPlanStale,
  modeLabel,
  parseProviderSettings,
  parsePublisherSettings,
  parseSettingsPlan,
  parseWebhookPlan,
  permissionAction,
  planDialogActions,
  planRows,
  ProviderSettingChangeBody,
  ProviderSettingsPlanBody,
  ProviderSettingsView,
  providerWritesAction,
  providerWritesConfirmation,
  providerWritesStateLabel,
  riskLabel,
  scopeLabel,
  scopeStateLabel,
  syncLabel,
  toggleDraft,
  warningLabel,
  WebhookMode,
  webhookModeAction,
  webhookPlanSummary,
} from "./providerSettingsState";

// confirmation dialog
function ConfirmDialog<T>({
  title,
  action = "Confirm",
  load,
  apply,
  canConfirm,
  onClose,
  children,
}: {
  title: string;
  action?: string;
  load: () => Promise<T>;
  apply: (plan: T) => Promise<void>;
  canConfirm: (plan: T) => boolean;
  onClose: () => void;
  children: (plan: T) => ReactNode;
}) {
  const loadRef = useRef(load);
  loadRef.current = load;
  const [plan, setPlan] = useState<{ value: T } | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const replan = useCallback(async () => {
    setLoading(true);
    setError(null);
    setStale(false);
    setPlan(null);
    try {
      setPlan({ value: await loadRef.current() });
    } catch (failure) {
      setError(actionErrorMessage(failure));
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    void replan();
  }, [replan]);
  const confirm = async () => {
    if (!plan) return;
    setBusy(true);
    setError(null);
    try {
      await apply(plan.value);
    } catch (failure) {
      setError(actionErrorMessage(failure));
      setStale(isPlanStale(failure));
      setBusy(false);
    }
  };
  const actions = planDialogActions({
    hasPlan: plan !== null,
    confirmable: plan !== null && canConfirm(plan.value),
    loading,
    busy,
    stale,
    failed: error !== null,
  });
  return (
    <Dialog
      open
      fullWidth
      maxWidth="sm"
      aria-labelledby="provider-settings-dialog-title"
      onClose={busy ? undefined : onClose}
    >
      <DialogTitle id="provider-settings-dialog-title">{title}</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 1 }}>
          {loading && <Typography>Loading</Typography>}
          {plan && children(plan.value)}
          {error && <Alert severity="error">{error}</Alert>}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button color="inherit" disabled={busy} onClick={onClose}>
          Cancel
        </Button>
        {actions.replan && (
          <Button
            disabled={actions.replanDisabled}
            onClick={() => void replan()}
          >
            {actions.replan}
          </Button>
        )}
        <Button
          variant="contained"
          disabled={actions.confirmDisabled}
          onClick={() => void confirm()}
        >
          {busy ? "Saving…" : action}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

// dialogs
type Dialogs =
  | { kind: "plan"; changes: ProviderSettingChangeBody[] }
  | { kind: "writes"; next: boolean }
  | { kind: "mode"; mode: WebhookMode };

const settingsKey = "workspace-provider-settings";

// tab
export default function ProviderSettings({
  workspaceId,
  apiBase,
  account,
  onComplete,
}: {
  workspaceId: string;
  apiBase: string;
  account: RecordValue;
  onComplete: () => Promise<void>;
}) {
  const accountId = text(account.id);
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<ChangeDraft>({});
  const [dialog, setDialog] = useState<Dialogs | null>(null);
  const settings = useQuery({
    queryKey: [settingsKey, apiBase, workspaceId, accountId],
    enabled: Boolean(workspaceId),
    staleTime: 15_000,
    queryFn: async ({ signal }) => {
      const response = await axios.get<{ data: unknown }>(
        `${apiBase}/api/publications/infrastructure/accounts/settings`,
        { params: { workspaceId, accountId }, signal },
      );
      return parseProviderSettings(response.data.data);
    },
  });
  const view: ProviderSettingsView | undefined = settings.data;
  const refresh = async () => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: [settingsKey, apiBase, workspaceId],
      }),
      queryClient.invalidateQueries({
        queryKey: ["workspace-fleet", apiBase, workspaceId],
      }),
      onComplete(),
    ]);
  };
  const base = `${apiBase}/api/publications/infrastructure/accounts`;
  const gate = view ? editGate(view.access) : null;
  const changes = view ? buildChanges(view, draft) : [];
  const writes = view ? providerWritesAction(view.access) : null;
  const mode = view ? webhookModeAction(view.access) : null;
  const sync = view?.access.webhookSync ?? null;
  const planBody = (items: ProviderSettingChangeBody[]) => {
    const body: ProviderSettingsPlanBody = {
      workspaceId,
      accountId,
      changes: items,
    };
    return body;
  };
  return (
    <Stack spacing={2}>
      <Stack
        direction="row"
        spacing={1}
        useFlexGap
        flexWrap="wrap"
        alignItems="center"
      >
        <Typography variant="h6">Provider settings</Typography>
        <Box sx={{ flexGrow: 1 }} />
        {gate && (
          <Typography variant="caption" color="text.secondary">
            {gate}
          </Typography>
        )}
        {editing ? (
          <>
            <Button
              color="inherit"
              onClick={() => {
                setEditing(false);
                setDraft({});
              }}
            >
              Cancel
            </Button>
            <Button
              variant="contained"
              disabled={changes.length === 0}
              onClick={() => setDialog({ kind: "plan", changes })}
            >
              Review
            </Button>
          </>
        ) : (
          <Button
            disabled={!view || gate !== null}
            onClick={() => setEditing(true)}
          >
            Edit
          </Button>
        )}
      </Stack>
      {settings.isError && (
        <Alert
          severity="warning"
          action={
            <Button color="inherit" onClick={() => void settings.refetch()}>
              Retry
            </Button>
          }
        >
          Provider settings unavailable: {errorText(settings.error)}
        </Alert>
      )}
      {settings.isPending && <Typography>Loading</Typography>}
      {view && writes && mode && (
        <>
          <TableContainer sx={{ maxWidth: "100%", overflowX: "auto" }}>
            <Table size="small" aria-label="Provider access">
              <TableBody>
                <TableRow>
                  <TableCell component="th" scope="row">
                    Provider changes
                  </TableCell>
                  <TableCell>{providerWritesStateLabel(view.access)}</TableCell>
                  <TableCell>
                    <Stack direction="row" spacing={1} alignItems="center">
                      <Button
                        size="small"
                        disabled={writes.disabledLabel !== null}
                        onClick={() =>
                          setDialog({ kind: "writes", next: writes.next })
                        }
                      >
                        {writes.label}
                      </Button>
                      {writes.disabledLabel && (
                        <Typography variant="caption" color="text.secondary">
                          {writes.disabledLabel}
                        </Typography>
                      )}
                    </Stack>
                  </TableCell>
                </TableRow>
                <TableRow>
                  <TableCell component="th" scope="row">
                    Webhook mode
                  </TableCell>
                  <TableCell>{modeLabel(view.access.webhookMode)}</TableCell>
                  <TableCell>
                    <Stack direction="row" spacing={1} alignItems="center">
                      <Button
                        size="small"
                        disabled={mode.disabledLabel !== null}
                        onClick={() =>
                          setDialog({ kind: "mode", mode: mode.next })
                        }
                      >
                        {mode.label}
                      </Button>
                      {mode.disabledLabel && (
                        <Typography variant="caption" color="text.secondary">
                          {mode.disabledLabel}
                        </Typography>
                      )}
                    </Stack>
                  </TableCell>
                </TableRow>
                {sync && (
                  <TableRow>
                    <TableCell component="th" scope="row">
                      Last sync
                    </TableCell>
                    <TableCell>
                      <Stack direction="row" spacing={1} alignItems="center">
                        <Chip
                          size="small"
                          color={sync.state === "ok" ? "success" : "error"}
                          label={syncLabel(sync)}
                        />
                        {sync.at && (
                          <Typography variant="caption" color="text.secondary">
                            {date(sync.at)}
                          </Typography>
                        )}
                      </Stack>
                    </TableCell>
                    <TableCell>
                      {sync.state === "failed" &&
                        view.access.webhookMode === "automatic" && (
                          <Button
                            size="small"
                            color="warning"
                            disabled={!view.access.canChange}
                            onClick={() =>
                              setDialog({ kind: "mode", mode: "manual" })
                            }
                          >
                            Return to manual
                          </Button>
                        )}
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </TableContainer>
          {(view.webhooks.scopes.length > 0 || view.webhooks.error) && (
            <Stack spacing={1}>
              <Typography variant="subtitle2">Webhooks</Typography>
              {view.webhooks.error && (
                <Typography variant="body2" color="text.secondary">
                  {groupErrorLabel(view.webhooks.error)}
                </Typography>
              )}
              {view.webhooks.scopes.length > 0 && (
                <TableContainer sx={{ maxWidth: "100%", overflowX: "auto" }}>
                  <Table size="small" aria-label="Webhook scopes">
                    <TableHead>
                      <TableRow>
                        <TableCell>Scope</TableCell>
                        <TableCell>State</TableCell>
                        <TableCell>Flags</TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {view.webhooks.scopes.map((scope) => (
                        <TableRow key={scope.scope}>
                          <TableCell component="th" scope="row">
                            {scopeLabel(scope.scope)}
                          </TableCell>
                          <TableCell>{scopeStateLabel(scope.state)}</TableCell>
                          <TableCell>
                            <Stack direction="row" spacing={0.5}>
                              {scope.managed && (
                                <Chip size="small" label="Managed" />
                              )}
                              {scope.legacyReceiver && (
                                <Chip
                                  size="small"
                                  color="warning"
                                  label="Legacy receiver"
                                />
                              )}
                            </Stack>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </TableContainer>
              )}
            </Stack>
          )}
          {view.groups.map((group) => (
            <Stack key={group.key} spacing={1}>
              <Stack
                direction="row"
                spacing={1}
                useFlexGap
                flexWrap="wrap"
                alignItems="center"
              >
                <Typography variant="subtitle2">
                  {groupLabel(group.key)}
                </Typography>
                {group.risk && (
                  <Chip
                    size="small"
                    variant="outlined"
                    label={riskLabel(group.risk)}
                  />
                )}
                {group.warnings.map((warning) => (
                  <Chip
                    key={warning}
                    size="small"
                    variant="outlined"
                    color="warning"
                    label={warningLabel(warning)}
                  />
                ))}
              </Stack>
              {group.error ? (
                <Typography variant="body2" color="text.secondary">
                  {groupErrorLabel(group.error)}
                </Typography>
              ) : (
                <TableContainer sx={{ maxWidth: "100%", overflowX: "auto" }}>
                  <Table
                    size="small"
                    aria-label={groupLabel(group.key)}
                    sx={{ minWidth: 420 }}
                  >
                    <TableHead>
                      <TableRow>
                        <TableCell>Item</TableCell>
                        <TableCell>Field</TableCell>
                        <TableCell>Value</TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {groupRows(group).map((row) => (
                        <TableRow key={row.id}>
                          <TableCell component="th" scope="row">
                            <Stack
                              direction="row"
                              spacing={1}
                              alignItems="center"
                            >
                              <span>{row.itemLabel}</span>
                              {row.managed && (
                                <Chip size="small" label="Managed" />
                              )}
                            </Stack>
                          </TableCell>
                          <TableCell>{row.fieldLabel}</TableCell>
                          <TableCell>
                            {editing && row.writable ? (
                              <Switch
                                size="small"
                                checked={
                                  draftValue(
                                    draft,
                                    group.key,
                                    row.item,
                                    row.field,
                                    row.value,
                                  ) === true
                                }
                                inputProps={{
                                  "aria-label": `${row.itemLabel} ${row.fieldLabel}`,
                                }}
                                onChange={(event) =>
                                  setDraft(
                                    toggleDraft(
                                      draft,
                                      view,
                                      group.key,
                                      row.item,
                                      row.field,
                                      event.target.checked,
                                    ),
                                  )
                                }
                              />
                            ) : (
                              row.display
                            )}
                          </TableCell>
                        </TableRow>
                      ))}
                      {!group.items.length && (
                        <TableRow>
                          <TableCell colSpan={3}>No records</TableCell>
                        </TableRow>
                      )}
                    </TableBody>
                  </Table>
                </TableContainer>
              )}
            </Stack>
          ))}
        </>
      )}
      {dialog?.kind === "plan" && (
        <ConfirmDialog
          title="Review provider changes"
          load={async () => {
            const response = await axios.post<{ data: unknown }>(
              `${base}/settings/plan`,
              planBody(dialog.changes),
            );
            return parseSettingsPlan(response.data.data);
          }}
          apply={async (plan) => {
            await axios.put(`${base}/settings`, {
              ...planBody(dialog.changes),
              confirm: true,
              planHash: plan.planHash,
            });
            setDialog(null);
            setEditing(false);
            setDraft({});
            await refresh();
          }}
          canConfirm={canConfirmSettingsPlan}
          onClose={() => setDialog(null)}
        >
          {(plan) => (
            <>
              {plan.mutations.length === 0 ? (
                <Typography>No changes</Typography>
              ) : (
                <Table size="small" aria-label="Planned changes">
                  <TableBody>
                    {planRows(plan).map((row) => (
                      <TableRow key={row.id}>
                        <TableCell component="th" scope="row">
                          {row.label}
                        </TableCell>
                        <TableCell>{row.change}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
              {plan.warnings.length > 0 && (
                <Stack direction="row" spacing={1} useFlexGap flexWrap="wrap">
                  {plan.warnings.map((warning) => (
                    <Chip
                      key={warning}
                      size="small"
                      variant="outlined"
                      color="warning"
                      label={warningLabel(warning)}
                    />
                  ))}
                </Stack>
              )}
              {!plan.providerWrites && (
                <Alert severity="warning">
                  {errorMessageFor("provider_writes_disabled", "")}
                </Alert>
              )}
            </>
          )}
        </ConfirmDialog>
      )}
      {dialog?.kind === "writes" && (
        <ConfirmDialog
          title={
            dialog.next ? "Enable provider changes" : "Disable provider changes"
          }
          load={async () => true}
          apply={async () => {
            await axios.put(`${base}/provider-writes`, {
              workspaceId,
              accountId,
              enabled: dialog.next,
              confirm: true,
            });
            setDialog(null);
            await refresh();
          }}
          canConfirm={() => true}
          onClose={() => setDialog(null)}
        >
          {() => (
            <Alert severity="warning">
              {providerWritesConfirmation(dialog.next)}
            </Alert>
          )}
        </ConfirmDialog>
      )}
      {dialog?.kind === "mode" && (
        <ConfirmDialog
          title={
            dialog.mode === "automatic"
              ? "Switch to automatic"
              : "Switch to manual"
          }
          load={async () => {
            const response = await axios.post<{ data: unknown }>(
              `${base}/webhook-mode/plan`,
              { workspaceId, accountId, mode: dialog.mode },
            );
            return parseWebhookPlan(response.data.data);
          }}
          apply={async (plan) => {
            await axios.put(`${base}/webhook-mode`, {
              workspaceId,
              accountId,
              mode: dialog.mode,
              confirm: true,
              planHash: plan.planHash,
            });
            setDialog(null);
            await refresh();
          }}
          canConfirm={canConfirmWebhookPlan}
          onClose={() => setDialog(null)}
        >
          {(plan) => (
            <>
              <Stack spacing={0.5}>
                {webhookPlanSummary(plan).map((line) => (
                  <Typography key={line} variant="body2">
                    {line}
                  </Typography>
                ))}
              </Stack>
              {failedPreconditions(plan).length > 0 && (
                <Alert severity="error">
                  {failedPreconditions(plan).join(", ")}
                </Alert>
              )}
            </>
          )}
        </ConfirmDialog>
      )}
    </Stack>
  );
}

// workspace permission
export function ManagerProviderPermission({
  workspaceId,
  apiBase,
}: {
  workspaceId: string;
  apiBase: string;
}) {
  const queryClient = useQueryClient();
  const [asking, setAsking] = useState(false);
  const settings = useQuery({
    queryKey: ["publisher-settings", apiBase, workspaceId],
    enabled: Boolean(workspaceId),
    staleTime: 15_000,
    queryFn: async ({ signal }) => {
      const response = await axios.get<{ data: unknown }>(
        `${apiBase}/api/publications/infrastructure/publisher-settings`,
        { params: { workspaceId }, signal },
      );
      return parsePublisherSettings(response.data.data);
    },
  });
  if (!settings.data?.canChangePermission) return null;
  const action = permissionAction(settings.data);
  return (
    <Paper variant="outlined" sx={{ p: 2, borderRadius: 1, maxWidth: 560 }}>
      <Stack
        direction="row"
        spacing={1}
        useFlexGap
        flexWrap="wrap"
        alignItems="center"
        justifyContent="space-between"
      >
        <Typography>
          Allow Workspace Managers to change provider settings
        </Typography>
        <Stack direction="row" spacing={1} alignItems="center">
          <Chip
            size="small"
            color={settings.data.managerProviderWrites ? "success" : "default"}
            label={settings.data.managerProviderWrites ? "On" : "Off"}
          />
          <Button size="small" onClick={() => setAsking(true)}>
            {action.label}
          </Button>
        </Stack>
      </Stack>
      {asking && (
        <ConfirmDialog
          title="Allow Workspace Managers to change provider settings"
          action={action.label}
          load={async () => true}
          apply={async () => {
            await axios.put(
              `${apiBase}/api/publications/infrastructure/publisher-settings`,
              {
                workspaceId,
                managerProviderWrites: action.next,
                confirm: true,
              },
            );
            setAsking(false);
            await Promise.all([
              queryClient.invalidateQueries({
                queryKey: ["publisher-settings", apiBase, workspaceId],
              }),
              queryClient.invalidateQueries({
                queryKey: [settingsKey, apiBase, workspaceId],
              }),
            ]);
          }}
          canConfirm={() => true}
          onClose={() => setAsking(false)}
        >
          {() => <Alert severity="warning">{action.confirmation}</Alert>}
        </ConfirmDialog>
      )}
    </Paper>
  );
}
