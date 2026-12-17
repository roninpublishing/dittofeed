import {
  Autocomplete,
  Box,
  Button,
  Checkbox,
  FormControlLabel,
  Stack,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
} from "@mui/material";
import { useQueryClient } from "@tanstack/react-query";
import {
  getBroadcastSegmentId,
  getBroadcastSegmentName,
} from "isomorphic-lib/src/broadcasts";
import { getDefaultSubscriptionGroup } from "isomorphic-lib/src/subscriptionGroups";
import { assertUnreachable } from "isomorphic-lib/src/typeAssertions";
import {
  ChannelType,
  CompletionStatus,
  SegmentDefinition,
  SegmentNode,
  SegmentNodeType,
} from "isomorphic-lib/src/types";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useDebouncedCallback } from "use-debounce";
import { v4 as uuid } from "uuid";

import { useAppStorePick } from "../../lib/appStore";
import { isChannelVisible } from "../../lib/channelVisibility";
import { ResourceType } from "../../lib/types";
import { useBroadcastMutation } from "../../lib/useBroadcastMutation";
import { useBroadcastQuery } from "../../lib/useBroadcastQuery";
import { useRecomputeBroadcastSegmentMutation } from "../../lib/useRecomputeBroadcastSegmentMutation";
import { useResourcesQuery } from "../../lib/useResourcesQuery";
import { useSegmentsQuery } from "../../lib/useSegmentsQuery";
import { useSubscriptionGroupsQuery } from "../../lib/useSubscriptionGroupsQuery";
import { useUpdateSegmentsMutation } from "../../lib/useUpdateSegmentsMutation";
import ResourceSelect from "../resourceSelect";
import SegmentEditor, { SegmentEditorProps } from "../segments/editor";
import { BroadcastState } from "./broadcastsShared";
import {
  configWithoutConflictingExclusions,
  DEFAULT_ENGAGED_DAYS,
  engagedSegmentName,
  MAX_ENGAGED_DAYS,
  normalizeEngagedDays,
  planEngagedSegment,
  summarizeRecipients,
} from "./recipientsState";

function BroadcastSegmentEditor({
  broadcastId,
  disabled,
}: {
  broadcastId: string;
  disabled?: boolean;
}) {
  const { workspace } = useAppStorePick(["workspace"]);
  const recomputeBroadcastSegmentMutation =
    useRecomputeBroadcastSegmentMutation();
  const updateSegmentsMutation = useUpdateSegmentsMutation();
  const broadcastMutation = useBroadcastMutation(broadcastId);
  const { data: broadcast } = useBroadcastQuery(broadcastId);
  const segmentId = useMemo<string | undefined>(
    () => broadcast?.segmentId,
    [broadcast?.segmentId],
  );
  const isInternalSegment = useMemo(() => {
    if (workspace.type !== CompletionStatus.Successful) {
      return false;
    }
    const workspaceId = workspace.value.id;
    return segmentId === getBroadcastSegmentId({ broadcastId, workspaceId });
  }, [segmentId, broadcastId, workspace]);

  useEffect(() => {
    if (isInternalSegment || workspace.type !== CompletionStatus.Successful) {
      return;
    }
    const workspaceId = workspace.value.id;
    const newSegmentId = getBroadcastSegmentId({ broadcastId, workspaceId });
    const newSegmentName = getBroadcastSegmentName({
      broadcastId,
    });

    const entryNode: SegmentNode = {
      id: "1",
      type: SegmentNodeType.Everyone,
    };
    const definition: SegmentDefinition = {
      entryNode,
      nodes: [],
    };

    updateSegmentsMutation.mutate(
      {
        id: newSegmentId,
        name: newSegmentName,
        definition,
        resourceType: "Internal",
        status: "NotStarted",
        createOnly: true,
      },
      {
        onSuccess: () => {
          broadcastMutation.mutate({ segmentId: newSegmentId });
          recomputeBroadcastSegmentMutation.mutate({
            broadcastId,
          });
        },
      },
    );
  }, [workspace, segmentId, broadcastId]);

  const segmentsUpdateMutation = useUpdateSegmentsMutation();

  const updateSegmentCallback: SegmentEditorProps["onSegmentChange"] =
    useDebouncedCallback((s) => {
      segmentsUpdateMutation.mutate(
        {
          id: s.id,
          definition: s.definition,
          name: s.name,
        },
        {
          onSuccess: () => {
            recomputeBroadcastSegmentMutation.mutate({
              broadcastId,
            });
          },
        },
      );
    }, 1500);

  if (segmentId === undefined || !isInternalSegment) {
    return null;
  }
  return (
    <SegmentEditor
      disabled={disabled}
      segmentId={segmentId}
      onSegmentChange={updateSegmentCallback}
    />
  );
}

