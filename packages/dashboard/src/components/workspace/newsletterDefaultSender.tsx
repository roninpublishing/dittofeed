import {
  Alert,
  Button,
  Paper,
  Stack,
  TextField,
  Typography,
} from "@mui/material";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import axios from "axios";
import { parseDefaultSender } from "isomorphic-lib/src/defaultSender";
import { useState } from "react";

import { errorText } from "../publications/settingsShared";

interface SenderResponse {
  data: { newsletterId: string; sender: string | null };
}

export default function NewsletterDefaultSender({
  workspaceId,
  apiBase,
  newsletterId,
}: {
  workspaceId: string;
  apiBase: string;
  newsletterId: string;
}) {
  const queryClient = useQueryClient();
  const queryKey = [
    "newsletter-default-sender",
    apiBase,
    workspaceId,
    newsletterId,
  ];
  const stored = useQuery({
    queryKey,
    staleTime: 15_000,
    queryFn: async ({ signal }) => {
      const response = await axios.get<SenderResponse>(
        `${apiBase}/api/publications/infrastructure/default-sender`,
        { params: { workspaceId, newsletterId }, signal },
      );
      return response.data.data.sender;
    },
  });
  const [draft, setDraft] = useState<string | undefined>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const value = draft ?? stored.data ?? "";
  const trimmed = value.trim();
  const invalid = trimmed.length > 0 && parseDefaultSender(trimmed) === null;
  return (
    <Paper
      component="form"
      variant="outlined"
      onSubmit={async (event) => {
        event.preventDefault();
        if (saving || invalid) return;
        setSaving(true);
        setError(null);
        setSaved(false);
        try {
          const response = await axios.put<SenderResponse>(
            `${apiBase}/api/publications/infrastructure/default-sender`,
            {
              workspaceId,
              newsletterId,
              sender: trimmed.length > 0 ? trimmed : null,
            },
          );
          queryClient.setQueryData(queryKey, response.data.data.sender);
          setDraft(undefined);
          setSaved(true);
        } catch (failure) {
          setError(errorText(failure));
        } finally {
          setSaving(false);
        }
      }}
      sx={{ p: 2, borderRadius: 1, maxWidth: 560 }}
    >
      <Stack spacing={2}>
        <Typography variant="h4">Default sender</Typography>
        <TextField
          size="small"
          label="From"
          placeholder="Name <address@example.com>"
          value={value}
          disabled={saving || stored.isPending}
          error={invalid}
          helperText={
            invalid ? "Use Name <address> or an email address." : undefined
          }
          onChange={(event) => {
            setDraft(event.target.value);
            setSaved(false);
          }}
        />
        {stored.isError && (
          <Alert severity="error">Default sender could not be loaded.</Alert>
        )}
        {error && <Alert severity="error">{error}</Alert>}
        {saved && <Alert severity="success">Saved.</Alert>}
        <Button
          type="submit"
          variant="contained"
          disabled={saving || invalid || stored.isPending}
          sx={{ alignSelf: "flex-start" }}
        >
          {saving ? "Saving…" : "Save sender"}
        </Button>
      </Stack>
    </Paper>
  );
}
