import DataObjectIcon from "@mui/icons-material/DataObject";
import {
  IconButton,
  ListItemText,
  Menu,
  MenuItem,
  Tooltip,
} from "@mui/material";
import { CompletionStatus } from "isomorphic-lib/src/types";
import React, { useMemo, useState } from "react";

import { useAppStorePick } from "../../lib/appStore";
import {
  getMergeFieldOptions,
  mergeFieldExpression,
} from "../../lib/mergeFields";

export default function MergeFieldPicker({
  onInsert,
  disabled,
}: {
  onInsert: (expression: string) => void;
  disabled?: boolean;
}) {
  const { userProperties } = useAppStorePick(["userProperties"]);
  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null);

  const options = useMemo(
    () =>
      getMergeFieldOptions(
        userProperties.type === CompletionStatus.Successful
          ? userProperties.value.map((property) => property.name)
          : [],
      ),
    [userProperties],
  );

  return (
    <>
      <Tooltip title="Insert merge field">
        <span>
          <IconButton
            size="small"
            aria-label="Insert merge field"
            disabled={disabled}
            onClick={(event) => setAnchorEl(event.currentTarget)}
          >
            <DataObjectIcon fontSize="small" />
          </IconButton>
        </span>
      </Tooltip>
      <Menu
        open={anchorEl !== null}
        anchorEl={anchorEl}
        onClose={() => setAnchorEl(null)}
        PaperProps={{ sx: { maxHeight: 320 } }}
      >
        {options.map((option) => (
          <MenuItem
            key={option.name}
            onClick={() => {
              setAnchorEl(null);
              onInsert(mergeFieldExpression(option.name));
            }}
          >
            <ListItemText
              primary={option.name}
              secondary={option.suggested ? "Suggested" : undefined}
            />
          </MenuItem>
        ))}
      </Menu>
    </>
  );
}