interface ExcludeOption {
  id: string;
  name: string;
}

function ExcludeSelect({
  label,
  options,
  value,
  onChange,
  disabled,
}: {
  label: string;
  options: ExcludeOption[];
  value: string[];
  onChange: (ids: string[]) => void;
  disabled?: boolean;
}) {
  const selected = useMemo(
    () => options.filter((option) => value.includes(option.id)),
    [options, value],
  );
  return (
    <Autocomplete
      multiple
      size="small"
      sx={{ maxWidth: 600 }}
      options={options}
      value={selected}
      disabled={disabled}
      getOptionLabel={(option) => option.name}
      isOptionEqualToValue={(option, other) => option.id === other.id}
      onChange={(_event, next) => {
        onChange(next.map((option) => option.id));
      }}
      renderInput={(params) => <TextField {...params} label={label} />}
    />
  );
}

export default function Recipients({ state }: { state: BroadcastState }) {
  const { workspace } = useAppStorePick(["workspace"]);
  const queryClient = useQueryClient();
  const broadcastQuery = useBroadcastQuery(state.id);
  const broadcastMutation = useBroadcastMutation(state.id);
  const resourcesQuery = useResourcesQuery({
    segments: true,
    subscriptionGroups: true,
  });
  const segmentsQuery = useSegmentsQuery();
  const createSegmentMutation = useUpdateSegmentsMutation();
  const [engagedDays, setEngagedDays] = useState(String(DEFAULT_ENGAGED_DAYS));
  const { data: subscriptionGroups } = useSubscriptionGroupsQuery();
  const [selectExistingSegment, setSelectExistingSegment] = useState<
    "existing" | "new" | null
  >(null);

  useEffect(() => {
    if (
      !broadcastQuery.data ||
      workspace.type !== CompletionStatus.Successful ||
      selectExistingSegment !== null
    ) {
      return;
    }
    if (
      broadcastQuery.data.segmentId &&
      broadcastQuery.data.segmentId ===
        getBroadcastSegmentId({
          broadcastId: state.id,
          workspaceId: workspace.value.id,
        })
    ) {
      setSelectExistingSegment("new");
    } else {
      // Default to 'existing' if there's a segmentId that isn't the internal one,
      // or if there's no segmentId at all (implying user might want to pick one)
      setSelectExistingSegment("existing");
    }
    // Only include external dependencies that determine the initial state
  }, [broadcastQuery.data, state.id, workspace]);

  const updateRecipients = useCallback(
    (update: {
      subscriptionGroupId?: string | null;
      segmentId?: string | null;
    }) => {
      const current = broadcastQuery.data;
      const config =
        current?.version === "V2"
          ? configWithoutConflictingExclusions({
              config: current.config,
              ...update,
            })
          : undefined;
      broadcastMutation.mutate({ ...update, ...(config ? { config } : {}) });
    },
    [broadcastQuery.data, broadcastMutation],
  );

  const handleSubscriptionGroupChange = useCallback(
    (resourceId: string | null) => {
      updateRecipients({ subscriptionGroupId: resourceId });
    },
    [updateRecipients],
  );

  const handleSegmentChange = useCallback(
    (resourceId: string | null) => {
      updateRecipients({ segmentId: resourceId });
    },
    [updateRecipients],
  );

  // Data is available now, assign to const for type narrowing
  const broadcast = broadcastQuery.data;
  const disabled = broadcast?.status !== "Draft";
  const channel = broadcast?.config.message.type;

  if (broadcastQuery.isLoading) {
    return null;
  }

  if (!broadcast || broadcast.version !== "V2") {
    return null;
  }

  const currentSegmentId = broadcast.segmentId ?? undefined;
  const currentSubscriptionGroupId = broadcast.subscriptionGroupId ?? undefined;
  const { message } = broadcast.config;
  const alwaysSend =
    message.type === ChannelType.Email && message.alwaysSend === true;
  const handleAlwaysSendChange = (checked: boolean) => {
    if (message.type !== ChannelType.Email) {
      return;
    }
    const { alwaysSend: _previous, ...rest } = message;
    broadcastMutation.mutate({
      config: {
        ...broadcast.config,
        message: checked ? { ...rest, alwaysSend: true } : rest,
      },
      subscriptionGroupId: checked
        ? null
        : getDefaultSubscriptionGroup({
            channel: ChannelType.Email,
            subscriptionGroups: subscriptionGroups ?? [],
          })?.id ?? null,
    });
  };

  let subscriptionGroupSelect: React.ReactNode = null;
  if (channel && !alwaysSend) {
    subscriptionGroupSelect = (
      <ResourceSelect
        resourceType={ResourceType.SubscriptionGroup}
        value={currentSubscriptionGroupId ?? null}
        onChange={handleSubscriptionGroupChange}
        channel={channel}
        disabled={disabled}
        label="Subscription Group"
        currentPageLabel={broadcast.name || "Broadcast"}
      />
    );
  }
  let segmentSelect: React.ReactNode;
  switch (selectExistingSegment) {
    case "existing":
      segmentSelect = (
        <Box sx={{ maxWidth: 600 }}>
          <ResourceSelect
            resourceType={ResourceType.Segment}
            value={currentSegmentId ?? null}
            onChange={handleSegmentChange}
            disabled={disabled}
            label="Segment"
            currentPageLabel={broadcast.name || "Broadcast"}
          />
        </Box>
      );
      break;
    case "new":
      segmentSelect = (
        <BroadcastSegmentEditor broadcastId={state.id} disabled={disabled} />
      );
      break;
    case null:
      segmentSelect = null;
      break;
    default:
      assertUnreachable(selectExistingSegment);
  }

  const excludedGroupIds = broadcast.config.excludeSubscriptionGroupIds ?? [];
  const excludedSegmentIds = broadcast.config.excludeSegmentIds ?? [];
  const groupOptions: ExcludeOption[] = (
    resourcesQuery.data?.subscriptionGroups ?? []
  )
    .filter(
      (group) =>
        isChannelVisible(group.channel) &&
        group.id !== currentSubscriptionGroupId,
    )
    .map(({ id, name }) => ({ id, name }));
  const segmentOptions: ExcludeOption[] = (resourcesQuery.data?.segments ?? [])
    .filter((segment) => segment.id !== currentSegmentId)
    .map(({ id, name }) => ({ id, name }));
  const namesById = new Map<string, string>(
    [
      ...(resourcesQuery.data?.subscriptionGroups ?? []),
      ...(resourcesQuery.data?.segments ?? []),
    ].map(({ id, name }) => [id, name]),
  );
  const namesFor = (ids: string[]): string[] =>
    ids.flatMap((id) => {
      const name = namesById.get(id);
      return name ? [name] : [];
    });
  const isInternalSegment =
    workspace.type === CompletionStatus.Successful &&
    currentSegmentId ===
      getBroadcastSegmentId({
        broadcastId: state.id,
        workspaceId: workspace.value.id,
      });
  const summary = summarizeRecipients({
    subscriptionGroupName: currentSubscriptionGroupId
      ? namesById.get(currentSubscriptionGroupId)
      : undefined,
    segment: currentSegmentId
      ? {
          name: namesById.get(currentSegmentId),
          custom: isInternalSegment,
        }
      : undefined,
    excludedSubscriptionGroupNames: namesFor(excludedGroupIds),
    excludedSegmentNames: namesFor(excludedSegmentIds),
  });

  const engagedDaysValue = normalizeEngagedDays(engagedDays);
  const handleEngagedSegment = () => {
    if (engagedDaysValue === null || !segmentsQuery.data) {
      return;
    }
    const plan = planEngagedSegment({
      days: engagedDaysValue,
      segments: segmentsQuery.data.segments,
    });
    if (plan.type === "reuse") {
      setSelectExistingSegment("existing");
      updateRecipients({ segmentId: plan.id });
      return;
    }
    createSegmentMutation.mutate(
      {
        id: uuid(),
        name: plan.name,
        definition: plan.definition,
        resourceType: "Declarative",
        status: "Running",
        createOnly: true,
      },
      {
        onSuccess: (segment) => {
          queryClient.invalidateQueries({ queryKey: ["resources"] });
          setSelectExistingSegment("existing");
          updateRecipients({ segmentId: segment.id });
        },
      },
    );
  };

  return (
    <Stack spacing={2}>
      <Typography variant="caption" sx={{ mb: -1 }}>
        {alwaysSend
          ? "Subscription Group (None)"
          : "Subscription Group (Required)"}
      </Typography>
      <Box sx={{ maxWidth: 600 }}>{subscriptionGroupSelect}</Box>
      {channel === ChannelType.Email ? (
        <FormControlLabel
          control={
            <Checkbox
              checked={alwaysSend}
              onChange={(event) => handleAlwaysSendChange(event.target.checked)}
              name="alwaysSend"
              color="primary"
            />
          }
          label="None, always send"
          disabled={disabled}
        />
      ) : null}
      <Typography variant="body2" sx={{ mt: 1, maxWidth: 600 }}>
        {alwaysSend
          ? "Optionally, you can select a segment to restrict the set of messaged users."
          : "Select a Subscription Group (required). Optionally, you can select an additional segment which will further restrict the set of messaged users to those both in the selected subscription group and the segment."}
      </Typography>
      <Typography variant="caption" sx={{ mb: -1 }}>
        Segment (Optional)
      </Typography>
      <ToggleButtonGroup
        value={selectExistingSegment}
        exclusive
        disabled={disabled || selectExistingSegment === null}
        onChange={(_, newValue) => {
          if (newValue !== null) {
            setSelectExistingSegment(newValue);
            if (newValue === "existing") {
              broadcastMutation.mutate({ segmentId: null });
            }
          }
        }}
      >
        <ToggleButton value="existing">Existing Segment</ToggleButton>
        <ToggleButton value="new">New Segment</ToggleButton>
      </ToggleButtonGroup>
      {segmentSelect}
      <Stack direction="row" spacing={1} alignItems="center">
        <TextField
          size="small"
          type="number"
          label="Days"
          value={engagedDays}
          error={engagedDaysValue === null}
          disabled={disabled}
          onChange={(event) => setEngagedDays(event.target.value)}
          inputProps={{ min: 1, max: MAX_ENGAGED_DAYS }}
          sx={{ width: 120 }}
        />
        <Button
          variant="outlined"
          disabled={
            disabled ||
            engagedDaysValue === null ||
            !segmentsQuery.data ||
            createSegmentMutation.isPending
          }
          onClick={handleEngagedSegment}
        >
          {engagedDaysValue === null
            ? "Engaged segment"
            : engagedSegmentName(engagedDaysValue)}
        </Button>
      </Stack>
      <Typography variant="caption" sx={{ mb: -1 }}>
        Exclude (Optional)
      </Typography>
      <ExcludeSelect
        label="Exclude subscription groups"
        options={groupOptions}
        value={excludedGroupIds}
        disabled={disabled}
        onChange={(ids) =>
          broadcastMutation.mutate({
            config: { ...broadcast.config, excludeSubscriptionGroupIds: ids },
          })
        }
      />
      <ExcludeSelect
        label="Exclude segments"
        options={segmentOptions}
        value={excludedSegmentIds}
        disabled={disabled}
        onChange={(ids) =>
          broadcastMutation.mutate({
            config: { ...broadcast.config, excludeSegmentIds: ids },
          })
        }
      />
      <Typography variant="body2" sx={{ maxWidth: 600 }}>
        {summary}
      </Typography>
    </Stack>
  );
}
