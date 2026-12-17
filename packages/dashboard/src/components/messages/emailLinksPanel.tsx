import OpenInNewIcon from "@mui/icons-material/OpenInNew";
import {
  Box,
  Chip,
  IconButton,
  List,
  ListItem,
  Stack,
  Tooltip,
  Typography,
} from "@mui/material";
import React, { useMemo } from "react";

import {
  canOpenEmailLink,
  EMAIL_LINK_FLAG_LABELS,
  extractEmailLinks,
} from "../../lib/emailLinks";

export default function EmailLinksPanel({ body }: { body?: string }) {
  const links = useMemo(() => (body ? extractEmailLinks(body) : []), [body]);

  return (
    <Box
      aria-label="Links"
      sx={{
        width: "100%",
        flexShrink: 0,
        maxHeight: "35%",
        overflowY: "auto",
        borderTop: 1,
        borderColor: "divider",
        backgroundColor: "background.paper",
      }}
    >
      <Typography variant="subtitle2" sx={{ px: 1.5, py: 1 }}>
        Links ({links.length})
      </Typography>
      <List dense disablePadding>
        {links.map((link, index) => (
          <ListItem
            // eslint-disable-next-line react/no-array-index-key
            key={`${index}-${link.href}`}
            divider
            sx={{ alignItems: "flex-start" }}
          >
            <Stack spacing={0.5} sx={{ minWidth: 0, flex: 1 }}>
              <Typography variant="body2" sx={{ fontWeight: 500 }} noWrap>
                {link.label || "(no text)"}
              </Typography>
              <Typography
                variant="caption"
                color="text.secondary"
                sx={{ overflowWrap: "anywhere" }}
              >
                {link.href || "(empty)"}
              </Typography>
              {link.flags.length > 0 && (
                <Stack direction="row" spacing={0.5} flexWrap="wrap" useFlexGap>
                  {link.flags.map((flag) => (
                    <Chip
                      key={flag}
                      size="small"
                      color="warning"
                      variant="outlined"
                      label={EMAIL_LINK_FLAG_LABELS[flag]}
                    />
                  ))}
                </Stack>
              )}
            </Stack>
            <Tooltip title="Open in new tab">
              <span>
                <IconButton
                  size="small"
                  aria-label="Open link"
                  disabled={!canOpenEmailLink(link.href)}
                  onClick={() =>
                    window.open(link.href, "_blank", "noopener,noreferrer")
                  }
                >
                  <OpenInNewIcon fontSize="small" />
                </IconButton>
              </span>
            </Tooltip>
          </ListItem>
        ))}
      </List>
    </Box>
  );
}
