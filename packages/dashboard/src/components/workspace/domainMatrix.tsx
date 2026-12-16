import {
  Alert,
  Chip,
  MenuItem,
  Paper,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TableSortLabel,
  TextField,
  Tooltip,
  Typography,
} from "@mui/material";
import { useQuery } from "@tanstack/react-query";
import axios from "axios";
import { useMemo, useState } from "react";

import { InventorySortDirection } from "../../lib/tableSorting";
import { errorText } from "../publications/settingsShared";
import PublishDns from "./dnsPublish";
import { targetForMatrixDomain } from "./dnsState";
import {
  blockerLabel,
  cellStateColor,
  cellStateLabel,
  cellTitle,
  dmarcEntries,
  eligibleCount,
  emptyMatrixFilters,
  MatrixSortKey,
  newsletterSummary,
  parseDomainMatrix,
  providerOptions,
  selectMatrixDomains,
  visibleCells,
  visibleTrucks,
} from "./domainMatrixState";
import Link from "./navigation";

export default function DomainMatrix({
  apiBase,
  workspaceId,
  onComplete,
}: {
  apiBase: string;
  workspaceId: string;
  onComplete: () => Promise<void>;
}) {
  const [filters, setFilters] = useState(emptyMatrixFilters);
  const [sort, setSort] = useState<MatrixSortKey>("domain");
  const [direction, setDirection] = useState<InventorySortDirection>("asc");
  const query = useQuery({
    queryKey: ["workspace-domain-matrix", apiBase, workspaceId],
    enabled: Boolean(workspaceId),
    staleTime: 15_000,
    queryFn: async ({ signal }) => {
      const response = await axios.get<{ data: unknown }>(
        `${apiBase}/api/publications/infrastructure/domains/matrix`,
        { params: { workspaceId }, signal },
      );
      return parseDomainMatrix(response.data.data);
    },
  });
  const matrix = query.data;
  const trucks = useMemo(
    () => (matrix ? visibleTrucks(matrix.trucks, filters.provider) : []),
    [matrix, filters.provider],
  );
  const domains = useMemo(
    () => (matrix ? selectMatrixDomains(matrix, filters, sort, direction) : []),
    [matrix, filters, sort, direction],
  );
  const changeSort = (key: MatrixSortKey) => {
    setDirection(sort === key && direction === "asc" ? "desc" : "asc");
    setSort(key);
  };
  const sortLabel = (key: MatrixSortKey, label: string) => (
    <TableSortLabel
      active={sort === key}
      direction={sort === key ? direction : "asc"}
      onClick={() => changeSort(key)}
    >
      {label}
    </TableSortLabel>
  );
  return (
    <Paper variant="outlined" sx={{ p: 2, borderRadius: 1, minWidth: 0 }}>
      <Stack spacing={1.5}>
        <Typography variant="h4">Domain matrix</Typography>
        {query.isError && (
          <Alert severity="error">{errorText(query.error)}</Alert>
        )}
        <Stack direction="row" spacing={1.5} useFlexGap flexWrap="wrap">
          <TextField
            size="small"
            label="Search domains"
            value={filters.search}
            onChange={(event) =>
              setFilters({ ...filters, search: event.target.value })
            }
            sx={{ minWidth: 200, flex: 1 }}
          />
          <TextField
            select
            size="small"
            label="Provider"
            value={filters.provider}
            onChange={(event) =>
              setFilters({ ...filters, provider: event.target.value })
            }
            sx={{ minWidth: 160 }}
          >
            <MenuItem value="">All providers</MenuItem>
            {providerOptions(matrix?.trucks ?? []).map((provider) => (
              <MenuItem key={provider} value={provider}>
                {provider}
              </MenuItem>
            ))}
          </TextField>
        </Stack>
        <TableContainer>
          <Table size="small" aria-label="Domain by ESP account matrix">
            <TableHead>
              <TableRow>
                <TableCell
                  sortDirection={sort === "domain" ? direction : false}
                >
                  {sortLabel("domain", "Domain")}
                </TableCell>
                <TableCell>Newsletters</TableCell>
                {trucks.map((truck) => (
                  <TableCell key={truck.accountId}>
                    <Stack direction="row" spacing={0.5} alignItems="center">
                      <span>{truck.name}</span>
                      {truck.sandbox && <Chip size="small" label="Sandbox" />}
                      {truck.trial && <Chip size="small" label="Trial" />}
                    </Stack>
                  </TableCell>
                ))}
                <TableCell>DMARC</TableCell>
                <TableCell
                  align="right"
                  sortDirection={sort === "eligible" ? direction : false}
                >
                  {sortLabel("eligible", "Eligible")}
                </TableCell>
                <TableCell>DNS</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {matrix &&
                domains.map((domain) => {
                  const summary = newsletterSummary(domain.newsletters);
                  const cells = visibleCells(matrix, domain, filters.provider);
                  const count = eligibleCount(cells);
                  return (
                    <TableRow key={domain.domain} hover>
                      <TableCell component="th" scope="row">
                        {domain.domain}
                      </TableCell>
                      <TableCell>
                        {summary.shown.map((item, index) => (
                          <span key={item.newsletterId}>
                            {index > 0 && ", "}
                            <Link
                              href={`/workspace/newsletters/${item.newsletterId}`}
                            >
                              {item.name}
                            </Link>
                          </span>
                        ))}
                        {summary.more > 0 && ` +${summary.more}`}
                      </TableCell>
                      {cells.map((cell) => (
                        <TableCell key={cell.accountId}>
                          <Stack spacing={0.5} alignItems="flex-start">
                            <Tooltip title={cellTitle(cell)}>
                              <Chip
                                size="small"
                                color={cellStateColor(cell.state)}
                                label={cellStateLabel(cell.state)}
                              />
                            </Tooltip>
                            {blockerLabel(cell) && (
                              <Chip
                                size="small"
                                variant="outlined"
                                label={blockerLabel(cell)}
                              />
                            )}
                          </Stack>
                        </TableCell>
                      ))}
                      <TableCell>
                        {dmarcEntries(domain, matrix.trucks).map((entry) => (
                          <div key={entry.accountId}>
                            {entry.name} · {entry.label}
                          </div>
                        ))}
                      </TableCell>
                      <TableCell align="right">{count ?? "Unknown"}</TableCell>
                      <TableCell>
                        <PublishDns
                          apiBase={apiBase}
                          workspaceId={workspaceId}
                          target={targetForMatrixDomain(domain.domain)}
                          onComplete={onComplete}
                        />
                      </TableCell>
                    </TableRow>
                  );
                })}
              {!domains.length && (
                <TableRow>
                  <TableCell colSpan={trucks.length + 5}>
                    {query.isPending ? "Loading" : "No domains"}
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </TableContainer>
      </Stack>
    </Paper>
  );
}
