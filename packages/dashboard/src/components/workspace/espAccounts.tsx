import {
  Alert,
  Box,
  Button,
  Chip,
  MenuItem,
  Stack,
  Tab,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TableSortLabel,
  Tabs,
  TextField,
  Typography,
} from "@mui/material";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import axios from "axios";
import dynamic from "next/dynamic";
import { ReactNode, useState } from "react";

import { useAppStorePick } from "../../lib/appStore";
import {
  errorText,
  record,
  RecordValue,
  rows,
  text,
} from "../publications/settingsShared";
import type { AccountOperation } from "./accountOperations";
import {
  canInspectConnection,
  managesWebhookByApi,
  needsManualWebhook,
  offersIps,
  offersPools,
  offersProviderSettings,
  providerWritesAllowed,
} from "./capabilityState";
import { AccountCapacity } from "./capacityScopes";
import { deliveryMetricValue, useDeliveryHealth } from "./deliveryMetrics";
import {
  actionConfirmations,
  actionLabels,
  availableActions,
  buildAccountStateBody,
  buildFleetRows,
  buildFleetStateBody,
  bulkConfirmations,
  bulkLabels,
  capacityLabel,
  countLabel,
  degradedScopeCount,
  filterFleetRows,
  FleetAction,
  FleetBulkAction,
  FleetFilters,
  FleetRow,
  FleetSortKey,
  FleetTruck,
  healthLabels,
  HealthState,
  noFilters,
  OPERATOR_STATES,
  parseFleet,
  providerOptions,
  readinessLabel,
  REASON_MAX,
  SortDirection,
  sortFleetRows,
  stateChip,
  stateLabels,
} from "./fleetState";
import { canManageHeldMailboxes } from "./heldMailboxState";
import {
  DataTable,
  date,
  EditorDialog,
  InfrastructureProps,
  Readiness,
  strings,
  value,
} from "./infrastructureShared";
import IpResources from "./ipResources";
import Link from "./navigation";
import ProviderSettings from "./providerSettings";
import {
  DUPLICATE_RECEIVER,
  fleetFlags,
  hasDuplicateReceiver,
  warningLabel,
} from "./providerSettingsState";

const AccountEditor = dynamic(() => import("./accountEditor"));
const AccountOperations = dynamic(() => import("./accountOperations"));
const AccountActivity = dynamic(() => import("./accountActivity"));
const RoutingEditor = dynamic(() => import("./routingEditor"));

type Section =
  | "overview"
  | "configuration"
  | "capacity"
  | "ips"
  | "provider"
  | "pools"
  | "activity";

function useFleet(apiBase: string, workspaceId: string) {
  return useQuery({
    queryKey: ["workspace-fleet", apiBase, workspaceId],
    enabled: Boolean(workspaceId),
    staleTime: 15_000,
    queryFn: async ({ signal }) => {
      const response = await axios.get<{ data: unknown }>(
        `${apiBase}/api/publications/infrastructure/fleet`,
        { params: { workspaceId }, signal },
      );
      return parseFleet(response.data.data);
    },
  });
}

