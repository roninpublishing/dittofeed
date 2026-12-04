import { DeleteOutline } from "@mui/icons-material";
import {
  Alert,
  Button,
  CircularProgress,
  FormControlLabel,
  IconButton,
  MenuItem,
  Paper,
  Stack,
  Switch,
  TextField,
  Typography,
} from "@mui/material";
import { useQuery } from "@tanstack/react-query";
import axios from "axios";
import { useMemo, useRef, useState } from "react";

import { errorText, RecordValue, text } from "../publications/settingsShared";
import { DataTable, date } from "./infrastructureShared";
import {
  accountLabel,
  addDraftEntry,
  buildFairnessBody,
  buildPreviewBody,
  buildRoutingBody,
  buildRoutingInventory,
  capacityReasonText,
  draftFromFairness,
  draftFromPolicy,
  FairnessDraft,
  inheritedEntries,
  inheritedRows,
  laneLabel,
  laneOptions,
  MAX_ROUTING_ENTRIES,
  Parsed,
  parseLaneValue,
  parseMaxAttempts,
  parsePreview,
  parsePriority,
  parseRoutingView,
  parseShare,
  parseTier,
  parseWeight,
  PreviewCandidate,
  rangeText,
  removeDraftEntry,
  ROUTING_RANGES,
  RoutingDraft,
  RoutingInventory,
  RoutingView,
  selectDraftAccount,
  Stickiness,
  updateDraftEntry,
  updateDraftOverride,
} from "./routingEditorState";

interface EditorProps {
  workspaceId: string;
  apiBase: string;
  newsletterId?: string;
  onComplete: () => Promise<void>;
}

interface FormProps extends EditorProps {
  view: RoutingView;
  inventory: RoutingInventory;
}

const paperSx = { p: 2, borderRadius: 1, maxWidth: 860 };
const rowSx = { flexWrap: "wrap", alignItems: "flex-start" } as const;
const numberSx = { width: 110 };
const stickinessLabels: Record<Stickiness, string> = {
  contact: "Contact",
  none: "None",
};

function numberProps(parsed: Parsed, range: { min: number; max: number }) {
  return {
    size: "small" as const,
    sx: numberSx,
    error: !parsed.valid,
    helperText: parsed.valid ? undefined : rangeText(range),
    inputProps: { inputMode: "numeric" as const },
  };
}

