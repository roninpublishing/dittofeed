import {
  Alert,
  Button,
  Chip,
  MenuItem,
  Paper,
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
import { useQuery, useQueryClient } from "@tanstack/react-query";
import axios from "axios";
import { useRouter } from "next/router";
import { useState } from "react";

import {
  canSaveToken,
  canStartOauth,
  connectionAccountLabel,
  connectionActions,
  connectionErrorLabel,
  connectionMethodLabel,
  connectionStatusLabel,
  DNS_RETURN_PATH,
  DnsConnection,
  DnsConnectionsView,
  dnsErrorMessage,
  DnsTestResult,
  parseDnsConnections,
  parseDnsTest,
  parseOauthReturn,
} from "./dnsState";
import { date, EditorDialog } from "./infrastructureShared";

// shared query
export function dnsConnectionsKey(workspaceId: string) {
  return ["dns-connections", workspaceId];
}

export function useDnsConnections(apiBase: string, workspaceId: string) {
  return useQuery({
    queryKey: dnsConnectionsKey(workspaceId),
    enabled: Boolean(workspaceId),
    staleTime: 15_000,
    queryFn: async ({ signal }) => {
      const response = await axios.get<{ data: unknown }>(
        `${apiBase}/api/publications/infrastructure/dns/connections`,
        { params: { workspaceId }, signal },
      );
      return parseDnsConnections(response.data.data);
    },
  });
}

// requests
const dnsBase = (apiBase: string) =>
  `${apiBase}/api/publications/infrastructure/dns`;

async function guarded<T>(request: () => Promise<T>): Promise<T> {
  try {
    return await request();
  } catch (failure) {
    throw new Error(dnsErrorMessage(failure));
  }
}

export async function startOauth(
  apiBase: string,
  workspaceId: string,
  target: { name?: string; connectionId?: string },
): Promise<void> {
  const response = await guarded(() =>
    axios.post<{ data: { authorizeUrl?: unknown } }>(
      `${dnsBase(apiBase)}/oauth/start`,
      { workspaceId, ...target, returnTo: DNS_RETURN_PATH },
    ),
  );
  const url = response.data.data.authorizeUrl;
  if (typeof url !== "string" || url === "") {
    throw new Error("Authorization unavailable");
  }
  window.location.assign(url);
}

// dialogs
type Dialog =
  | { kind: "oauth" }
  | { kind: "token" }
  | { kind: "rename"; connection: DnsConnection }
  | { kind: "replace"; connection: DnsConnection }
  | { kind: "account"; connection: DnsConnection; result: DnsTestResult }
  | { kind: "disconnect"; connection: DnsConnection };

function ConnectionForms({
  dialog,
  view,
  apiBase,
  workspaceId,
  onChanged,
  onClose,
}: {
  dialog: Dialog;
  view: DnsConnectionsView;
  apiBase: string;
  workspaceId: string;
  onChanged: () => Promise<void>;
  onClose: () => void;
}) {
  const [name, setName] = useState(
    dialog.kind === "rename" ? dialog.connection.name : "",
  );
  const [token, setToken] = useState("");
  const [accountId, setAccountId] = useState(
    dialog.kind === "account" ? dialog.connection.accountId ?? "" : "",
  );
  const endpoint = `${dnsBase(apiBase)}/connections`;
  const save = async (
    body: Record<string, unknown>,
    method: "post" | "put",
  ) => {
    await guarded(() =>
      method === "post"
        ? axios.post(endpoint, { workspaceId, ...body })
        : axios.put(endpoint, { workspaceId, ...body }),
    );
    await onChanged();
    onClose();
  };
  switch (dialog.kind) {
    case "oauth":
      return (
        <EditorDialog
          title="Connect with Cloudflare"
          action="Continue"
          onClose={onClose}
          disabled={!canStartOauth(view, name)}
          onSubmit={() =>
            startOauth(apiBase, workspaceId, { name: name.trim() })
          }
        >
          <TextField
            size="small"
            label="Name"
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </EditorDialog>
      );
    case "token":
      return (
        <EditorDialog
          title="Add API token"
          action="Add"
          onClose={onClose}
          disabled={!canSaveToken(name, token)}
          onSubmit={() =>
            save({ name: name.trim(), token: token.trim() }, "post")
          }
        >
          {view.requiredPermissions.length > 0 && (
            <Typography variant="body2">
              Required permissions: {view.requiredPermissions.join(", ")}
            </Typography>
          )}
          <TextField
            size="small"
            label="Name"
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
          <TextField
            size="small"
            label="API token"
            type="password"
            autoComplete="off"
            value={token}
            onChange={(event) => setToken(event.target.value)}
          />
        </EditorDialog>
      );
    case "rename":
      return (
        <EditorDialog
          title="Rename connection"
          onClose={onClose}
          disabled={
            name.trim() === "" || name.trim() === dialog.connection.name
          }
          onSubmit={() =>
            save(
              { connectionId: dialog.connection.id, name: name.trim() },
              "put",
            )
          }
        >
          <TextField
            size="small"
            label="Name"
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </EditorDialog>
      );
    case "replace":
      return (
        <EditorDialog
          title="Replace token"
          onClose={onClose}
          disabled={token.trim() === ""}
          onSubmit={() =>
            save(
              { connectionId: dialog.connection.id, token: token.trim() },
              "put",
            )
          }
        >
          <TextField
            size="small"
            label="API token"
            type="password"
            autoComplete="off"
            value={token}
            onChange={(event) => setToken(event.target.value)}
          />
        </EditorDialog>
      );
    case "account":
      return (
        <EditorDialog
          title="Switch account"
          onClose={onClose}
          disabled={
            accountId === "" || accountId === dialog.connection.accountId
          }
          onSubmit={() =>
            save({ connectionId: dialog.connection.id, accountId }, "put")
          }
        >
          <TextField
            select
            size="small"
            label="Account"
            value={accountId}
            onChange={(event) => setAccountId(event.target.value)}
          >
            {dialog.result.accountList.map((item) => (
              <MenuItem key={item.id} value={item.id}>
                {item.name}
              </MenuItem>
            ))}
          </TextField>
        </EditorDialog>
      );
    case "disconnect":
      return (
        <EditorDialog
          title="Disconnect"
          action="Disconnect"
          onClose={onClose}
          confirmation={`Disconnect ${dialog.connection.name}? Credentials are deleted. Published records stay.`}
          onSubmit={async () => {
            await guarded(() =>
              axios.post(`${endpoint}/disconnect`, {
                workspaceId,
                connectionId: dialog.connection.id,
                confirm: true,
              }),
            );
            await onChanged();
            onClose();
          }}
        >
          <Typography>{dialog.connection.name}</Typography>
        </EditorDialog>
      );
    default:
      return null;
  }
}

// section
export default function DnsConnections({
  apiBase,
  workspaceId,
}: {
  apiBase: string;
  workspaceId: string;
}) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const query = useDnsConnections(apiBase, workspaceId);
  const view = query.data;
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [tests, setTests] = useState<Record<string, DnsTestResult | string>>(
    {},
  );
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [returnDismissed, setReturnDismissed] = useState(false);
  const oauthReturn = returnDismissed ? null : parseOauthReturn(router.query);
  const refresh = async () => {
    await queryClient.invalidateQueries({
      queryKey: dnsConnectionsKey(workspaceId),
    });
  };
  const test = async (connection: DnsConnection) => {
    setBusy(connection.id);
    setError(null);
    try {
      const response = await guarded(() =>
        axios.post<{ data: unknown }>(`${dnsBase(apiBase)}/connections/test`, {
          workspaceId,
          connectionId: connection.id,
        }),
      );
      const result = parseDnsTest(response.data.data);
      setTests((current) => ({ ...current, [connection.id]: result }));
      return result;
    } catch (failure) {
      const message = dnsErrorMessage(failure);
      setTests((current) => ({ ...current, [connection.id]: message }));
      return null;
    } finally {
      setBusy(null);
    }
  };
  const switchAccount = async (connection: DnsConnection) => {
    const result = await test(connection);
    if (result) setDialog({ kind: "account", connection, result });
  };
  const reconnect = async (connection: DnsConnection) => {
    setBusy(connection.id);
    setError(null);
    try {
      await startOauth(apiBase, workspaceId, { connectionId: connection.id });
    } catch (failure) {
      setError(dnsErrorMessage(failure));
      setBusy(null);
    }
  };
  const canChange = view?.canChange === true;
  return (
    <Paper
      id="dns-connections"
      variant="outlined"
      sx={{ p: 2, borderRadius: 1, minWidth: 0 }}
    >
      <Stack spacing={1.5}>
        <Stack
          direction="row"
          justifyContent="space-between"
          alignItems="center"
          spacing={1}
          flexWrap="wrap"
        >
          <Typography component="h2" variant="h6">
            DNS connections
          </Typography>
          <Stack direction="row" spacing={1}>
            <Button
              disabled={!view || !canChange || !view.oauthAvailable}
              onClick={() => setDialog({ kind: "oauth" })}
            >
              Connect with Cloudflare
            </Button>
            <Button
              disabled={!view || !canChange}
              onClick={() => setDialog({ kind: "token" })}
            >
              Add API token
            </Button>
          </Stack>
        </Stack>
        {oauthReturn && (
          <Alert
            severity={oauthReturn.severity}
            onClose={() => setReturnDismissed(true)}
          >
            {oauthReturn.message}
          </Alert>
        )}
        {query.isError && (
          <Alert severity="error">{dnsErrorMessage(query.error)}</Alert>
        )}
        {error && <Alert severity="error">{error}</Alert>}
        <TableContainer>
          <Table size="small" aria-label="DNS connections">
            <TableHead>
              <TableRow>
                <TableCell>Name</TableCell>
                <TableCell>Method</TableCell>
                <TableCell>Account</TableCell>
                <TableCell>Last 4</TableCell>
                <TableCell>Status</TableCell>
                <TableCell>Connected</TableCell>
                <TableCell>Connected by</TableCell>
                <TableCell align="right">Actions</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {view?.connections.flatMap((connection) => {
                const actions = connectionActions(connection, view);
                const result = tests[connection.id];
                const working = busy === connection.id;
                const lastError = connectionErrorLabel(connection.lastError);
                return [
                  <TableRow key={connection.id} hover>
                    <TableCell>{connection.name}</TableCell>
                    <TableCell>
                      {connectionMethodLabel(connection.method)}
                    </TableCell>
                    <TableCell>{connectionAccountLabel(connection)}</TableCell>
                    <TableCell>{connection.last4}</TableCell>
                    <TableCell>
                      <Chip
                        size="small"
                        variant="outlined"
                        color={
                          connection.status === "active" ? "default" : "warning"
                        }
                        label={connectionStatusLabel(connection.status)}
                      />
                      {lastError !== "" && (
                        <Typography variant="caption" display="block">
                          {lastError}
                        </Typography>
                      )}
                    </TableCell>
                    <TableCell>{date(connection.connectedAt)}</TableCell>
                    <TableCell>{connection.connectedBy}</TableCell>
                    <TableCell align="right">
                      <Stack
                        direction="row"
                        spacing={0.5}
                        justifyContent="flex-end"
                        flexWrap="wrap"
                        useFlexGap
                      >
                        <Button
                          size="small"
                          disabled={!actions.test || working}
                          onClick={() => void test(connection)}
                        >
                          {working ? "Testing…" : "Test"}
                        </Button>
                        <Button
                          size="small"
                          disabled={!actions.rename || working}
                          onClick={() =>
                            setDialog({ kind: "rename", connection })
                          }
                        >
                          Rename
                        </Button>
                        <Button
                          size="small"
                          disabled={!actions.switchAccount || working}
                          onClick={() => void switchAccount(connection)}
                        >
                          Switch account
                        </Button>
                        {connection.method === "token" && (
                          <Button
                            size="small"
                            disabled={!actions.replaceToken || working}
                            onClick={() =>
                              setDialog({ kind: "replace", connection })
                            }
                          >
                            Replace token
                          </Button>
                        )}
                        {connection.status === "needs_reconnect" &&
                          connection.method === "oauth" && (
                            <Button
                              size="small"
                              disabled={!actions.reconnect || working}
                              onClick={() => void reconnect(connection)}
                            >
                              Reconnect
                            </Button>
                          )}
                        <Button
                          size="small"
                          color="error"
                          disabled={!actions.disconnect || working}
                          onClick={() =>
                            setDialog({ kind: "disconnect", connection })
                          }
                        >
                          Disconnect
                        </Button>
                      </Stack>
                    </TableCell>
                  </TableRow>,
                  ...(result === undefined
                    ? []
                    : [
                        <TableRow key={`${connection.id}:test`}>
                          <TableCell colSpan={8}>
                            {typeof result === "string" ? (
                              <Alert severity="error">{result}</Alert>
                            ) : (
                              <Alert severity={result.ok ? "success" : "error"}>
                                {result.ok ? "OK" : "Failed"}
                                {result.account
                                  ? ` · ${result.account.name}`
                                  : ""}
                                {` · ${result.accounts} ${
                                  result.accounts === 1 ? "account" : "accounts"
                                }`}
                                {result.zones === null
                                  ? ""
                                  : ` · ${result.zones} ${
                                      result.zones === 1 ? "zone" : "zones"
                                    }`}
                                {result.error ? ` · ${result.error}` : ""}
                              </Alert>
                            )}
                          </TableCell>
                        </TableRow>,
                      ]),
                ];
              })}
              {view && !view.connections.length && (
                <TableRow>
                  <TableCell colSpan={8}>No connections</TableCell>
                </TableRow>
              )}
              {!view && !query.isError && (
                <TableRow>
                  <TableCell colSpan={8}>Loading</TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </TableContainer>
      </Stack>
      {dialog && view && (
        <ConnectionForms
          dialog={dialog}
          view={view}
          apiBase={apiBase}
          workspaceId={workspaceId}
          onChanged={refresh}
          onClose={() => setDialog(null)}
        />
      )}
    </Paper>
  );
}
