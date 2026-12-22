# Adapted from last30days-skill (mvanhorn), MIT; see ../SKILL.md and LICENSE.
"""Date parsing subset of the last30days skill."""

from datetime import datetime, timezone
import math
import re
from typing import Optional

# Epoch-second guard for ambiguous string parsing: 9-10 integer digits
# (1973-03-03 to 2286-11-20), so compact YYYYMMDD dates (8 digits), bare
# 4-digit years, "0", and huge numeric IDs are never misread as 1970 epochs.
_UNIX_SECONDS_RE = re.compile(r"^\d{9,10}(?:\.\d+)?$")
_MIN_UNIX_SECONDS = 100_000_000.0
_MAX_UNIX_SECONDS = 10_000_000_000.0


def parse_date(date_str: Optional[str]) -> Optional[datetime]:
    """Parse a date string in various formats.

    Supports: YYYY-MM-DD, YYYYMMDD, ISO 8601 (with Z, offsets, fractional
    seconds, or space separator), and plausible Unix epoch-second timestamps.
    """
    if date_str is None or isinstance(date_str, bool):
        return None

    if isinstance(date_str, (int, float)):
        try:
            ts = float(date_str)
            if not math.isfinite(ts) or not (_MIN_UNIX_SECONDS <= ts < _MAX_UNIX_SECONDS):
                return None
            return datetime.fromtimestamp(ts, tz=timezone.utc)
        except (ValueError, TypeError, OverflowError, OSError):
            return None

    if not isinstance(date_str, str):
        return None

    cleaned = date_str.strip()
    if not cleaned:
        return None

    # Plausible Unix epoch seconds (e.g. Reddit created_utc as string)
    if _UNIX_SECONDS_RE.match(cleaned):
        try:
            ts = float(cleaned)
            if math.isfinite(ts) and _MIN_UNIX_SECONDS <= ts < _MAX_UNIX_SECONDS:
                return datetime.fromtimestamp(ts, tz=timezone.utc)
        except (ValueError, TypeError, OverflowError, OSError):
            return None

    # ISO 8601 (Python 3.12 handles YYYY-MM-DD, YYYYMMDD, Z, ±HH:MM, ±HHMM,
    # naive/aware fractional seconds, and space-separated date/time)
    try:
        dt = datetime.fromisoformat(cleaned)
        if dt.tzinfo is not None:
            return dt.astimezone(timezone.utc)
        return dt.replace(tzinfo=timezone.utc)
    except (ValueError, OverflowError):
        return None