function PolicyForm({
  workspaceId,
  apiBase,
  newsletterId,
  view,
  inventory,
  onComplete,
}: FormProps) {
  const scoped = newsletterId !== undefined;
  const inherited = useMemo(
    () => (scoped ? inheritedEntries(view.publisher) : []),
    [scoped, view.publisher],
  );
  const stored = useMemo(
    () =>
      draftFromPolicy(
        scoped ? view.newsletter : view.publisher,
        inherited,
        scoped,
      ),
    [scoped, view.newsletter, view.publisher, inherited],
  );
  const [draft, setDraft] = useState<RoutingDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nextId = useRef(0);
  const current = draft ?? stored;
  const change = (next: RoutingDraft) => {
    setDraft(next);
    setSaved(false);
  };
  const inheritedList = inheritedRows(inherited, current, view.defaults);
  const built = buildRoutingBody({
    workspaceId,
    newsletterId,
    draft: current,
    inherited,
  });
  const inheritedStickiness =
    view.publisher?.stickiness ?? view.defaults.stickiness;
  const inheritedAttempts =
    view.publisher?.maxTruckAttempts ?? view.defaults.maxTruckAttempts;
  const inheritWord = scoped ? "Inherit" : "Default";
  const attempts = parseMaxAttempts(current.maxAttempts);
  const save = async () => {
    if (saving || !draft || !built.ok) return;
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      await axios.put(
        `${apiBase}/api/publications/infrastructure/routing`,
        built.body,
      );
      await onComplete();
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
      sx={paperSx}
    >
      <Stack spacing={2}>
        <Typography variant="h4">Routing</Typography>
        {scoped && (
          <FormControlLabel
            control={
              <Switch
                checked={current.replaceInherited}
                disabled={saving}
                onChange={(event) =>
                  change({ ...current, replaceInherited: event.target.checked })
                }
              />
            }
            label="Replace workspace routing"
          />
        )}
        {inheritedList.map((row) => {
          const excluded = row.override.mode === "exclude";
          return (
            <Stack key={row.key} direction="row" gap={1} sx={rowSx}>
              <Stack sx={{ width: 180, alignSelf: "center" }}>
                <Typography variant="body2">
                  {accountLabel(inventory, row.accountId)}
                </Typography>
                <Typography variant="caption" color="text.secondary">
                  Workspace
                </Typography>
              </Stack>
              <Typography
                variant="body2"
                color="text.secondary"
                sx={{ width: 160, alignSelf: "center" }}
              >
                {laneLabel(row.lane, inventory)}
              </Typography>
              <TextField
                select
                size="small"
                label="Mode"
                value={row.override.mode}
                disabled={saving}
                sx={{ width: 120 }}
                onChange={(event) =>
                  change(
                    updateDraftOverride(current, row.key, {
                      mode:
                        event.target.value === "exclude"
                          ? "exclude"
                          : "inherit",
                    }),
                  )
                }
              >
                <MenuItem value="inherit">Inherit</MenuItem>
                <MenuItem value="exclude">Exclude</MenuItem>
              </TextField>
              <TextField
                label="Tier"
                value={row.override.tier}
                placeholder={String(row.baseTier)}
                disabled={saving || excluded}
                {...numberProps(
                  parseTier(row.override.tier),
                  ROUTING_RANGES.tier,
                )}
                onChange={(event) =>
                  change(
                    updateDraftOverride(current, row.key, {
                      tier: event.target.value,
                    }),
                  )
                }
              />
              <TextField
                label="Weight"
                value={row.override.weight}
                placeholder={String(row.baseWeight)}
                disabled={saving || excluded}
                {...numberProps(
                  parseWeight(row.override.weight),
                  ROUTING_RANGES.weight,
                )}
                onChange={(event) =>
                  change(
                    updateDraftOverride(current, row.key, {
                      weight: event.target.value,
                    }),
                  )
                }
              />
            </Stack>
          );
        })}
        {current.entries.map((item) => {
          const options = laneOptions(inventory, item.accountId);
          const knownAccount = inventory.accounts.some(
            (account) => account.id === item.accountId,
          );
          const knownLane = options.some(
            (option) => option.value === item.lane,
          );
          const lane = parseLaneValue(item.lane);
          return (
            <Stack key={item.id} direction="row" gap={1} sx={rowSx}>
              <TextField
                select
                size="small"
                label="Account"
                value={item.accountId}
                disabled={saving}
                sx={{ width: 180 }}
                onChange={(event) =>
                  change(
                    selectDraftAccount(
                      current,
                      item.id,
                      event.target.value,
                      inventory,
                    ),
                  )
                }
              >
                {inventory.accounts.map((account) => (
                  <MenuItem key={account.id} value={account.id}>
                    {account.name} · {account.provider}
                  </MenuItem>
                ))}
                {item.accountId && !knownAccount && (
                  <MenuItem value={item.accountId} disabled>
                    Unavailable account
                  </MenuItem>
                )}
              </TextField>
              <TextField
                select
                size="small"
                label="Lane"
                value={item.lane}
                disabled={saving || !item.accountId}
                sx={{ width: 160 }}
                onChange={(event) =>
                  change(
                    updateDraftEntry(current, item.id, {
                      lane: event.target.value,
                    }),
                  )
                }
              >
                {options.map((option) => (
                  <MenuItem key={option.value} value={option.value}>
                    {option.label}
                  </MenuItem>
                ))}
                {item.lane && !knownLane && (
                  <MenuItem value={item.lane} disabled>
                    {lane ? laneLabel(lane, inventory) : "Unavailable lane"}
                  </MenuItem>
                )}
              </TextField>
              <TextField
                label="Tier"
                value={item.tier}
                placeholder={String(view.defaults.tier)}
                disabled={saving}
                {...numberProps(parseTier(item.tier), ROUTING_RANGES.tier)}
                onChange={(event) =>
                  change(
                    updateDraftEntry(current, item.id, {
                      tier: event.target.value,
                    }),
                  )
                }
              />
              <TextField
                label="Weight"
                value={item.weight}
                placeholder={String(view.defaults.weight)}
                disabled={saving}
                {...numberProps(
                  parseWeight(item.weight),
                  ROUTING_RANGES.weight,
                )}
                onChange={(event) =>
                  change(
                    updateDraftEntry(current, item.id, {
                      weight: event.target.value,
                    }),
                  )
                }
              />
              <IconButton
                aria-label="Remove entry"
                disabled={saving}
                onClick={() => change(removeDraftEntry(current, item.id))}
              >
                <DeleteOutline />
              </IconButton>
            </Stack>
          );
        })}
        <Button
          variant="outlined"
          disabled={
            saving ||
            !inventory.accounts.length ||
            current.entries.length >= MAX_ROUTING_ENTRIES
          }
          onClick={() => {
            nextId.current += 1;
            change(addDraftEntry(current, `new-${nextId.current}`));
          }}
          sx={{ alignSelf: "flex-start" }}
        >
          Add account
        </Button>
        <Stack direction="row" gap={1} sx={rowSx}>
          <TextField
            select
            size="small"
            label="Stickiness"
            value={current.stickiness}
            disabled={saving}
            sx={{ width: 200 }}
            onChange={(event) =>
              change({
                ...current,
                stickiness:
                  event.target.value === "contact" ||
                  event.target.value === "none"
                    ? event.target.value
                    : "inherit",
              })
            }
          >
            <MenuItem value="inherit">
              {inheritWord} ({stickinessLabels[inheritedStickiness]})
            </MenuItem>
            <MenuItem value="contact">{stickinessLabels.contact}</MenuItem>
            <MenuItem value="none">{stickinessLabels.none}</MenuItem>
          </TextField>
          <TextField
            label="Max attempts"
            value={current.maxAttempts}
            placeholder={String(inheritedAttempts)}
            disabled={saving}
            {...numberProps(attempts, ROUTING_RANGES.attempts)}
            onChange={(event) =>
              change({ ...current, maxAttempts: event.target.value })
            }
          />
        </Stack>
        {!built.ok && draft && <Alert severity="warning">{built.error}</Alert>}
        {error && <Alert severity="error">{error}</Alert>}
        {saved && <Alert severity="success">Saved.</Alert>}
        <Button
          type="submit"
          variant="contained"
          disabled={saving || !draft || !built.ok}
          sx={{ alignSelf: "flex-start" }}
        >
          {saving ? "Saving…" : "Save routing"}
        </Button>
      </Stack>
    </Paper>
  );
}