function AccountDetails({
  account,
  summary,
  summaryState,
  ...props
}: InfrastructureProps & {
  account: RecordValue;
  summary?: RecordValue;
  summaryState: "loading" | "unavailable" | "ready";
}) {
  const { workspaceId, apiBase, onComplete } = props;
  const [section, setSection] = useState<Section>("overview");
  const [editing, setEditing] = useState(false);
  const [operation, setOperation] = useState<{
    kind: Exclude<AccountOperation, "domain">;
  } | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [checked, setChecked] = useState<{
    revision: unknown;
    report: RecordValue;
  } | null>(null);
  const [invalidated, setInvalidated] = useState(false);
  const provisioning = record(account.provisioning);
  const report =
    checked && checked.revision === account.updatedAt
      ? checked.report
      : provisioning;
  const readiness = invalidated ? {} : provisioning;
  const editable =
    account.provider === "SendGrid" || account.provider === "Telnyx";
  const telnyx = account.provider === "Telnyx";
  const fleetTruck = useFleet(apiBase, workspaceId).data?.trucks.find(
    (item) => item.accountId === account.id,
  );
  const headerState = fleetTruck ? stateChip(fleetTruck) : null;
  const hasIps = offersIps(account);
  const hasPools = offersPools(account);
  const apiWebhook = managesWebhookByApi(account);
  const manualWebhook = needsManualWebhook(account);
  const findings = invalidated
    ? ["Connection check required"]
    : strings(report.findings ?? provisioning.findings);
  const providerAllowed = providerWritesAllowed(account);
  const tabs: { id: Section; label: string }[] = [
    { id: "overview", label: "Overview" },
    { id: "configuration", label: "Configuration" },
    { id: "capacity", label: "Capacity" },
    ...(offersProviderSettings(account)
      ? [{ id: "provider" as const, label: "Provider settings" }]
      : []),
    ...(hasIps ? [{ id: "ips" as const, label: "Dedicated IPs" }] : []),
    ...(hasPools ? [{ id: "pools" as const, label: "Shared IPs" }] : []),
    { id: "activity", label: "Activity" },
  ];
  const invalidate = () => {
    setChecked(null);
    setInvalidated(true);
  };
  const inspect = async () => {
    setChecking(true);
    setError(null);
    try {
      const response = await axios.post(
        `${apiBase}/api/publications/infrastructure/accounts/inspect`,
        { workspaceId, accountId: account.id },
      );
      const result = record(record(response.data).data);
      setChecked({ revision: account.updatedAt, report: result });
      setInvalidated(false);
      await onComplete();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setChecking(false);
    }
  };
  const webhook = invalidated ? {} : record(report.webhook);
  const currentInspection = Object.keys(report).length ? report : readiness;
  const inspection = invalidated ? {} : currentInspection;
  return (
    <Stack spacing={2}>
      <Stack
        direction="row"
        justifyContent="space-between"
        alignItems="center"
        useFlexGap
        flexWrap="wrap"
        spacing={1}
      >
        <Stack spacing={1}>
          <Link href="/workspace/esp-accounts">ESP accounts</Link>
          <Stack direction="row" spacing={1} alignItems="center">
            <Typography component="h1" variant="h2">
              {text(account.name)}
            </Typography>
            {headerState && <Chip size="small" label={headerState.label} />}
            {headerState?.fleetPause && (
              <Typography variant="caption" color="text.secondary">
                {headerState.fleetPause}
              </Typography>
            )}
          </Stack>
        </Stack>
        <Stack direction="row" spacing={1} alignItems="center">
          <Chip size="small" label={text(account.provider)} />
          {account.sandboxMode === true && (
            <Chip size="small" label="Sandbox" />
          )}
          {account.trialAccount === true && (
            <Chip size="small" label="Trial" />
          )}
          {telnyx && hasDuplicateReceiver(strings(provisioning.warnings)) && (
            <Chip
              size="small"
              color="warning"
              label={warningLabel(DUPLICATE_RECEIVER)}
            />
          )}
          <Readiness
            account={{
              provisioning: {
                ...readiness,
                ...(inspection.inspectedAt
                  ? {
                      inspectedAt: inspection.inspectedAt,
                      ready: inspection.ready,
                    }
                  : {}),
              },
            }}
          />
          <Button
            disabled={checking || !canInspectConnection(account)}
            onClick={inspect}
          >
            {checking ? "Checking…" : "Check connection"}
          </Button>
        </Stack>
      </Stack>
      <Tabs
        value={section}
        onChange={(_, next: Section) => setSection(next)}
        variant="scrollable"
        scrollButtons="auto"
        aria-label="ESP account sections"
      >
        {tabs.map((tab) => (
          <Tab
            key={tab.id}
            value={tab.id}
            label={tab.label}
            id={`account-tab-${tab.id}`}
            aria-controls={`account-panel-${tab.id}`}
          />
        ))}
      </Tabs>
      {error && <Alert severity="error">{error}</Alert>}
      <Box
        role="tabpanel"
        id={`account-panel-${section}`}
        aria-labelledby={`account-tab-${section}`}
        sx={{ minWidth: 0 }}
      >
        {section === "overview" && (
          <Stack spacing={2}>
            <DataTable
              label="ESP account overview"
              data={[account]}
              columns={[
                { label: "Provider", render: (item) => text(item.provider) },
                { label: "Saved state", render: (item) => text(item.status) },
                { label: "Added", render: (item) => date(item.createdAt) },
                {
                  label: "Last checked",
                  render: () =>
                    invalidated
                      ? "Check required"
                      : date(inspection.inspectedAt),
                },
              ]}
            />
            <Typography variant="subtitle2">Readiness</Typography>
            {findings.length > 0 && (
              <Box component="ul" sx={{ m: 0, pl: 3 }}>
                {findings.map((finding) => (
                  <Typography component="li" variant="body2" key={finding}>
                    {finding.replace(/_/g, " ")}
                  </Typography>
                ))}
              </Box>
            )}
            <DataTable
              label="Account readiness checks"
              data={[
                {
                  id: "credential",
                  check: "Sending credential stored",
                  result: record(inspection.key).credentialStored,
                },
                {
                  id: "key",
                  check: "Provider key present",
                  result: record(inspection.key).present,
                },
                {
                  id: "restricted",
                  check: "Mail-send-only key",
                  result: record(inspection.key).restricted,
                },
                {
                  id: "webhook",
                  check: "Event webhook ready",
                  result: webhook.ready,
                },
                {
                  id: "signed",
                  check: "Webhook signature",
                  result: webhook.signed,
                },
              ]}
              columns={[
                { label: "Check", render: (item) => text(item.check) },
                {
                  label: "Verification",
                  render: (item) => {
                    if (item.result === true) return "Verified";
                    if (item.result === false) return "Not verified";
                    return "Unknown";
                  },
                },
              ]}
            />
            <DataTable
              label="Account activity summary"
              data={[summary ?? {}]}
              columns={[
                {
                  label: "Attempts (30d)",
                  render: (item) =>
                    deliveryMetricValue(item, "sends", summaryState),
                },
                {
                  label: "Delivered (30d)",
                  render: (item) =>
                    deliveryMetricValue(item, "delivered", summaryState),
                },
                {
                  label: "Deliverability (30d)",
                  render: (item) =>
                    deliveryMetricValue(
                      item,
                      "deliverabilityRate",
                      summaryState,
                    ),
                },
                {
                  label: "Bounced (30d)",
                  render: (item) =>
                    deliveryMetricValue(item, "bounced", summaryState),
                },
                {
                  label: "Complaints (30d)",
                  render: (item) =>
                    deliveryMetricValue(item, "complaints", summaryState),
                },
              ]}
            />
            <Button
              sx={{ alignSelf: "flex-start" }}
              onClick={() => setSection("activity")}
            >
              Open observed activity
            </Button>
          </Stack>
        )}
        {section === "configuration" && (
          <Stack spacing={2}>
            <Stack direction="row" spacing={1} alignItems="center">
              <Typography variant="h6">Configuration</Typography>
              <Button disabled={!editable} onClick={() => setEditing(true)}>
                Edit account
              </Button>
            </Stack>
            <DataTable
              label="Saved account configuration"
              data={[account]}
              columns={[
                ...(telnyx
                  ? []
                  : [
                      {
                        label: "Region",
                        render: (item: RecordValue) => text(item.region),
                      },
                      {
                        label: "Provider subuser",
                        render: (item: RecordValue) => value(item.username),
                      },
                    ]),
                {
                  label: "Management credential",
                  render: (item) =>
                    item.hasManagementKey === true ? "Saved" : "Not saved",
                },
                {
                  label: "Sending credential",
                  render: (item) =>
                    item.hasApiKey === true ? "Saved" : "Not saved",
                },
              ]}
            />
            <Typography variant="body2">
              Callback URL: {text(account.callbackBaseUrl)}
            </Typography>
            <Typography variant="body2">
              Sender emails:{" "}
              {strings(account.senderEmails).join(", ") || "None"}
            </Typography>
            {manualWebhook && (
              <Stack direction="row" spacing={1} alignItems="center">
                <Typography variant="body2">
                  Webhook URL: {value(account.callbackUrl)}
                </Typography>
                <Chip
                  size="small"
                  label={
                    account.hasWebhookKey === true
                      ? "Webhook key saved"
                      : "Webhook key not saved"
                  }
                />
              </Stack>
            )}
            {apiWebhook && (
              <>
                <Typography variant="subtitle2">
                  Signed event webhook
                </Typography>
                <DataTable
                  label="Signed webhook readiness"
                  data={[webhook]}
                  columns={[
                    {
                      label: "Ready",
                      render: (item) => {
                        if (item.ready === undefined) return "Unknown";
                        return item.ready === true ? "Verified" : "Not ready";
                      },
                    },
                    {
                      label: "Signature",
                      render: (item) => {
                        if (item.signed === undefined) return "Unknown";
                        return item.signed === true
                          ? "Verified"
                          : "Not verified";
                      },
                    },
                    { label: "URL", render: (item) => value(item.url) },
                  ]}
                />
                <Stack direction="row" useFlexGap flexWrap="wrap" spacing={1}>
                  <Button
                    disabled={!providerAllowed}
                    onClick={() => setOperation({ kind: "webhook" })}
                  >
                    Set up signed webhook…
                  </Button>
                  <Button
                    disabled={!providerAllowed}
                    onClick={() => setOperation({ kind: "sender" })}
                  >
                    Verify sender identity…
                  </Button>
                  {!providerAllowed && (
                    <Chip
                      size="small"
                      label="Provider changes not authorized"
                    />
                  )}
                </Stack>
              </>
            )}
          </Stack>
        )}
        {section === "capacity" && (
          <AccountCapacity
            workspaceId={workspaceId}
            apiBase={apiBase}
            account={account}
            onComplete={onComplete}
          />
        )}
        {section === "provider" && (
          <ProviderSettings
            workspaceId={workspaceId}
            apiBase={apiBase}
            account={account}
            onComplete={onComplete}
          />
        )}
        {section === "ips" && (
          <IpResources {...props} accountId={text(account.id)} kind="ips" />
        )}
        {section === "pools" && (
          <IpResources {...props} accountId={text(account.id)} kind="pools" />
        )}
        {section === "activity" && (
          <AccountActivity
            workspaceId={workspaceId}
            apiBase={apiBase}
            accountId={text(account.id)}
          />
        )}
      </Box>
      {editing && (
        <AccountEditor
          workspaceId={workspaceId}
          apiBase={apiBase}
          account={account}
          onClose={() => setEditing(false)}
          onComplete={async () => {
            invalidate();
            await onComplete();
          }}
        />
      )}
      {operation && (
        <AccountOperations
          workspaceId={workspaceId}
          apiBase={apiBase}
          account={account}
          operation={operation.kind}
          onClose={() => setOperation(null)}
          onComplete={async () => {
            setChecked(null);
            setInvalidated(true);
            await onComplete();
          }}
        />
      )}
    </Stack>
  );
}

