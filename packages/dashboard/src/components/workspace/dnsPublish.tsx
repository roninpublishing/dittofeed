import {
  Alert,
  Button,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  MenuItem,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TextField,
  Typography,
} from "@mui/material";
import { useQueryClient } from "@tanstack/react-query";
import axios from "axios";
import { useCallback, useEffect, useRef, useState } from "react";

import { useDnsConnections } from "./dnsConnections";
import {
  applySummary,
  blockedReasonLabel,
  candidateLabel,
  dnsApplyBody,
  DnsApplyResult,
  dnsErrorMessage,
  DnsPlan,
  dnsPlanBody,
  dnsPlanModel,
  DnsPlanRecord,
  DnsTarget,
  isPartialFailure,
  parseDnsApply,
  parseDnsPlan,
  recordActionLabel,
  skippedLabel,
} from "./dnsState";
import { isPlanStale, planDialogActions } from "./providerSettingsState";

const dnsEndpoint = (apiBase: string) =>
  `${apiBase}/api/publications/infrastructure/dns`;

// record table
function RecordRows({ records }: { records: DnsPlanRecord[] }) {
  return (
    <TableContainer sx={{ maxHeight: 360 }}>
      <Table size="small" stickyHeader aria-label="DNS records">
        <TableHead>
          <TableRow>
            <TableCell>Name</TableCell>
            <TableCell>Type</TableCell>
            <TableCell>Current</TableCell>
            <TableCell>New</TableCell>
            <TableCell>Action</TableCell>
            <TableCell>Reason</TableCell>
          </TableRow>
        </TableHead>
        <TableBody>
          {records.map((item) => (
            <TableRow key={item.id}>
              <TableCell sx={{ overflowWrap: "anywhere" }}>
                {item.name}
              </TableCell>
              <TableCell>{item.type}</TableCell>
              <TableCell
                sx={{
                  overflowWrap: "anywhere",
                  fontFamily: "monospace",
                  fontSize: 12,
                }}
              >
                {item.current ?? ""}
              </TableCell>
              <TableCell
                sx={{
                  overflowWrap: "anywhere",
                  fontFamily: "monospace",
                  fontSize: 12,
                }}
              >
                {item.proposed ?? ""}
              </TableCell>
              <TableCell>
                <Chip
                  size="small"
                  variant="outlined"
                  color={item.action === "blocked" ? "warning" : "default"}
                  label={recordActionLabel(item.action)}
                />
              </TableCell>
              <TableCell>{blockedReasonLabel(item.reason)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </TableContainer>
  );
}

function PlanBody({
  plan,
  chosen,
  busy,
  onChoose,
  onClose,
}: {
  plan: DnsPlan;
  chosen: string;
  busy: boolean;
  onChoose: (connectionId: string) => void;
  onClose: () => void;
}) {
  const model = dnsPlanModel(plan, false);
  return (
    <>
      {model.view === "no_connections" && (
        <Alert
          severity="info"
          action={
            <Button
              color="inherit"
              size="small"
              onClick={() => {
                onClose();
                document
                  .getElementById("dns-connections")
                  ?.scrollIntoView({ block: "start" });
              }}
            >
              Connect
            </Button>
          }
        >
          Connect Cloudflare to publish
        </Alert>
      )}
      {model.view === "no_zone" && (
        <Alert severity="info">Not in a connected Cloudflare account</Alert>
      )}
      {model.view === "no_records" && (
        <Alert severity="info">No DNS records to publish</Alert>
      )}
      {model.view === "choose_connection" && (
        <TextField
          select
          size="small"
          label="Connection"
          value={chosen}
          disabled={busy}
          onChange={(event) => onChoose(event.target.value)}
        >
          {plan.candidates.map((item) => (
            <MenuItem key={item.connectionId} value={item.connectionId}>
              {candidateLabel(item)}
            </MenuItem>
          ))}
        </TextField>
      )}
      {model.view === "records" && (
        <>
          <Typography variant="body2">
            {plan.domain}
            {plan.zone ? ` · ${plan.zone.name}` : ""}
            {plan.connection ? ` · ${plan.connection.name}` : ""}
          </Typography>
          <RecordRows records={plan.records} />
        </>
      )}
      {plan.warnings.map((warning) => (
        <Alert key={warning} severity="warning">
          {warning}
        </Alert>
      ))}
      {plan.skippedConnections.length > 0 && (
        <Typography variant="body2" color="text.secondary">
          Skipped: {plan.skippedConnections.map(skippedLabel).join(", ")}
        </Typography>
      )}
    </>
  );
}

// dialog
function PublishDialog({
  apiBase,
  workspaceId,
  target,
  onComplete,
  onClose,
}: {
  apiBase: string;
  workspaceId: string;
  target: DnsTarget;
  onComplete: () => Promise<void>;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [plan, setPlan] = useState<DnsPlan | null>(null);
  const [chosen, setChosen] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [result, setResult] = useState<DnsApplyResult | null>(null);
  const chosenRef = useRef(chosen);
  chosenRef.current = chosen;
  const targetRef = useRef(target);
  targetRef.current = target;
  const replan = useCallback(
    async (connectionId: string | null) => {
      setLoading(true);
      setError(null);
      setStale(false);
      setPlan(null);
      try {
        const response = await axios.post<{ data: unknown }>(
          `${dnsEndpoint(apiBase)}/plan`,
          dnsPlanBody(workspaceId, targetRef.current, connectionId),
        );
        setPlan(parseDnsPlan(response.data.data));
      } catch (failure) {
        setError(dnsErrorMessage(failure));
      } finally {
        setLoading(false);
      }
    },
    [apiBase, workspaceId],
  );
  useEffect(() => {
    void replan(null);
  }, [replan]);
  const choose = (connectionId: string) => {
    setChosen(connectionId);
    void replan(connectionId);
  };
  const confirm = async () => {
    if (!plan) return;
    setBusy(true);
    setError(null);
    try {
      const response = await axios.put<{ data: unknown }>(
        dnsEndpoint(apiBase),
        dnsApplyBody(workspaceId, targetRef.current, plan),
      );
      setResult(parseDnsApply(response.data.data));
      await Promise.all([
        onComplete(),
        queryClient.invalidateQueries({
          queryKey: ["workspace-domain-matrix"],
        }),
        queryClient.invalidateQueries({ queryKey: ["publication-management"] }),
      ]);
    } catch (failure) {
      const partial = isPartialFailure(failure);
      setError(
        partial
          ? `${dnsErrorMessage(failure)}. Re-plan to continue`
          : dnsErrorMessage(failure),
      );
      setStale(isPlanStale(failure) || partial);
    } finally {
      setBusy(false);
    }
  };
  const model = plan ? dnsPlanModel(plan, stale) : null;
  const actions = planDialogActions({
    hasPlan: plan !== null,
    confirmable: model?.canConfirm ?? false,
    loading,
    busy,
    stale,
    failed: error !== null,
  });
  return (
    <Dialog
      open
      fullWidth
      maxWidth="md"
      aria-labelledby="dns-publish-title"
      onClose={busy ? undefined : onClose}
    >
      <DialogTitle id="dns-publish-title">Publish DNS</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 1 }}>
          {loading && <Typography>Loading</Typography>}
          {result && <Alert severity="success">{applySummary(result)}</Alert>}
          {plan && !result && (
            <PlanBody
              plan={plan}
              chosen={chosen}
              busy={busy || loading}
              onChoose={choose}
              onClose={onClose}
            />
          )}
          {error && <Alert severity="error">{error}</Alert>}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button color="inherit" disabled={busy} onClick={onClose}>
          {result ? "Close" : "Cancel"}
        </Button>
        {!result && actions.replan && (
          <Button
            disabled={actions.replanDisabled}
            onClick={() => void replan(chosenRef.current || null)}
          >
            {actions.replan}
          </Button>
        )}
        {!result && (
          <Button
            variant="contained"
            disabled={actions.confirmDisabled}
            onClick={() => void confirm()}
          >
            {busy ? "Publishing…" : "Confirm"}
          </Button>
        )}
      </DialogActions>
    </Dialog>
  );
}

// action
export default function PublishDns({
  apiBase,
  workspaceId,
  target,
  onComplete,
  size = "small",
}: {
  apiBase: string;
  workspaceId: string;
  target: DnsTarget;
  onComplete: () => Promise<void>;
  size?: "small" | "medium";
}) {
  const connections = useDnsConnections(apiBase, workspaceId);
  const [open, setOpen] = useState(false);
  if (connections.data?.canChange !== true) return null;
  return (
    <>
      <Button size={size} onClick={() => setOpen(true)}>
        Publish DNS
      </Button>
      {open && (
        <PublishDialog
          apiBase={apiBase}
          workspaceId={workspaceId}
          target={target}
          onComplete={onComplete}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}
