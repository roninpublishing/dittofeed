import {
  useMutation,
  UseMutationOptions,
  useQueryClient,
} from "@tanstack/react-query";
import axios from "axios";
import {
  DuplicateBroadcastRequest,
  DuplicateBroadcastResponse,
  SeparateBroadcastTemplateRequest,
  SeparateBroadcastTemplateResponse,
} from "isomorphic-lib/src/broadcastWorkflow";
import { unwrap } from "isomorphic-lib/src/resultHandling/resultUtils";
import { schemaValidateWithErr } from "isomorphic-lib/src/resultHandling/schemaValidation";
import { CompletionStatus } from "isomorphic-lib/src/types";

import { useAppStorePick } from "../../lib/appStore";
import { useAuthHeaders, useBaseApiUrl } from "../../lib/authModeProvider";
import { BROADCASTS_QUERY_KEY } from "../../lib/useBroadcastsQuery";

const MESSAGE_TEMPLATES_QUERY_KEY = "messageTemplates";

export type DuplicateBroadcastParams = Omit<
  DuplicateBroadcastRequest,
  "workspaceId"
>;

export function useDuplicateBroadcastMutation(
  options?: Omit<
    UseMutationOptions<
      DuplicateBroadcastResponse,
      Error,
      DuplicateBroadcastParams
    >,
    "mutationFn"
  >,
) {
  const queryClient = useQueryClient();
  const { workspace } = useAppStorePick(["workspace"]);
  const authHeaders = useAuthHeaders();
  const baseApiUrl = useBaseApiUrl();

  return useMutation<
    DuplicateBroadcastResponse,
    Error,
    DuplicateBroadcastParams
  >({
    mutationFn: async (params) => {
      if (workspace.type !== CompletionStatus.Successful) {
        throw new Error("Workspace not available");
      }
      const response = await axios.post(
        `${baseApiUrl}/broadcasts/duplicate`,
        {
          ...params,
          workspaceId: workspace.value.id,
        } satisfies DuplicateBroadcastRequest,
        { headers: authHeaders },
      );
      return unwrap(
        schemaValidateWithErr(response.data, DuplicateBroadcastResponse),
      );
    },
    ...options,
    onSuccess: (data, variables, context) => {
      if (workspace.type === CompletionStatus.Successful) {
        queryClient.invalidateQueries({
          queryKey: [BROADCASTS_QUERY_KEY, { workspaceId: workspace.value.id }],
        });
      }
      options?.onSuccess?.(data, variables, context);
    },
  });
}

export function useSeparateBroadcastTemplateMutation(
  broadcastId: string,
  options?: Omit<
    UseMutationOptions<SeparateBroadcastTemplateResponse>,
    "mutationFn"
  >,
) {
  const queryClient = useQueryClient();
  const { workspace } = useAppStorePick(["workspace"]);
  const authHeaders = useAuthHeaders();
  const baseApiUrl = useBaseApiUrl();

  return useMutation<SeparateBroadcastTemplateResponse>({
    mutationFn: async () => {
      if (workspace.type !== CompletionStatus.Successful) {
        throw new Error("Workspace not available");
      }
      const response = await axios.post(
        `${baseApiUrl}/broadcasts/separate-template`,
        {
          workspaceId: workspace.value.id,
          broadcastId,
        } satisfies SeparateBroadcastTemplateRequest,
        { headers: authHeaders },
      );
      return unwrap(
        schemaValidateWithErr(response.data, SeparateBroadcastTemplateResponse),
      );
    },
    ...options,
    onSuccess: async (data, variables, context) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: [BROADCASTS_QUERY_KEY] }),
        queryClient.invalidateQueries({
          queryKey: [MESSAGE_TEMPLATES_QUERY_KEY],
        }),
      ]);
      options?.onSuccess?.(data, variables, context);
    },
  });
}