type FleetPending =
  | { kind: "account"; row: FleetRow; action: FleetAction }
  | { kind: "bulk"; action: FleetBulkAction };

const fleetColumns: { key: FleetSortKey; label: string }[] = [
  { key: "name", label: "Name" },
  { key: "provider", label: "Provider" },
  { key: "state", label: "State" },
  { key: "health", label: "Health" },
  { key: "readiness", label: "Readiness" },
  { key: "capacity", label: "Capacity" },
  { key: "sent", label: "Sent 24 h" },
  { key: "refused", label: "Refused 24 h" },
  { key: "deferred", label: "Deferred" },
  { key: "accepted", label: "Last accepted" },
];

const stickyActions = {
  position: "sticky",
  right: 0,
  zIndex: 1,
  bgcolor: "background.paper",
  borderLeft: 1,
  borderColor: "divider",
} as const;

const healthColors: Record<
  HealthState,
  "default" | "success" | "warning" | "error"
> = {
  ok: "success",
  degraded: "warning",
  open: "error",
  half_open: "warning",
  suspended: "error",
};

function FleetTable({
  accounts,
  summaries,
  healthState,
  unrouted,
  workspaceId,
  apiBase,
  onComplete,
}: {
  accounts: RecordValue[];
  summaries: Map<string, RecordValue>;
  healthState: "loading" | "unavailable" | "ready";
  unrouted: number | null;
  workspaceId: string;
  apiBase: string;
  onComplete: () => Promise<void>;
}) {
  const queryClient = useQueryClient();
  const { authMode, memberRoles } = useAppStorePick([
    "authMode",
    "memberRoles",
  ]);
  const canManage = canManageHeldMailboxes(
    authMode ?? "",
    memberRoles,
    workspaceId,
  );
  const fleet = useFleet(apiBase, workspaceId);
  const [filters, setFilters] = useState<FleetFilters>(noFilters);
  const [sort, setSort] = useState<{
    key: FleetSortKey;
    direction: SortDirection;
  }>({ key: "name", direction: "asc" });
  const [pending, setPending] = useState<FleetPending | null>(null);
  const [reason, setReason] = useState("");
  const allRows = buildFleetRows(accounts, fleet.data, unrouted);
  const visible = sortFleetRows(
    filterFleetRows(allRows, filters),
    sort.key,
    sort.direction,
  );
  let fallback = "Unknown";
  if (fleet.isError) fallback = "Unavailable";
  else if (fleet.isPending) fallback = "Loading";
  const cell = (row: FleetRow, render: (truck: FleetTruck) => ReactNode) => {
    if (row.unrouted !== null) return "";
    return row.truck ? render(row.truck) : fallback;
  };
  const ask = (next: FleetPending) => {
    setReason("");
    setPending(next);
  };
  const refresh = async () => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: ["workspace-fleet", apiBase, workspaceId],
      }),
      onComplete(),
    ]);
  };
  const submit = async () => {
    if (!pending) return;
    if (pending.kind === "account") {
      await axios.put(
        `${apiBase}/api/publications/infrastructure/accounts/state`,
        buildAccountStateBody({
          workspaceId,
          accountId: pending.row.id,
          action: pending.action,
          reason,
        }),
      );
    } else {
      await axios.put(
        `${apiBase}/api/publications/infrastructure/fleet/state`,
        buildFleetStateBody({ workspaceId, action: pending.action, reason }),
      );
    }
    setPending(null);
    await refresh();
  };
  const denied = canManage ? "" : "Admin or Workspace Manager only";
  return (
    <Stack spacing={1.5}>
      <Stack
        direction="row"
        spacing={1}
        useFlexGap
        flexWrap="wrap"
        alignItems="center"
      >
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
          label="Provider"
          value={filters.provider}
          onChange={(event) =>
            setFilters({ ...filters, provider: event.target.value })
          }
          sx={{ width: 150 }}
        >
          <MenuItem value="">All</MenuItem>
          {providerOptions(allRows).map((provider) => (
            <MenuItem key={provider} value={provider}>
              {provider}
            </MenuItem>
          ))}
        </TextField>
        <TextField
          select
          size="small"
          label="State"
          value={filters.state}
          onChange={(event) =>
            setFilters({
              ...filters,
              state:
                OPERATOR_STATES.find((state) => state === event.target.value) ??
                "",
            })
          }
          sx={{ width: 150 }}
        >
          <MenuItem value="">All</MenuItem>
          {OPERATOR_STATES.map((state) => (
            <MenuItem key={state} value={state}>
              {stateLabels[state]}
            </MenuItem>
          ))}
        </TextField>
        <Box sx={{ flexGrow: 1 }} />
        {denied && (
          <Typography variant="caption" color="text.secondary">
            {denied}
          </Typography>
        )}
        <Button
          variant="outlined"
          color="warning"
          disabled={!canManage}
          onClick={() => ask({ kind: "bulk", action: "pause_all" })}
        >
          {bulkLabels.pause_all}
        </Button>
        <Button
          variant="outlined"
          disabled={!canManage}
          onClick={() => ask({ kind: "bulk", action: "resume_all" })}
        >
          {bulkLabels.resume_all}
        </Button>
      </Stack>
      {fleet.isError && (
        <Alert
          severity="warning"
          action={
            <Button color="inherit" onClick={() => void fleet.refetch()}>
              Retry
            </Button>
          }
        >
          Fleet unavailable: {errorText(fleet.error)}
        </Alert>
      )}
      <TableContainer sx={{ maxWidth: "100%", overflowX: "auto" }}>
        <Table
          size="small"
          aria-label="Workspace ESP accounts"
          sx={{ minWidth: 520 }}
        >
          <TableHead>
            <TableRow>
              {fleetColumns.map((column) => (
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
              <TableCell>Added</TableCell>
              <TableCell>Attempts (30d)</TableCell>
              <TableCell>Delivered (30d)</TableCell>
              <TableCell>Deliverability (30d)</TableCell>
              <TableCell>Bounced (30d)</TableCell>
              <TableCell>Complaints (30d)</TableCell>
              <TableCell sx={stickyActions}>Actions</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {visible.map((row) => {
              const account = accounts.find((item) => item.id === row.id);
              const summary = summaries.get(row.id);
              const isUnrouted = row.unrouted !== null;
              return (
                <TableRow key={row.id}>
                  <TableCell component="th" scope="row">
                    {isUnrouted ? (
                      row.name
                    ) : (
                      <Link href={`/workspace/esp-accounts/${row.id}`}>
                        {row.name}
                      </Link>
                    )}
                  </TableCell>
                  <TableCell>
                    <Stack direction="row" spacing={1} alignItems="center">
                      <span>{row.provider}</span>
                      {row.sandbox && <Chip size="small" label="Sandbox" />}
                      {row.trial && <Chip size="small" label="Trial" />}
                    </Stack>
                  </TableCell>
                  <TableCell>
                    {cell(row, (truck) => {
                      const chip = stateChip(truck);
                      return (
                        <Stack spacing={0.5} alignItems="flex-start">
                          <Chip size="small" label={chip.label} />
                          {chip.fleetPause && (
                            <Typography
                              variant="caption"
                              color="text.secondary"
                            >
                              {chip.fleetPause}
                            </Typography>
                          )}
                        </Stack>
                      );
                    })}
                  </TableCell>
                  <TableCell>
                    {cell(row, (truck) => (
                      <Stack spacing={0.5} alignItems="flex-start">
                        <Chip
                          size="small"
                          color={healthColors[truck.health.health]}
                          label={healthLabels[truck.health.health]}
                        />
                        {truck.health.since && (
                          <Typography variant="caption" color="text.secondary">
                            {date(truck.health.since)}
                          </Typography>
                        )}
                        {degradedScopeCount(truck) > 0 && (
                          <Typography variant="caption" color="text.secondary">
                            {degradedScopeCount(truck)} domain not ok
                          </Typography>
                        )}
                      </Stack>
                    ))}
                  </TableCell>
                  <TableCell>
                    {cell(row, (truck) => (
                      <Stack spacing={0.5} alignItems="flex-start">
                        <Chip
                          size="small"
                          color={
                            readinessLabel(truck) === "Ready"
                              ? "success"
                              : "default"
                          }
                          label={readinessLabel(truck)}
                        />
                        {truck.readiness.inspectedAt && (
                          <Typography variant="caption" color="text.secondary">
                            {date(truck.readiness.inspectedAt)}
                          </Typography>
                        )}
                        {fleetFlags(truck).map((flag) => (
                          <Chip
                            key={flag.key}
                            size="small"
                            color={flag.color}
                            label={flag.label}
                          />
                        ))}
                      </Stack>
                    ))}
                  </TableCell>
                  <TableCell>
                    {cell(row, (truck) => capacityLabel(truck.capacity))}
                  </TableCell>
                  <TableCell>
                    {cell(row, (truck) => countLabel(truck.sent24h))}
                  </TableCell>
                  <TableCell>
                    {cell(row, (truck) => countLabel(truck.refused24h))}
                  </TableCell>
                  <TableCell>
                    {cell(row, (truck) =>
                      truck.health.deferUntil
                        ? date(truck.health.deferUntil)
                        : "",
                    )}
                  </TableCell>
                  <TableCell>
                    {cell(row, (truck) => date(truck.lastAcceptedAt))}
                  </TableCell>
                  <TableCell>
                    {isUnrouted ? "" : date(account?.createdAt)}
                  </TableCell>
                  <TableCell>
                    {row.unrouted !== null
                      ? row.unrouted.toLocaleString()
                      : deliveryMetricValue(summary, "sends", healthState)}
                  </TableCell>
                  <TableCell>
                    {deliveryMetricValue(summary, "delivered", healthState)}
                  </TableCell>
                  <TableCell>
                    {deliveryMetricValue(
                      summary,
                      "deliverabilityRate",
                      healthState,
                    )}
                  </TableCell>
                  <TableCell>
                    {deliveryMetricValue(summary, "bounced", healthState)}
                  </TableCell>
                  <TableCell>
                    {deliveryMetricValue(summary, "complaints", healthState)}
                  </TableCell>
                  <TableCell sx={stickyActions}>
                    {cell(row, (truck) => (
                      <Stack direction="row" spacing={0.5}>
                        {availableActions(truck.state).map((action) => (
                          <Button
                            key={action}
                            size="small"
                            color={action === "retire" ? "error" : "primary"}
                            disabled={!canManage}
                            onClick={() =>
                              ask({ kind: "account", row, action })
                            }
                          >
                            {actionLabels[action]}
                          </Button>
                        ))}
                      </Stack>
                    ))}
                  </TableCell>
                </TableRow>
              );
            })}
            {!visible.length && (
              <TableRow>
                <TableCell colSpan={fleetColumns.length + 7}>
                  No records
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </TableContainer>
      {pending && (
        <EditorDialog
          title={
            pending.kind === "account"
              ? `${actionLabels[pending.action]} · ${pending.row.name}`
              : bulkLabels[pending.action]
          }
          action={
            pending.kind === "account"
              ? actionLabels[pending.action]
              : bulkLabels[pending.action]
          }
          confirmation={
            pending.kind === "account"
              ? actionConfirmations[pending.action]
              : bulkConfirmations[pending.action]
          }
          onClose={() => setPending(null)}
          onSubmit={submit}
        >
          <TextField
            size="small"
            label="Reason"
            value={reason}
            inputProps={{ maxLength: REASON_MAX }}
            onChange={(event) => setReason(event.target.value)}
          />
        </EditorDialog>
      )}
    </Stack>
  );
}

function EspAccountsContent(props: InfrastructureProps) {
  const { infrastructure, accountId, workspaceId, apiBase, onComplete } = props;
  const [creating, setCreating] = useState(false);
  const accounts = rows(infrastructure.accounts);
  const selected = accounts.find((account) => account.id === accountId);
  const health = useDeliveryHealth(apiBase, workspaceId);
  const healthState = health.isError
    ? "unavailable"
    : health.isPending
      ? "loading"
      : "ready";
  const summaries = new Map(
    rows(health.data?.accounts).map((summary) => [
      text(summary.accountId),
      summary,
    ]),
  );
  const unrouted = health.data?.unrouted;

  if (accountId) {
    if (!selected)
      return <Alert severity="warning">ESP account not found</Alert>;
    return (
      <Stack spacing={2}>
        {health.isError && (
          <Alert severity="warning">
            Activity summary unavailable: {errorText(health.error)}
          </Alert>
        )}
        <AccountDetails
          key={accountId}
          {...props}
          account={selected}
          summary={summaries.get(accountId)}
          summaryState={healthState}
        />
      </Stack>
    );
  }
  return (
    <Stack spacing={2}>
      <Stack direction="row" justifyContent="space-between" alignItems="center">
        <Typography component="h1" variant="h2">
          ESP accounts
        </Typography>
        <Button variant="contained" onClick={() => setCreating(true)}>
          Add account
        </Button>
      </Stack>
      {health.isError && (
        <Alert severity="warning">
          Activity summary unavailable: {errorText(health.error)}
        </Alert>
      )}
      <FleetTable
        accounts={accounts}
        summaries={summaries}
        healthState={healthState}
        unrouted={typeof unrouted === "number" ? unrouted : null}
        workspaceId={workspaceId}
        apiBase={apiBase}
        onComplete={onComplete}
      />
      <RoutingEditor
        workspaceId={workspaceId}
        apiBase={apiBase}
        infrastructure={infrastructure}
        onComplete={onComplete}
      />
      {creating && (
        <AccountEditor
          workspaceId={workspaceId}
          apiBase={apiBase}
          onComplete={onComplete}
          onClose={() => setCreating(false)}
        />
      )}
    </Stack>
  );
}

export default function EspAccounts(props: InfrastructureProps) {
  const { workspaceId, accountId } = props;
  return (
    <Box sx={{ minWidth: 0, maxWidth: "100%" }}>
      <EspAccountsContent
        key={`${workspaceId}:${accountId ?? "list"}`}
        {...props}
      />
    </Box>
  );
}
