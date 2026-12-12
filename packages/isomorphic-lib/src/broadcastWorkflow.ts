import { Static, Type } from "@sinclair/typebox";

export const DuplicateBroadcastRequest = Type.Object({
  workspaceId: Type.String(),
  broadcastId: Type.String(),
  name: Type.Optional(Type.String()),
});

export type DuplicateBroadcastRequest = Static<typeof DuplicateBroadcastRequest>;

export const DuplicateBroadcastResponse = Type.Object({
  id: Type.String(),
  name: Type.String(),
  scheduleCopiedFrom: Type.Optional(Type.String()),
});

export type DuplicateBroadcastResponse = Static<
  typeof DuplicateBroadcastResponse
>;

export const DuplicateBroadcastErrorTypeEnum = {
  NotFound: "NotFound",
  NameConflict: "NameConflict",
  InvalidName: "InvalidName",
  NotDraft: "NotDraft",
  NoSharedTemplate: "NoSharedTemplate",
} as const;

export const DuplicateBroadcastErrorType = Type.KeyOf(
  Type.Const(DuplicateBroadcastErrorTypeEnum),
);

export type DuplicateBroadcastErrorType = Static<
  typeof DuplicateBroadcastErrorType
>;

export const DuplicateBroadcastError = Type.Object({
  type: DuplicateBroadcastErrorType,
  message: Type.String(),
});

export type DuplicateBroadcastError = Static<typeof DuplicateBroadcastError>;

export const SeparateBroadcastTemplateRequest = Type.Object({
  workspaceId: Type.String(),
  broadcastId: Type.String(),
});

export type SeparateBroadcastTemplateRequest = Static<
  typeof SeparateBroadcastTemplateRequest
>;

export const SeparateBroadcastTemplateResponse = Type.Object({
  messageTemplateId: Type.String(),
});

export type SeparateBroadcastTemplateResponse = Static<
  typeof SeparateBroadcastTemplateResponse
>;
