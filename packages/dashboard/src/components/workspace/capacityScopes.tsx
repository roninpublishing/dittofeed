import { DeleteOutline } from "@mui/icons-material";
import {
  Alert,
  Autocomplete,
  Box,
  Button,
  Chip,
  IconButton,
  MenuItem,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TableSortLabel,
  TextField,
  Typography,
} from "@mui/material";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import axios from "axios";
import { useRef, useState } from "react";

import { useAppStorePick } from "../../lib/appStore";
import { InventorySortDirection } from "../../lib/tableSorting";
import { errorText, RecordValue, text } from "../publications/settingsShared";
import {
  addWarmupStep,
  buildCapacityBody,
  buildCapacityRows,
  CapacityDraft,
  capacityLimitWarning,
  CapacitySortKey,
  DENIED_LABEL,
  domainCapacityLabel,
  draftFromScope,
  filterCapacityRows,
  findScope,
  newCapacityDraft,
  noCapacityFilters,
  parseCapacityScopes,
  removeWarmupStep,
  ScopePolicy,
  ScopeStatus,
  sortCapacityRows,
  statusLabels,
  updateWarmupStart,
  updateWarmupStep,
  usageLabel,
  warmupLabel,
} from "./capacityScopesState";
import { canManageHeldMailboxes } from "./heldMailboxState";
import { date, EditorDialog } from "./infrastructureShared";
import {
  actionErrorMessage,
  CAPACITY_DELETE_CONFIRMATION,
  capacityDeleteParams,
} from "./providerSettingsState";

interface CapacityProps {
  workspaceId: string;
  apiBase: string;
  onComplete: () => Promise<void>;
}

const statuses: ScopeStatus[] = ["active", "paused"];

// query
export function useCapacityScopes(apiBase: string, workspaceId: string) {
  return useQuery({
    queryKey: ["workspace-capacity-scopes", apiBase, workspaceId],
    enabled: Boolean(workspaceId),
    staleTime: 15_000,
    queryFn: async ({ signal }) => {
      const response = await axios.get<{ data: unknown }>(
        `${apiBase}/api/publications/infrastructure/capacity/scopes`,
        { params: { workspaceId }, signal },
      );
      return parseCapacityScopes(response.data.data);
    },
  });
}

function useCanManageCapacity(workspaceId: string): boolean {
  const { authMode, memberRoles } = useAppStorePick([
    "authMode",
    "memberRoles",
  ]);
  return canManageHeldMailboxes(authMode ?? "", memberRoles, workspaceId);
}

