# Adapted from last30days-skill (mvanhorn), MIT; see ../SKILL.md and LICENSE.
"""Engagement subset used by Juejin."""

import math

def log1p_safe(value: float | int | None) -> float:
    if value is None or isinstance(value, bool):
        return 0.0
    try:
        numeric = float(value)
    except (TypeError, ValueError, OverflowError):
        return 0.0
    if not math.isfinite(numeric) or numeric <= 0:
        return 0.0
    return math.log1p(numeric)


ENGAGEMENT_WEIGHTS = {
    "juejin":           [("likes", 0.40), ("comments", 0.25), ("saves", 0.15), ("views", 0.20)],
}
