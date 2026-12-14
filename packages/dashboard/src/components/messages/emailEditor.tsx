import AddIcon from "@mui/icons-material/Add";
import CloseIcon from "@mui/icons-material/Close";
import ContentCopyOutlined from "@mui/icons-material/ContentCopyOutlined";
import DeleteIcon from "@mui/icons-material/Delete";
import {
  Alert,
  Autocomplete,
  Box,
  Button,
  Chip,
  Dialog,
  DialogContent,
  DialogTitle,
  IconButton,
  MenuItem,
  Stack,
  SxProps,
  TextField,
  Theme,
  Typography,
  useTheme,
} from "@mui/material";
import {
  ChannelType,
  CompletionStatus,
  EmailContentsType,
  MessageTemplateConfiguration,
  MessageTemplateResourceDraft,
  RenderMessageTemplateRequestContent,
  RenderMessageTemplateRequestContents,
  RenderMessageTemplateType,
  UserPropertyDefinitionType,
  WorkspaceMemberResource,
} from "isomorphic-lib/src/types";
import dynamic from "next/dynamic";
import Link from "next/link";
import React, { useMemo } from "react";

import { useAppStorePick } from "../../lib/appStore";
import { copyToClipboard } from "../../lib/copyToClipboard";
import { forcePreviewLinksNewTab } from "../../lib/emailLinks";
import EmailPreviewHeader from "../emailPreviewHeader";
import TemplateEditor, {
  DraftToPreview,
  RenderEditorParams,
  TemplateEditorMode,
} from "../templateEditor";
import CodeEmailBodyEditor from "./codeEmailBodyEditor";
import EmailLinksPanel from "./emailLinksPanel";
import MergeFieldTextField from "./mergeFieldTextField";

const DEFAULT_EMAIL_IDENTIFIER = "email";

function getToDisplay(identifierKey?: string): string {
  const key = identifierKey ?? DEFAULT_EMAIL_IDENTIFIER;
  return `{{user.${key}}}`;
}

function fieldToReadable(field: string) {
  switch (field) {
    case "body":
      return "Body";
    case "from":
      return "From";
    case "subject":
      return "Subject";
    case "replyTo":
      return "Reply-To";
    case "previewText":
      return "Preview text";
    default:
      return null;
  }
}

function PreviewIframe({ body }: { body?: string }) {
  const newBody = useMemo(() => {
    if (!body) {
      return null;
    }
    const withNewStyle = body.replace(
      "</head>",
      "<style type='text/css'>body { padding-left: 30px; padding-right: 30px; padding-top: 20px; padding-bottom: 20px; }</style></head>",
    );
    return `<!DOCTYPE html>${forcePreviewLinksNewTab(withNewStyle)}`;
  }, [body]);

  if (!newBody) {
    return null;
  }
  return (
    <iframe
      srcDoc={newBody}
      title="email-body-preview"
      style={{
        border: "none",
        height: "100%",
        width: "100%",
        backgroundColor: "white",
      }}
    />
  );
}