// dialog
function CapacityDialog({
  workspaceId,
  apiBase,
  accountName,
  initial,
  suggestions,
  onClose,
  onComplete,
}: CapacityProps & {
  accountName: string;
  initial: CapacityDraft;
  suggestions: string[];
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState(initial);
  const [advanced, setAdvanced] = useState(false);
  const nextId = useRef(0);
  const kindLabel = draft.scopeKind === "account" ? "Account" : "Domain";
  const limitWarning = capacityLimitWarning(draft);
  const submit = async () => {
    const result = buildCapacityBody({ workspaceId, draft });
    if (!result.ok) throw new Error(result.error);
    await axios.put(
      `${apiBase}/api/publications/infrastructure/capacity/scopes`,
      result.body,
    );
    onClose();
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: ["workspace-capacity-scopes", apiBase, workspaceId],
      }),
      queryClient.invalidateQueries({
        queryKey: ["workspace-fleet", apiBase, workspaceId],
      }),
      onComplete(),
    ]);
  };
  return (
    <EditorDialog
      title={`${kindLabel} limit · ${accountName}`}
      onClose={onClose}
      onSubmit={submit}
    >
      {draft.scopeKind === "domain" &&
        (draft.existing ? (
          <TextField
            size="small"
            label="Domain"
            value={draft.scopeKey}
            disabled
          />
        ) : (
          <Autocomplete
            freeSolo
            size="small"
            options={suggestions}
            inputValue={draft.scopeKey}
            onInputChange={(_, scopeKey) => setDraft({ ...draft, scopeKey })}
            renderInput={(params) => <TextField {...params} label="Domain" />}
          />
        ))}
      <TextField
        select
        size="small"
        label="Status"
        value={draft.status}
        onChange={(event) =>
          setDraft({
            ...draft,
            status: event.target.value === "active" ? "active" : "paused",
          })
        }
      >
        {statuses.map((status) => (
          <MenuItem key={status} value={status}>
            {statusLabels[status]}
          </MenuItem>
        ))}
      </TextField>
      <Stack direction="row" spacing={2}>
        <TextField
          size="small"
          label="Hourly limit"
          value={draft.hourlyLimit}
          inputProps={{ inputMode: "numeric" }}
          onChange={(event) =>
            setDraft({ ...draft, hourlyLimit: event.target.value })
          }
          fullWidth
        />
        <TextField
          size="small"
          label="Daily limit"
          value={draft.dailyLimit}
          inputProps={{ inputMode: "numeric" }}
          onChange={(event) =>
            setDraft({ ...draft, dailyLimit: event.target.value })
          }
          fullWidth
        />
      </Stack>
      <Button
        color="inherit"
        sx={{ alignSelf: "flex-start" }}
        aria-expanded={advanced}
        onClick={() => setAdvanced(!advanced)}
      >
        Advanced
      </Button>
      {advanced && (
        <Stack spacing={1.5}>
          <TextField
            size="small"
            type="datetime-local"
            label="Warm-up start (UTC)"
            value={draft.warmupStartedAt}
            InputLabelProps={{ shrink: true }}
            onChange={(event) =>
              setDraft(updateWarmupStart(draft, event.target.value))
            }
          />
          {draft.steps.map((step) => (
            <Stack
              key={step.id}
              direction="row"
              spacing={1}
              alignItems="center"
            >
              <TextField
                size="small"
                label="After days"
                value={step.afterDays}
                inputProps={{ inputMode: "numeric" }}
                onChange={(event) =>
                  setDraft(
                    updateWarmupStep(draft, step.id, {
                      afterDays: event.target.value,
                    }),
                  )
                }
              />
              <TextField
                size="small"
                label="Hourly"
                value={step.hourlyLimit}
                inputProps={{ inputMode: "numeric" }}
                onChange={(event) =>
                  setDraft(
                    updateWarmupStep(draft, step.id, {
                      hourlyLimit: event.target.value,
                    }),
                  )
                }
              />
              <TextField
                size="small"
                label="Daily"
                value={step.dailyLimit}
                inputProps={{ inputMode: "numeric" }}
                onChange={(event) =>
                  setDraft(
                    updateWarmupStep(draft, step.id, {
                      dailyLimit: event.target.value,
                    }),
                  )
                }
              />
              <IconButton
                aria-label="Remove step"
                onClick={() => setDraft(removeWarmupStep(draft, step.id))}
              >
                <DeleteOutline />
              </IconButton>
            </Stack>
          ))}
          <Button
            sx={{ alignSelf: "flex-start" }}
            onClick={() => {
              nextId.current += 1;
              setDraft(addWarmupStep(draft, `new-${nextId.current}`));
            }}
          >
            Add step
          </Button>
        </Stack>
      )}
      {limitWarning && <Alert severity="warning">{limitWarning}</Alert>}
    </EditorDialog>
  );
}

// account panel
const columns: { key: CapacitySortKey; label: string }[] = [
  { key: "scope", label: "Scope" },
  { key: "status", label: "Status" },
  { key: "hourly", label: "Hourly used/limit" },
  { key: "daily", label: "Daily used/limit" },
  { key: "warmup", label: "Warm-up" },
];