function FairnessForm({
  workspaceId,
  apiBase,
  newsletterId,
  view,
  onComplete,
}: FormProps) {
  const scoped = newsletterId !== undefined;
  const stored = useMemo(
    () => draftFromFairness(view.fairness, scoped),
    [scoped, view.fairness],
  );
  const [draft, setDraft] = useState<FairnessDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const current = draft ?? stored;
  const change = (next: FairnessDraft) => {
    setDraft(next);
    setSaved(false);
  };
  const built = buildFairnessBody({
    workspaceId,
    newsletterId,
    draft: current,
  });
  const base = view.fairness.publisher;
  const save = async () => {
    if (saving || !draft || !built.ok) return;
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      await axios.put(
        `${apiBase}/api/publications/infrastructure/routing/fairness`,
        built.body,
      );
      await onComplete();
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
      sx={paperSx}
    >
      <Stack spacing={2}>
        <Typography variant="h4">Fairness</Typography>
        <Typography variant="caption" color="text.secondary">
          Share caps each IP window; lower priority claims first.
        </Typography>
        <Stack direction="row" gap={1} sx={rowSx}>
          <TextField
            select
            size="small"
            label="Fairness"
            value={current.enabled}
            disabled={saving}
            sx={{ width: 200 }}
            onChange={(event) =>
              change({
                ...current,
                enabled:
                  event.target.value === "on" || event.target.value === "off"
                    ? event.target.value
                    : "inherit",
              })
            }
          >
            {scoped && (
              <MenuItem value="inherit">
                Inherit ({base.enabled ? "On" : "Off"})
              </MenuItem>
            )}
            <MenuItem value="on">On</MenuItem>
            <MenuItem value="off">Off</MenuItem>
          </TextField>
          <TextField
            label="Share (%)"
            value={current.share}
            placeholder={scoped ? String(base.share) : undefined}
            disabled={saving}
            {...numberProps(parseShare(current.share), ROUTING_RANGES.share)}
            onChange={(event) =>
              change({ ...current, share: event.target.value })
            }
          />
          <TextField
            label="Priority"
            value={current.priority}
            placeholder={scoped ? String(base.priority) : undefined}
            disabled={saving}
            {...numberProps(
              parsePriority(current.priority),
              ROUTING_RANGES.priority,
            )}
            onChange={(event) =>
              change({ ...current, priority: event.target.value })
            }
          />
        </Stack>
        {!built.ok && draft && <Alert severity="warning">{built.error}</Alert>}
        {error && <Alert severity="error">{error}</Alert>}
        {saved && <Alert severity="success">Saved.</Alert>}
        <Button
          type="submit"
          variant="contained"
          disabled={saving || !draft || !built.ok}
          sx={{ alignSelf: "flex-start" }}
        >
          {saving ? "Saving…" : "Save fairness"}
        </Button>
      </Stack>
    </Paper>
  );
}