function EmailUrlTokens({
  disabled,
  identifierKey,
}: {
  disabled?: boolean;
  identifierKey?: string;
}) {
  const [open, setOpen] = React.useState(false);
  const [source, setSource] = React.useState("recipient");
  const [field, setField] = React.useState("email");
  const [representation, setRepresentation] = React.useState("url_encode");
  const { userProperties } = useAppStorePick(["userProperties"]);
  const fieldOptions = useMemo(
    () =>
      userProperties.type === CompletionStatus.Successful
        ? userProperties.value.map((property) => property.name)
        : [],
    [userProperties],
  );
  const fieldExpression = /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(field)
    ? `user.${field}`
    : `user['${field.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}']`;
  const variable =
    source === "recipient" ? "subscriber_email" : fieldExpression;
  const expression = `{{ ${variable} | ${representation} }}`;
  const canCopy = source === "recipient" || field.length > 0;

  return (
    <>
      <Button onClick={() => setOpen(true)} disabled={disabled}>
        URL tokens
      </Button>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        maxWidth="sm"
        fullWidth
      >
        <DialogTitle>
          <Stack
            direction="row"
            justifyContent="space-between"
            alignItems="center"
          >
            URL tokens
            <IconButton
              aria-label="Close URL tokens"
              onClick={() => setOpen(false)}
            >
              <CloseIcon />
            </IconButton>
          </Stack>
        </DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ pt: 1 }}>
            <Typography variant="body2">
              Copy a Liquid expression into a link URL, for example after
              ?contact=. Only explicit tokens add contact data; links without
              tokens stay unchanged.
            </Typography>
            <TextField
              select
              label="Token source"
              value={source}
              onChange={(event) => setSource(event.target.value)}
              helperText={
                source === "recipient"
                  ? `Resolved single To mailbox, using the "${identifierKey ?? DEFAULT_EMAIL_IDENTIFIER}" contact field.`
                  : "Choose an existing contact field or enter a scalar field name."
              }
            >
              <MenuItem value="recipient">Resolved recipient (To)</MenuItem>
              <MenuItem value="contact">Contact field</MenuItem>
            </TextField>
            {source === "contact" && (
              <Autocomplete
                freeSolo
                options={fieldOptions}
                inputValue={field}
                onInputChange={(_event, value) => setField(value)}
                renderInput={(params) => (
                  <TextField
                    {...params}
                    label="Contact field"
                    error={!canCopy}
                    helperText="Use a scalar value, not an object or array. For nested values, select a scalar subfield in the expression."
                  />
                )}
              />
            )}
            <TextField
              select
              label="Representation"
              value={representation}
              onChange={(event) => setRepresentation(event.target.value)}
            >
              <MenuItem value="url_encode">URL-encoded value</MenuItem>
              <MenuItem value="sha256">SHA256 hash</MenuItem>
              <MenuItem value="md5">MD5 hash</MenuItem>
            </TextField>
            <TextField
              label="Liquid expression"
              value={canCopy ? expression : ""}
              InputProps={{
                readOnly: true,
                sx: { fontFamily: "monospace" },
              }}
              fullWidth
              multiline
            />
            <Button
              startIcon={<ContentCopyOutlined />}
              disabled={!canCopy}
              onClick={() =>
                copyToClipboard({
                  value: expression,
                  successNotice: "URL token copied.",
                  failureNotice: "Unable to copy URL token.",
                })
              }
            >
              Copy expression
            </Button>
            <Typography variant="body2" color="text.secondary">
              Hashes use the exact raw value, before URL encoding, without
              trimming or lowercasing. Add strip or downcase before the hash
              only if needed. Missing required values fail rendering; use
              default before encoding or hashing for optional fields.
            </Typography>
            <Alert severity="warning">
              Opt in only when needed: URL values and hashes can identify
              contacts and be shared with link destinations, logs, or other
              recipients. Hashing is not anonymization.
            </Alert>
          </Stack>
        </DialogContent>
      </Dialog>
    </>
  );
}

