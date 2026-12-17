import { ArrowBackOutlined, ArrowForwardOutlined } from "@mui/icons-material";
import { Alert, Button, Stack, Typography } from "@mui/material";
import { useState } from "react";

import useWorkspaceSwitch from "../../lib/useWorkspaceSwitch";
import {
  errorText,
  RecordValue,
  rows,
  text,
} from "../publications/settingsShared";
import { ClickTrackingSettings } from "./clickTracking";
import { HeldMailboxSettings } from "./heldMailboxes";
import Link from "./navigation";
import NewsletterDefaultSender from "./newsletterDefaultSender";
import RoutingEditor from "./routingEditor";
import RoutingEligibility from "./routingEligibility";

export default function NewsletterRouting({
  workspaceId,
  apiBase,
  infrastructure,
  newsletters,
  newsletterId,
  onComplete,
}: {
  workspaceId: string;
  apiBase: string;
  infrastructure: RecordValue;
  newsletters: unknown;
  newsletterId: string;
  onComplete: () => Promise<void>;
}) {
  const newsletter = rows(newsletters).find(
    (item) => item.workspaceId === newsletterId,
  );
  const { switchWorkspace, switchingWorkspace: opening } = useWorkspaceSwitch();
  const [error, setError] = useState<string | null>(null);
  if (!newsletter) return <Alert severity="error">Newsletter not found.</Alert>;
  const openNewsletter = async () => {
    if (opening) return;
    setError(null);
    try {
      await switchWorkspace(newsletterId);
    } catch (failure) {
      setError(errorText(failure));
    }
  };
  return (
    <Stack spacing={2}>
      <Button
        component={Link}
        href="/workspace/newsletters"
        startIcon={<ArrowBackOutlined />}
        sx={{ alignSelf: "flex-start" }}
      >
        Newsletters
      </Button>
      <Stack
        direction={{ xs: "column", sm: "row" }}
        gap={1.5}
        justifyContent="space-between"
        alignItems={{ sm: "center" }}
      >
        <Typography component="h1" variant="h2">
          {text(newsletter.name)}
        </Typography>
        <Button
          variant="contained"
          endIcon={<ArrowForwardOutlined />}
          disabled={opening}
          onClick={() => void openNewsletter()}
        >
          Open newsletter
        </Button>
      </Stack>
      {error && <Alert severity="error">{error}</Alert>}
      <NewsletterDefaultSender
        workspaceId={workspaceId}
        apiBase={apiBase}
        newsletterId={newsletterId}
      />
      <RoutingEditor
        workspaceId={workspaceId}
        apiBase={apiBase}
        infrastructure={infrastructure}
        newsletterId={newsletterId}
        onComplete={onComplete}
      />
      <RoutingEligibility
        workspaceId={workspaceId}
        apiBase={apiBase}
        newsletterId={newsletterId}
      />
      <HeldMailboxSettings
        workspaceId={workspaceId}
        apiBase={apiBase}
        newsletterId={newsletterId}
      />
      <ClickTrackingSettings
        workspaceId={workspaceId}
        apiBase={apiBase}
        newsletterId={newsletterId}
      />
    </Stack>
  );
}
