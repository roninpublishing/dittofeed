import { Alert, Button, Stack, Typography } from "@mui/material";
import { useInfiniteQuery } from "@tanstack/react-query";
import axios from "axios";

import { useAppStorePick } from "../../lib/appStore";
import {
  errorText,
  record,
  RecordValue,
  rows,
} from "../publications/settingsShared";
import { canManageHeldMailboxes } from "./heldMailboxState";
import { DataTable, date } from "./infrastructureShared";
import {
  historyActionLabel,
  historyActorLabel,
  historyTargetLabel,
  historyValues,
} from "./publisherHistoryState";

const firstPage: string | undefined = undefined;
const pageSize = 25;

export function PublisherHistory({
  workspaceId,
  apiBase,
}: {
  workspaceId: string;
  apiBase: string;
}) {
  const { authMode, memberRoles } = useAppStorePick([
    "authMode",
    "memberRoles",
  ]);
  const canRead = canManageHeldMailboxes(
    authMode ?? "",
    memberRoles,
    workspaceId,
  );
  const history = useInfiniteQuery({
    queryKey: ["publisher-history", apiBase, workspaceId],
    enabled: canRead,
    staleTime: 15_000,
    initialPageParam: firstPage,
    queryFn: async ({ signal, pageParam }) => {
      const response = await axios.get<{ data: unknown }>(
        `${apiBase}/api/publications/history`,
        {
          params: { workspaceId, limit: pageSize, before: pageParam },
          signal,
        },
      );
      return record(response.data.data);
    },
    getNextPageParam: (last) =>
      typeof last.nextCursor === "string" ? last.nextCursor : undefined,
  });
  if (!canRead) return null;
  const items: RecordValue[] = (history.data?.pages ?? []).flatMap((page) =>
    rows(page.items),
  );
  return (
    <Stack spacing={1.5}>
      <Typography variant="h4">Change history</Typography>
      {history.isError && (
        <Alert
          severity="error"
          action={
            <Button color="inherit" onClick={() => void history.refetch()}>
              Retry
            </Button>
          }
        >
          {errorText(history.error)}
        </Alert>
      )}
      <DataTable
        label="Change history"
        columns={[
          { label: "Time", render: (item) => date(item.createdAt) },
          { label: "Who", render: (item) => historyActorLabel(item.actor) },
          {
            label: "Action",
            render: (item) => historyActionLabel(item.action),
          },
          { label: "Target", render: (item) => historyTargetLabel(item) },
          { label: "Previous", render: (item) => historyValues(item.previous) },
          { label: "New", render: (item) => historyValues(item.next) },
        ]}
        data={items}
      />
      {history.hasNextPage && (
        <Button
          sx={{ alignSelf: "flex-start" }}
          disabled={history.isFetchingNextPage}
          onClick={() => void history.fetchNextPage()}
        >
          Load more
        </Button>
      )}
    </Stack>
  );
}