function EmailOptions({ draft, setDraft, disabled }: RenderEditorParams) {
  const [open, setOpen] = React.useState(false);
  const { userProperties } = useAppStorePick(["userProperties"]);

  // Options for attachment user properties (File type)
  const attachmentOptions = useMemo(() => {
    if (userProperties.type !== CompletionStatus.Successful) {
      return [];
    }
    return userProperties.value
      .filter((up) => up.definition.type === UserPropertyDefinitionType.File)
      .map((up) => up.name);
  }, [userProperties]);

  // Options for recipient user properties (Trait type that could contain email addresses)
  const recipientOptions = useMemo(() => {
    if (userProperties.type !== CompletionStatus.Successful) {
      return [];
    }
    return userProperties.value
      .filter((up) => up.definition.type === UserPropertyDefinitionType.Trait)
      .map((up) => up.name);
  }, [userProperties]);

  const addCustomHeader = () => {
    setDraft((defn) => {
      if (defn.type !== ChannelType.Email) {
        return defn;
      }
      const headers = defn.headers ?? [];
      return {
        ...defn,
        headers: [...headers, { name: "", value: "" }],
      };
    });
  };

  const updateCustomHeader = (
    index: number,
    field: "name" | "value",
    value: string,
  ) => {
    setDraft((defn) => {
      if (defn.type !== ChannelType.Email) {
        return defn;
      }
      const headers = defn.headers ? [...defn.headers] : [];
      const existing = headers[index];
      headers[index] = {
        name: field === "name" ? value : existing?.name ?? "",
        value: field === "value" ? value : existing?.value ?? "",
      };
      return { ...defn, headers };
    });
  };

  const removeCustomHeader = (index: number) => {
    setDraft((defn) => {
      if (defn.type !== ChannelType.Email) {
        return defn;
      }
      const headers = (defn.headers ?? []).filter((_, i) => i !== index);
      return { ...defn, headers };
    });
  };

  if (draft.type !== ChannelType.Email) {
    return null;
  }

  return (
    <>
      <Button onClick={() => setOpen(true)}> Options </Button>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        maxWidth="sm"
        fullWidth
      >
        <DialogTitle>
          <Stack
            direction="row"
            justifyContent="space-between"
            alignItems="center"
          >
            Email Options
            <IconButton onClick={() => setOpen(false)}>
              <CloseIcon />
            </IconButton>
          </Stack>
        </DialogTitle>
        <DialogContent>
          <Stack sx={{ pt: 1 }}>
            <TextField
              label="CC"
              variant="outlined"
              fullWidth
              disabled={disabled}
              onChange={(e) => {
                setDraft((defn) => {
                  if (defn.type !== ChannelType.Email) {
                    return defn;
                  }
                  return { ...defn, cc: e.target.value };
                });
              }}
              value={draft.cc ?? ""}
              sx={{ mb: 2 }}
            />
            <TextField
              label="BCC"
              variant="outlined"
              fullWidth
              disabled={disabled}
              onChange={(e) => {
                setDraft((defn) => {
                  if (defn.type !== ChannelType.Email) {
                    return defn;
                  }
                  return { ...defn, bcc: e.target.value };
                });
              }}
              value={draft.bcc ?? ""}
              sx={{ mb: 2 }}
            />
            <TextField
              label="Reply-To"
              variant="outlined"
              fullWidth
              disabled={disabled}
              onChange={(e) => {
                setDraft((defn) => {
                  if (defn.type !== ChannelType.Email) {
                    return defn;
                  }
                  return { ...defn, replyTo: e.target.value };
                });
              }}
              value={draft.replyTo ?? ""}
              sx={{ mb: 2 }}
            />
            <TextField
              label="Display Name"
              variant="outlined"
              fullWidth
              disabled={disabled}
              value={draft.name ?? ""}
              onChange={(e) => {
                setDraft((defn) => {
                  return { ...defn, name: e.target.value };
                });
              }}
              sx={{ mb: 2 }}
            />
            <Autocomplete
              value={draft.identifierKey ?? null}
              onChange={(_event, value) => {
                setDraft((defn) => {
                  if (defn.type !== ChannelType.Email) {
                    return defn;
                  }
                  return { ...defn, identifierKey: value ?? undefined };
                });
              }}
              options={recipientOptions}
              disabled={disabled}
              renderInput={(params) => (
                <TextField
                  {...params}
                  label="Recipient User Property"
                  variant="outlined"
                  helperText="Override the default 'email' user property for the recipient address"
                />
              )}
              sx={{ mb: 2 }}
            />
            <Autocomplete
              filterSelectedOptions
              value={draft.attachmentUserProperties ?? []}
              renderTags={(value: readonly string[], getTagProps) =>
                value.map((option: string, index: number) => {
                  const { key, ...tagProps } = getTagProps({ index });
                  const id =
                    userProperties.type === CompletionStatus.Successful
                      ? userProperties.value.find((up) => up.name === option)
                          ?.id
                      : undefined;

                  if (!id) {
                    return null;
                  }
                  return (
                    <Chip
                      clickable
                      component={Link}
                      href={`/user-properties/${id}`}
                      label={option}
                      key={key}
                      {...tagProps}
                    />
                  );
                })
              }
              onChange={(_event, value) => {
                setDraft((defn) => {
                  if (defn.type !== ChannelType.Email) {
                    return defn;
                  }
                  return { ...defn, attachmentUserProperties: value };
                });
              }}
              options={attachmentOptions}
              disabled={disabled}
              multiple
              renderInput={(params) => (
                <TextField {...params} label="Attachments" variant="outlined" />
              )}
            />

            <Button
              startIcon={<AddIcon />}
              onClick={addCustomHeader}
              disabled={disabled}
              sx={{ mt: 2, mb: 1 }}
            >
              Add Custom Header
            </Button>

            <Stack
              spacing={2}
              sx={{
                maxHeight: "200px",
                overflowY: "auto",
                width: "100%",
                pt: 1,
                pr: 1,
              }}
            >
              {(draft.headers ?? []).map((header, index) => (
                <Stack
                  // eslint-disable-next-line react/no-array-index-key
                  key={index}
                  direction="row"
                  spacing={2}
                  sx={{ width: "100%" }}
                  alignItems="center"
                >
                  <TextField
                    label="Header Name"
                    value={header.name}
                    sx={{ flex: 1 }}
                    onChange={(e) =>
                      updateCustomHeader(index, "name", e.target.value)
                    }
                    disabled={disabled}
                    size="small"
                  />
                  <TextField
                    sx={{ flex: 1 }}
                    label="Header Value"
                    value={header.value}
                    onChange={(e) =>
                      updateCustomHeader(index, "value", e.target.value)
                    }
                    disabled={disabled}
                    size="small"
                  />
                  <IconButton
                    onClick={() => removeCustomHeader(index)}
                    disabled={disabled}
                    size="small"
                  >
                    <DeleteIcon />
                  </IconButton>
                </Stack>
              ))}
            </Stack>
          </Stack>
        </DialogContent>
      </Dialog>
    </>
  );
}

