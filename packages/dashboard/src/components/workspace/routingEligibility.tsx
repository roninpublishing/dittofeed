import { Alert, Chip, Paper, Stack, Typography } from "@mui/material";
import { useQuery } from "@tanstack/react-query";
import axios from "axios";
import { useMemo } from "react";

import { errorText } from "../publications/settingsShared";
import {
  buildEligibilityView,
  laneLabel,
  NO_ELIGIBLE_LABEL,
  NO_SENDS_LABEL,
  parseEligibility,
} from "./routingEligibilityState";

export default function RoutingEligibility({
  apiBase,
  workspaceId,
  newsletterId,
}: {
  apiBase: string;
  workspaceId: string;
  newsletterId: string;
}) {
  const query = useQuery({
    queryKey: [
      "workspace-routing-eligibility",
      apiBase,
      workspaceId,
      newsletterId,
    ],
    enabled: Boolean(workspaceId),
    staleTime: 15_000,
    queryFn: async ({ signal }) => {
      const response = await axios.get<{ data: unknown }>(
        `${apiBase}/api/publications/infrastructure/routing/eligibility`,
        { params: { workspaceId, newsletterId }, signal },
      );
      return parseEligibility(response.data.data);
    },
  });
  const view = useMemo(
    () => (query.data ? buildEligibilityView(query.data) : null),
    [query.data],
  );
  return (
    <Paper variant="outlined" sx={{ p: 2, borderRadius: 1 }}>
      <Stack spacing={1.5}>
        <Typography variant="h4">Eligible ESP accounts</Typography>
        {query.isError && (
          <Alert severity="error">{errorText(query.error)}</Alert>
        )}
        {query.isPending && (
          <Typography color="text.secondary">Loading</Typography>
        )}
        {view?.noRoutes && (
          <Alert severity="warning">{NO_ELIGIBLE_LABEL}</Alert>
        )}
        {view?.noSends && (
          <Typography color="text.secondary">{NO_SENDS_LABEL}</Typography>
        )}
        {view?.domains.map((item) => (
          <Stack key={item.domain} spacing={0.5}>
            <Typography variant="subtitle2">{item.domain}</Typography>
            {item.warning && (
              <Alert severity="warning">{NO_ELIGIBLE_LABEL}</Alert>
            )}
            <Stack direction="row" useFlexGap flexWrap="wrap" spacing={1}>
              {item.eligible.map((route) => (
                <Chip
                  key={`${route.accountId}:${route.laneKey}`}
                  size="small"
                  color="success"
                  label={`${route.accountName} · ${laneLabel(route.laneKey)}`}
                />
              ))}
              {item.blocked.map((route) => (
                <Chip
                  key={`${route.accountId}:${route.laneKey}`}
                  size="small"
                  variant="outlined"
                  label={`${route.accountName} · ${laneLabel(route.laneKey)} · ${route.label}`}
                />
              ))}
            </Stack>
          </Stack>
        ))}
      </Stack>
    </Paper>
  );
}