export function AccountCapacity({
  workspaceId,
  apiBase,
  onComplete,
  account,
}: CapacityProps & { account: RecordValue }) {
  const accountId = text(account.id);
  const accountName = text(account.name);
  const canManage = useCanManageCapacity(workspaceId);
  const capacity = useCapacityScopes(apiBase, workspaceId);
  const [filters, setFilters] = useState(noCapacityFilters);
  const [sort, setSort] = useState<{
    key: CapacitySortKey;
    direction: InventorySortDirection;
  }>({ key: "scope", direction: "asc" });
  const [editing, setEditing] = useState<CapacityDraft | null>(null);
  const [deleting, setDeleting] = useState<ScopePolicy | null>(null);
  const queryClient = useQueryClient();
  const scopes = capacity.data?.scopes ?? [];
  const allRows = buildCapacityRows(scopes, accountId);
  const now = Date.now();
  const visible = sortCapacityRows(
    filterCapacityRows(allRows, filters),
    sort.key,
    sort.direction,
    now,
  );
  const hasAccountPolicy = Boolean(findScope(scopes, accountId, "account", ""));
  const suggestions = [
    ...new Set(
      (Array.isArray(account.senderEmails) ? account.senderEmails : [])
        .map((email) => text(email).split("@")[1]?.toLowerCase() ?? "")
        .filter(
          (domain) =>
            domain !== "" && !findScope(scopes, accountId, "domain", domain),
        ),
    ),
  ].sort();
  let fallback = "No records";
  if (capacity.isPending) fallback = "Loading";
  const ready = capacity.isSuccess;
  return (
    <Stack spacing={1.5}>
      <Stack
        direction="row"
        spacing={1}
        useFlexGap
        flexWrap="wrap"
        alignItems="center"
      >
        <Typography variant="h6">Capacity</Typography>
        <Box sx={{ flexGrow: 1 }} />
        {!canManage && (
          <Typography variant="caption" color="text.secondary">
            {DENIED_LABEL}
          </Typography>
        )}
        {ready && !hasAccountPolicy && (
          <Button
            disabled={!canManage}
            onClick={() => setEditing(newCapacityDraft(accountId, "account"))}
          >
            Add account limit
          </Button>
        )}
        <Button
          disabled={!canManage || !ready}
          onClick={() => setEditing(newCapacityDraft(accountId, "domain"))}
        >
          Add domain limit
        </Button>
      </Stack>
      <Stack direction="row" spacing={1} useFlexGap flexWrap="wrap">
        <TextField
          size="small"
          label="Search"
          value={filters.search}
          onChange={(event) =>
            setFilters({ ...filters, search: event.target.value })
          }
          sx={{ width: 200 }}
        />
        <TextField
          select
          size="small"
          label="Status"
          value={filters.status}
          onChange={(event) =>
            setFilters({
              ...filters,
              status:
                statuses.find((status) => status === event.target.value) ?? "",
            })
          }
          sx={{ width: 150 }}
        >
          <MenuItem value="">All</MenuItem>
          {statuses.map((status) => (
            <MenuItem key={status} value={status}>
              {statusLabels[status]}
            </MenuItem>
          ))}
        </TextField>
      </Stack>
      {capacity.isError && (
        <Alert
          severity="warning"
          action={
            <Button color="inherit" onClick={() => void capacity.refetch()}>
              Retry
            </Button>
          }
        >
          Capacity unavailable: {errorText(capacity.error)}
        </Alert>
      )}
      <TableContainer sx={{ maxWidth: "100%", overflowX: "auto" }}>
        <Table size="small" aria-label="Capacity limits" sx={{ minWidth: 520 }}>
          <TableHead>
            <TableRow>
              {columns.map((column) => (
                <TableCell
                  key={column.key}
                  sortDirection={
                    sort.key === column.key ? sort.direction : false
                  }
                >
                  <TableSortLabel
                    active={sort.key === column.key}
                    direction={sort.key === column.key ? sort.direction : "asc"}
                    onClick={() =>
                      setSort({
                        key: column.key,
                        direction:
                          sort.key === column.key && sort.direction === "asc"
                            ? "desc"
                            : "asc",
                      })
                    }
                  >
                    {column.label}
                  </TableSortLabel>
                </TableCell>
              ))}
              <TableCell>Actions</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {visible.map((row) => (
              <TableRow key={row.id}>
                <TableCell component="th" scope="row">
                  {row.scope}
                </TableCell>
                <TableCell>
                  <Chip
                    size="small"
                    color={
                      row.policy.status === "active" ? "success" : "default"
                    }
                    label={statusLabels[row.policy.status]}
                  />
                </TableCell>
                <TableCell>{usageLabel(row.policy, "hourly")}</TableCell>
                <TableCell>{usageLabel(row.policy, "daily")}</TableCell>
                <TableCell>{warmupLabel(row.policy, now)}</TableCell>
                <TableCell>
                  <Button
                    size="small"
                    disabled={!canManage}
                    onClick={() => setEditing(draftFromScope(row.policy))}
                  >
                    Edit
                  </Button>
                  <Button
                    size="small"
                    color="error"
                    disabled={!canManage}
                    onClick={() => setDeleting(row.policy)}
                  >
                    Delete
                  </Button>
                </TableCell>
              </TableRow>
            ))}
            {!visible.length && (
              <TableRow>
                <TableCell colSpan={columns.length + 1}>{fallback}</TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </TableContainer>
      {editing && (
        <CapacityDialog
          workspaceId={workspaceId}
          apiBase={apiBase}
          accountName={accountName}
          initial={editing}
          suggestions={suggestions}
          onClose={() => setEditing(null)}
          onComplete={onComplete}
        />
      )}
      {deleting && (
        <EditorDialog
          title={`Delete limit · ${accountName}`}
          action="Delete"
          confirmation={CAPACITY_DELETE_CONFIRMATION}
          onClose={() => setDeleting(null)}
          onSubmit={async () => {
            try {
              await axios.delete(
                `${apiBase}/api/publications/infrastructure/capacity/scopes`,
                {
                  params: capacityDeleteParams({
                    workspaceId,
                    accountId: deleting.accountId,
                    scopeKind: deleting.scopeKind,
                    scopeKey: deleting.scopeKey,
                  }),
                },
              );
            } catch (failure) {
              throw new Error(actionErrorMessage(failure));
            }
            setDeleting(null);
            await Promise.all([
              queryClient.invalidateQueries({
                queryKey: ["workspace-capacity-scopes", apiBase, workspaceId],
              }),
              queryClient.invalidateQueries({
                queryKey: ["workspace-fleet", apiBase, workspaceId],
              }),
              onComplete(),
            ]);
          }}
        >
          <Typography>
            {deleting.scopeKind === "domain" ? deleting.scopeKey : "Account"}
          </Typography>
        </EditorDialog>
      )}
    </Stack>
  );
}

// domain panel
export function DomainCapacity({
  workspaceId,
  apiBase,
  onComplete,
  account,
  hostname,
}: CapacityProps & { account: RecordValue; hostname: string }) {
  const canManage = useCanManageCapacity(workspaceId);
  const capacity = useCapacityScopes(apiBase, workspaceId);
  const [editing, setEditing] = useState<CapacityDraft | null>(null);
  const accountId = text(account.id);
  const policy: ScopePolicy | undefined = capacity.data
    ? findScope(capacity.data.scopes, accountId, "domain", hostname)
    : undefined;
  let label = "Loading";
  if (capacity.isError) label = "Unavailable";
  else if (capacity.isSuccess) label = domainCapacityLabel(policy);
  return (
    <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap">
      <Typography>Capacity · {label}</Typography>
      {policy && (
        <Typography variant="body2" color="text.secondary">
          {usageLabel(policy, "hourly")} hourly, {usageLabel(policy, "daily")}{" "}
          daily
          {policy.updatedAt ? `, ${date(policy.updatedAt)}` : ""}
        </Typography>
      )}
      <Button
        disabled={!canManage || !capacity.isSuccess}
        onClick={() =>
          setEditing(
            policy
              ? draftFromScope(policy)
              : newCapacityDraft(accountId, "domain", hostname.toLowerCase()),
          )
        }
      >
        {policy ? "Edit limit" : "Add limit"}
      </Button>
      {!canManage && (
        <Typography variant="caption" color="text.secondary">
          {DENIED_LABEL}
        </Typography>
      )}
      {editing && (
        <CapacityDialog
          workspaceId={workspaceId}
          apiBase={apiBase}
          accountName={text(account.name)}
          initial={editing}
          suggestions={[]}
          onClose={() => setEditing(null)}
          onComplete={onComplete}
        />
      )}
    </Stack>
  );
}