const draftToPreview: DraftToPreview = (
  definition: MessageTemplateResourceDraft,
) => {
  if (definition.type !== ChannelType.Email) {
    throw new Error("Invalid channel type");
  }
  let body: RenderMessageTemplateRequestContent;
  if (definition.emailContentsType === EmailContentsType.LowCode) {
    body = {
      type: RenderMessageTemplateType.Emailo,
      value: definition.body,
    };
  } else {
    body = {
      type: RenderMessageTemplateType.Mjml,
      value: definition.body,
    };
  }
  const content: RenderMessageTemplateRequestContents = {
    from: {
      type: RenderMessageTemplateType.PlainText,
      value: definition.from,
    },
    subject: {
      type: RenderMessageTemplateType.PlainText,
      value: definition.subject,
    },
    body,
  };
  if (definition.replyTo) {
    content.replyTo = {
      type: RenderMessageTemplateType.PlainText,
      value: definition.replyTo,
    };
  }
  if (definition.previewText) {
    content.previewText = {
      type: RenderMessageTemplateType.PlainText,
      value: definition.previewText,
    };
  }
  return content;
};

const LowCodeEmailBodyEditor = dynamic(
  () => import("./lowCodeEmailBodyEditor"),
  { ssr: false },
);

export default function EmailEditor({
  hideTitle,
  templateId: messageId,
  hidePublisher,
  disabled,
  member,
  mode,
  defaultIsUserPropertiesMinimised,
  hideUserPropertiesPanel,
  hideEditor,
  messageTemplateConfiguration,
}: {
  templateId: string;
  hidePublisher?: boolean;
  hideTitle?: boolean;
  disabled?: boolean;
  member?: WorkspaceMemberResource;
  mode?: TemplateEditorMode;
  defaultIsUserPropertiesMinimised?: boolean;
  hideUserPropertiesPanel?: boolean;
  hideEditor?: boolean;
  messageTemplateConfiguration?: Omit<MessageTemplateConfiguration, "type">;
}) {
  const theme = useTheme();
  const disabledStyles: SxProps<Theme> = {
    "& .MuiInputBase-input.Mui-disabled": {
      WebkitTextFillColor: theme.palette.grey[600],
      color: theme.palette.grey[600],
    },
    '& .MuiFormLabel-root[data-shrink="true"]': {
      color: theme.palette.grey[600],
    },
  };

  return (
    <TemplateEditor
      templateId={messageId}
      channel={ChannelType.Email}
      member={member}
      disabled={disabled}
      hideTitle={hideTitle}
      hidePublisher={hidePublisher}
      mode={mode}
      renderEditorOptions={(params) => (
        <>
          <EmailUrlTokens
            disabled={params.disabled}
            identifierKey={
              params.draft.type === ChannelType.Email
                ? params.draft.identifierKey
                : undefined
            }
          />
          <EmailOptions {...params} />
        </>
      )}
      renderEditorHeader={({ draft, setDraft }) => {
        if (draft.type !== ChannelType.Email) {
          return null;
        }
        return (
          <Stack>
            <TextField
              disabled
              required
              label="To"
              variant="filled"
              value={getToDisplay(draft.identifierKey)}
              sx={disabledStyles}
              InputProps={{
                sx: {
                  fontSize: ".75rem",
                  borderTopRightRadius: 0,
                },
              }}
            />
            <TextField
              disabled={disabled}
              label="From"
              variant="filled"
              onChange={(e) => {
                setDraft((defn) => {
                  if (defn.type !== ChannelType.Email) {
                    return defn;
                  }
                  defn.from = e.target.value;
                  return defn;
                });
              }}
              required
              InputProps={{
                sx: {
                  fontSize: ".75rem",
                  borderTopRightRadius: 0,
                },
              }}
              value={draft.from}
            />
            <MergeFieldTextField
              label="Subject"
              required
              disabled={disabled}
              value={draft.subject}
              onValueChange={(value) => {
                setDraft((defn) => {
                  if (defn.type !== ChannelType.Email) {
                    return defn;
                  }
                  defn.subject = value;
                  return defn;
                });
              }}
            />
            <MergeFieldTextField
              label="Preview text"
              disabled={disabled}
              value={draft.previewText ?? ""}
              onValueChange={(value) => {
                setDraft((defn) => {
                  if (defn.type !== ChannelType.Email) {
                    return defn;
                  }
                  defn.previewText = value === "" ? undefined : value;
                  return defn;
                });
              }}
            />
          </Stack>
        );
      }}
      renderEditorBody={({
        draft,
        setDraft,
        disabled: disabledOverride,
        inDraftView,
      }) => {
        if (draft.type !== ChannelType.Email) {
          return null;
        }
        if (draft.emailContentsType === EmailContentsType.LowCode) {
          return (
            <LowCodeEmailBodyEditor
              draft={draft}
              setDraft={setDraft}
              disabled={disabledOverride}
              inDraftView={inDraftView}
            />
          );
        }
        return (
          <CodeEmailBodyEditor
            draft={draft}
            setDraft={setDraft}
            disabled={disabledOverride}
            inDraftView={inDraftView}
          />
        );
      }}
      renderPreviewHeader={({ rendered, userProperties: up, draft }) => {
        const identifierKey =
          draft.type === ChannelType.Email
            ? draft.identifierKey ?? "email"
            : "email";
        return (
          <EmailPreviewHeader
            email={up[identifierKey]}
            from={rendered.from}
            subject={rendered.subject}
            previewText={rendered.previewText}
          />
        );
      }}
      renderPreviewBody={({ rendered }) => (
        <Stack direction="column" sx={{ height: "100%", minHeight: 0 }}>
          <Box sx={{ flex: 1, minWidth: 0, minHeight: 0, width: "100%" }}>
            <PreviewIframe body={rendered.body} />
          </Box>
          <EmailLinksPanel body={rendered.body} />
        </Stack>
      )}
      draftToPreview={draftToPreview}
      fieldToReadable={fieldToReadable}
      defaultIsUserPropertiesMinimised={defaultIsUserPropertiesMinimised}
      hideUserPropertiesPanel={hideUserPropertiesPanel}
      hideEditor={hideEditor}
      messageTemplateConfiguration={messageTemplateConfiguration}
    />
  );
}
