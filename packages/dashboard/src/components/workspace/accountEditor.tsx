import { FormControlLabel, MenuItem, Switch, TextField } from "@mui/material";
import axios from "axios";
import { useState } from "react";

import { RecordValue } from "../publications/settingsShared";
import {
  AccountProvider,
  buildAccountBody,
  webhookKeyError,
} from "./accountEditorState";
import {
  EditorDialog,
  InfrastructureProps,
  providers,
  strings,
} from "./infrastructureShared";

export default function AccountEditor({
  workspaceId,
  apiBase,
  account,
  onComplete,
  onClose,
}: Pick<InfrastructureProps, "workspaceId" | "apiBase" | "onComplete"> & {
  account?: RecordValue;
  onClose: () => void;
}) {
  const [name, setName] = useState(
    typeof account?.name === "string" ? account.name : "",
  );
  const [provider, setProvider] = useState<AccountProvider>(
    account?.provider === "Telnyx" ? "Telnyx" : "SendGrid",
  );
  const [region, setRegion] = useState(
    typeof account?.region === "string" ? account.region : "global",
  );
  const [username, setUsername] = useState(
    typeof account?.username === "string" ? account.username : "",
  );
  const [callbackBaseUrl, setCallbackBaseUrl] = useState(
    typeof account?.callbackBaseUrl === "string" ? account.callbackBaseUrl : "",
  );
  const [managementKey, setManagementKey] = useState("");
  const [sendingKey, setSendingKey] = useState("");
  const [webhookKey, setWebhookKey] = useState("");
  const [sandboxMode, setSandboxMode] = useState(
    account ? account.sandboxMode === true : true,
  );
  const [trialAccount, setTrialAccount] = useState(
    account?.trialAccount === true,
  );
  const [domains, setDomains] = useState(
    strings(account?.senderDomains).join("\n"),
  );
  const [emails, setEmails] = useState(
    strings(account?.senderEmails).join("\n"),
  );
  const telnyx = provider === "Telnyx";
  const keyError = telnyx ? webhookKeyError(webhookKey) : null;
  const clear = () => {
    setManagementKey("");
    setSendingKey("");
    setWebhookKey("");
  };
  return (
    <EditorDialog
      title={account ? `Edit ${name || "ESP account"}` : "Add ESP account"}
      action={account ? "Save account" : "Add account"}
      onClose={() => {
        clear();
        onClose();
      }}
      onSubmit={async () => {
        try {
          const built = buildAccountBody({
            workspaceId,
            ...(account && typeof account.id === "string"
              ? { id: account.id }
              : {}),
            provider,
            name,
            region,
            username,
            callbackBaseUrl,
            managementKey,
            apiKey: sendingKey,
            webhookKey,
            sandboxMode,
            trialAccount,
            domains,
            emails,
          });
          if (!built.ok) throw new Error(built.error);
          await axios.put(
            `${apiBase}/api/publications/infrastructure/accounts`,
            built.body,
          );
          clear();
          await onComplete();
          onClose();
        } finally {
          clear();
        }
      }}
    >
      <TextField
        size="small"
        label="Account name"
        required
        value={name}
        inputProps={{ maxLength: 256 }}
        onChange={(event) => setName(event.target.value)}
      />
      <TextField
        size="small"
        select
        label="Provider"
        value={provider}
        disabled={account !== undefined}
        onChange={(event) =>
          setProvider(event.target.value === "Telnyx" ? "Telnyx" : "SendGrid")
        }
      >
        {Object.entries(providers).map(([id, item]) => (
          <MenuItem key={id} value={id}>
            {item.label}
          </MenuItem>
        ))}
      </TextField>
      {!telnyx && (
        <>
          <TextField
            size="small"
            select
            label="Region"
            value={region}
            onChange={(event) => setRegion(event.target.value)}
          >
            <MenuItem value="global">Global</MenuItem>
            <MenuItem value="eu">Europe</MenuItem>
          </TextField>
          <TextField
            size="small"
            label="Existing subuser username (optional)"
            value={username}
            inputProps={{ maxLength: 64 }}
            onChange={(event) => setUsername(event.target.value)}
          />
        </>
      )}
      <TextField
        size="small"
        type="password"
        autoComplete="new-password"
        label={
          account?.hasManagementKey === true
            ? "Replacement management API key (optional)"
            : "Management API key (optional)"
        }
        value={managementKey}
        inputProps={{ maxLength: 512 }}
        onChange={(event) => setManagementKey(event.target.value)}
      />
      <TextField
        size="small"
        type="password"
        autoComplete="new-password"
        label={
          telnyx
            ? account?.hasApiKey === true
              ? "Replacement API key (optional)"
              : "API key"
            : account?.hasApiKey === true
              ? "Replacement sending API key (optional)"
              : "Mail-send-only API key (optional)"
        }
        value={sendingKey}
        inputProps={{ maxLength: 512 }}
        onChange={(event) => setSendingKey(event.target.value)}
      />
      {telnyx && (
        <TextField
          size="small"
          type="password"
          autoComplete="new-password"
          label={
            account?.hasWebhookKey === true
              ? "Replacement webhook public key (optional)"
              : "Webhook public key"
          }
          value={webhookKey}
          error={keyError !== null}
          helperText={keyError}
          inputProps={{ maxLength: 64 }}
          onChange={(event) => setWebhookKey(event.target.value)}
        />
      )}
      <TextField
        size="small"
        type="url"
        label="Webhook callback base URL (optional)"
        value={callbackBaseUrl}
        inputProps={{ maxLength: 2048 }}
        onChange={(event) => setCallbackBaseUrl(event.target.value)}
      />
      {telnyx && (
        <TextField
          size="small"
          multiline
          minRows={2}
          label="Sender domains · comma or newline separated"
          value={domains}
          onChange={(event) => setDomains(event.target.value)}
        />
      )}
      <TextField
        size="small"
        multiline
        minRows={2}
        label="Sender emails · comma or newline separated"
        value={emails}
        onChange={(event) => setEmails(event.target.value)}
      />
      {telnyx && (
        <FormControlLabel
          control={
            <Switch
              checked={sandboxMode}
              onChange={(event) => setSandboxMode(event.target.checked)}
            />
          }
          label="Sandbox"
        />
      )}
      {telnyx && (
        <FormControlLabel
          control={
            <Switch
              checked={trialAccount}
              onChange={(event) => setTrialAccount(event.target.checked)}
            />
          }
          label="Trial account"
        />
      )}
    </EditorDialog>
  );
}
