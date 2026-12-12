import { html } from "@codemirror/lang-html";
import { lintGutter } from "@codemirror/lint";
import { EditorView } from "@codemirror/view";
import { Stack, useTheme } from "@mui/material";
import ReactCodeMirror from "@uiw/react-codemirror";
import { getPastedHtmlForCodeEditor } from "emailo/src/codePaste";
import {
  ChannelType,
  CodeEmailTemplateResource,
} from "isomorphic-lib/src/types";
import React, { useCallback, useMemo, useRef } from "react";
import { Overwrite } from "utility-types";

import { RenderEditorParams } from "../templateEditor";
import MergeFieldPicker from "./mergeFieldPicker";

type Props = Overwrite<
  RenderEditorParams,
  {
    draft: CodeEmailTemplateResource;
  }
>;

export default React.memo(function CodeEmailBodyEditor({
  draft,
  setDraft,
  disabled,
}: Props) {
  const theme = useTheme();
  const viewRef = useRef<EditorView | null>(null);

  const extensions = useMemo(
    () => [
      html(),
      EditorView.theme({
        "&": {
          fontFamily: theme.typography.fontFamily,
        },
      }),
      EditorView.lineWrapping,
      lintGutter(),
      EditorView.domEventHandlers({
        paste: (event, view) => {
          if (view.state.readOnly) {
            return false;
          }
          const pastedHtml = getPastedHtmlForCodeEditor(event.clipboardData);
          if (pastedHtml === null) {
            return false;
          }
          event.preventDefault();
          view.dispatch({
            ...view.state.replaceSelection(pastedHtml),
            scrollIntoView: true,
            userEvent: "input.paste",
          });
          return true;
        },
      }),
    ],
    [theme],
  );

  const handleChange = useCallback(
    (value: string) => {
      setDraft((defn) => {
        if (defn.type !== ChannelType.Email) {
          return defn;
        }

        defn.body = value;
        return defn;
      });
    },
    [setDraft],
  );

  const handleInsert = useCallback((expression: string) => {
    const view = viewRef.current;
    if (!view) {
      return;
    }
    view.dispatch({
      ...view.state.replaceSelection(expression),
      scrollIntoView: true,
      userEvent: "input",
    });
    view.focus();
  }, []);

  return (
    <>
      <Stack direction="row" justifyContent="flex-end" sx={{ px: 1 }}>
        <MergeFieldPicker onInsert={handleInsert} disabled={disabled} />
      </Stack>
      <ReactCodeMirror
        value={draft.body}
        onChange={handleChange}
        readOnly={disabled}
        extensions={extensions}
        onCreateEditor={(view) => {
          viewRef.current = view;
        }}
      />
    </>
  );
});
