import { InputAdornment, TextField } from "@mui/material";
import React, { useRef } from "react";

import { insertAtSelection } from "../../lib/mergeFields";
import MergeFieldPicker from "./mergeFieldPicker";

export default function MergeFieldTextField({
  label,
  value,
  onValueChange,
  disabled,
  required,
}: {
  label: string;
  value: string;
  onValueChange: (value: string) => void;
  disabled?: boolean;
  required?: boolean;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);

  const handleInsert = (expression: string) => {
    const input = inputRef.current;
    const next = insertAtSelection({
      value,
      selectionStart: input?.selectionStart ?? null,
      selectionEnd: input?.selectionEnd ?? null,
      insertion: expression,
    });
    onValueChange(next.value);
    requestAnimationFrame(() => {
      input?.focus();
      input?.setSelectionRange(next.caret, next.caret);
    });
  };

  return (
    <TextField
      label={label}
      required={required}
      disabled={disabled}
      variant="filled"
      value={value}
      inputRef={inputRef}
      onChange={(e) => onValueChange(e.target.value)}
      InputProps={{
        sx: {
          fontSize: ".75rem",
          borderTopRightRadius: 0,
        },
        endAdornment: (
          <InputAdornment position="end">
            <MergeFieldPicker onInsert={handleInsert} disabled={disabled} />
          </InputAdornment>
        ),
      }}
    />
  );
}
