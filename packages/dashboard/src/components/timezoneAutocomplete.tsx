import { Autocomplete, SxProps, TextField, Theme } from "@mui/material";
import { useEffect, useMemo } from "react";

import {
  buildTimezoneOptions,
  filterTimezoneOptions,
  findTimezoneOption,
} from "./broadcasts/timezoneOptions";

export type TimezoneChangeHandler = (timezone: string | null) => void;

export function TimezoneAutocomplete({
  value,
  disabled,
  handler,
  disableClearable,
  defaultToLocal,
  label,
  sx,
}: {
  value?: string;
  disabled?: boolean;
  handler: TimezoneChangeHandler;
  disableClearable?: boolean;
  defaultToLocal?: boolean;
  label?: string;
  sx?: SxProps<Theme>;
}) {
  const timezones = useMemo(
    () => buildTimezoneOptions(Intl.supportedValuesOf("timeZone")),
    [],
  );

  const selectedTimezone = useMemo(() => {
    return findTimezoneOption(timezones, value);
  }, [timezones, value]);

  // Default to local timezone if defaultToLocal is true and value is not set
  useEffect(() => {
    if (defaultToLocal && !value) {
      const localTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (timezones.some((tz) => tz.id === localTimezone)) {
        handler(localTimezone);
      }
    }
    // Omit timezones from dependency array to prevent re-running when timezones load
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [defaultToLocal, value, handler]);

  return (
    <Autocomplete
      value={selectedTimezone}
      options={timezones}
      disabled={disabled}
      disableClearable={disableClearable}
      getOptionLabel={(option) => option.label}
      isOptionEqualToValue={(option, selected) => option.id === selected.id}
      filterOptions={(options, state) =>
        filterTimezoneOptions(options, state.inputValue)
      }
      onChange={(_event, tz) => {
        handler(tz?.id ?? null);
      }}
      sx={sx}
      renderInput={(params) => (
        <TextField {...params} label={label ?? "Timezone"} variant="outlined" />
      )}
    />
  );
}