function RoutingPreview({
  workspaceId,
  apiBase,
  newsletterId,
  inventory,
}: Pick<FormProps, "workspaceId" | "apiBase" | "inventory"> & {
  newsletterId: string;
}) {
  const [mailbox, setMailbox] = useState("");
  const [senderDomain, setSenderDomain] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{
    contactRanked: boolean;
    candidates: PreviewCandidate[];
  } | null>(null);
  const run = async () => {
    if (loading) return;
    const built = buildPreviewBody({
      workspaceId,
      newsletterId,
      mailbox,
      senderDomain,
    });
    if (!built.ok) {
      setError(built.error);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const response = await axios.post<{ data: unknown }>(
        `${apiBase}/api/publications/infrastructure/routing/preview`,
        built.body,
      );
      setResult(parsePreview(response.data.data));
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setLoading(false);
    }
  };
  const candidateRows: RecordValue[] = (result?.candidates ?? []).map(
    (candidate) => ({
      id: String(candidate.rank),
      rank: String(candidate.rank),
      account: candidate.accountName,
      lane: laneLabel(candidate.lane, inventory),
      tier: candidate.tier === null ? "" : String(candidate.tier),
      weight: candidate.weight === null ? "" : String(candidate.weight),
      status: candidate.status,
      until: candidate.until === null ? "" : date(candidate.until),
      capacity: capacityReasonText(candidate.capacity),
    }),
  );
  return (
    <Paper
      component="form"
      variant="outlined"
      onSubmit={(event) => {
        event.preventDefault();
        void run();
      }}
      sx={paperSx}
    >
      <Stack spacing={2}>
        <Typography variant="h4">Preview</Typography>
        <Typography variant="caption" color="text.secondary">
          Uses saved routing.
        </Typography>
        <Stack direction="row" gap={1} sx={rowSx}>
          <TextField
            size="small"
            label="Mailbox"
            type="email"
            value={mailbox}
            disabled={loading}
            sx={{ width: 260 }}
            onChange={(event) => setMailbox(event.target.value)}
          />
          <TextField
            size="small"
            label="Sender domain"
            value={senderDomain}
            disabled={loading}
            sx={{ width: 220 }}
            onChange={(event) => setSenderDomain(event.target.value)}
          />
          <Button type="submit" variant="outlined" disabled={loading}>
            {loading ? "Loading…" : "Preview"}
          </Button>
        </Stack>
        {error && <Alert severity="error">{error}</Alert>}
        {result && (
          <>
            {result.contactRanked && (
              <Typography variant="caption" color="text.secondary">
                Ranked per contact
              </Typography>
            )}
            <DataTable
              label="Routing preview"
              data={candidateRows}
              columns={[
                { label: "#", render: (item) => text(item.rank) },
                { label: "Account", render: (item) => text(item.account) },
                { label: "Lane", render: (item) => text(item.lane) },
                { label: "Tier", render: (item) => text(item.tier) },
                { label: "Weight", render: (item) => text(item.weight) },
                { label: "Status", render: (item) => text(item.status) },
                { label: "Until", render: (item) => text(item.until) },
                { label: "Capacity", render: (item) => text(item.capacity) },
              ]}
            />
          </>
        )}
      </Stack>
    </Paper>
  );
}

export default function RoutingEditor({
  workspaceId,
  apiBase,
  infrastructure,
  newsletterId,
  onComplete,
}: EditorProps & { infrastructure: RecordValue }) {
  const inventory = useMemo(
    () => buildRoutingInventory(infrastructure),
    [infrastructure],
  );
  const routing = useQuery({
    queryKey: [
      "workspace-routing",
      apiBase,
      workspaceId,
      newsletterId ?? "workspace",
    ],
    staleTime: 15_000,
    queryFn: async ({ signal }) => {
      const response = await axios.get<{ data: unknown }>(
        `${apiBase}/api/publications/infrastructure/routing`,
        {
          params: { workspaceId, ...(newsletterId ? { newsletterId } : {}) },
          signal,
        },
      );
      return parseRoutingView(response.data.data);
    },
  });
  if (routing.isPending)
    return (
      <Stack alignItems="center" py={2}>
        <CircularProgress size={24} aria-label="Loading routing" />
      </Stack>
    );
  if (routing.isError)
    return (
      <Alert
        severity="error"
        action={
          <Button color="inherit" onClick={() => void routing.refetch()}>
            Retry
          </Button>
        }
      >
        {errorText(routing.error)}
      </Alert>
    );
  const view = routing.data;
  const props = {
    workspaceId,
    apiBase,
    newsletterId,
    onComplete,
    inventory,
    view,
  };
  return (
    <Stack spacing={2}>
      <PolicyForm {...props} />
      <FairnessForm {...props} />
      {newsletterId !== undefined && (
        <RoutingPreview
          key={`${view.publisher?.revision ?? 0}:${view.newsletter?.revision ?? 0}`}
          workspaceId={workspaceId}
          apiBase={apiBase}
          newsletterId={newsletterId}
          inventory={inventory}
        />
      )}
    </Stack>
  );
}
