# Adapted from last30days-skill (mvanhorn), MIT; see ../SKILL.md and LICENSE.
"""dev.to (Forem) source for last30days.

Uses the public Forem API at dev.to (no key):

- ``/api/articles?tag=<tag>&top=<days>`` returns the most-engaged articles for
  a tag in the window. Precise, but only as good as the tag.
- ``/api/articles/search?q=<term>&top=<days>`` is free-text search sorted
  roughly by recency. Single distinctive terms match well; multi-word queries
  match loosely, so every search hit must pass the engine's token-overlap
  relevance check before it is kept.
- ``/api/comments?a_id=<id>`` returns the comment tree for an article.

The source is off by default. Host-inferred tags (``--devto-tags``) turn it
on for a run; ``INCLUDE_SOURCES=devto`` or ``--search devto`` turn it on
without tags, in which case only the keyword search runs. An unknown tag
returns ``[]`` with HTTP 200, so a wrong tag stays quiet instead of failing.

Both endpoints count ``top`` back from now and accept no end date, sort, or
date-range parameter. A window that ends before today therefore pages
through everything published since its start and filters locally, within
``HISTORICAL_MAX_PAGES`` and ``HISTORICAL_BUDGET_SECONDS``.
"""

from __future__ import annotations

import datetime
import html
import re
import threading
import time
import urllib.parse
from typing import Any

from . import http, log
from .relevance import token_overlap_relevance

ARTICLES_URL = "https://dev.to/api/articles"
SEARCH_URL = "https://dev.to/api/articles/search"
_SEARCH_HEADERS = {"Accept": "application/vnd.forem.api-v1+json"}

TAG_LIMITS = {"quick": 1, "default": 2, "deep": 3}
SEARCH_PER_PAGE = {"quick": 10, "default": 20, "deep": 30}
TAG_PER_PAGE = 30
# Search hits below this token-overlap score are dropped. Same bar as the
# keyless Reddit lane: it keeps "kubernetes" hits and drops the newest-posts
# noise a loose multi-word query ("claude code") returns.
SEARCH_RELEVANCE_FLOOR = 0.25
# Total wall-clock cap per request. The socket timeout alone bounds each
# read, so a response trickling in small chunks could otherwise run on.
REQUEST_DEADLINE_SECONDS = 20.0
HISTORICAL_BUDGET_SECONDS = 45.0

_TAG_RE = re.compile(r"[^a-z0-9]")


def _log(msg: str) -> None:
    log.source_log("dev.to", msg, tty_only=False)


def normalize_tag(value: str) -> str:
    return _TAG_RE.sub("", (value or "").lower().lstrip("#"))


def resolve_tags(tags: list[str] | None, depth: str = "default") -> list[str]:
    """Normalize and dedupe host-supplied tags, capped by depth."""
    resolved: list[str] = []
    for tag in (normalize_tag(t) for t in (tags or [])):
        if tag and tag not in resolved:
            resolved.append(tag)
    return resolved[: TAG_LIMITS.get(depth, TAG_LIMITS["default"])]


def _today() -> datetime.date:
    return datetime.datetime.now(datetime.timezone.utc).date()


def _is_historical(to_date: str | None) -> bool:
    return bool(to_date) and str(to_date) < _today().isoformat()


def _window_days(from_date: str | None, to_date: str | None) -> int:
    try:
        start = datetime.date.fromisoformat(from_date or "")
        # Forem counts top=N back from now, including for historical windows,
        # so the reach always runs to today and _in_window enforces to_date.
        # The extra day keeps all of from_date: a now-anchored cutoff of
        # exactly N days lands partway through it.
        return max(1, (_today() - start).days + 1)
    except ValueError:
        return 30


# The pipeline calls a source once per subquery, and the tag feed does not
# depend on the subquery, so identical URLs are fetched once per process.
_RESPONSE_CACHE: dict[str, list[dict[str, Any]]] = {}
_URL_LOCKS: dict[str, threading.Lock] = {}
_LOCKS_GUARD = threading.Lock()


def clear_cache() -> None:
    with _LOCKS_GUARD:
        _RESPONSE_CACHE.clear()
        _URL_LOCKS.clear()


def _get_list(
    url: str, headers: dict[str, str] | None = None, deadline: float | None = None,
) -> list[dict[str, Any]]:
    # Concurrent subquery streams can request the same URL; the per-URL lock
    # makes the second caller wait for the first fetch instead of repeating it.
    with _LOCKS_GUARD:
        lock = _URL_LOCKS.setdefault(url, threading.Lock())
    with lock:
        if url not in _RESPONSE_CACHE:
            data = http.request(
                "GET", url, headers=headers, timeout=15, retries=2,
                deadline_monotonic=min(
                    time.monotonic() + REQUEST_DEADLINE_SECONDS,
                    deadline if deadline is not None else float("inf"),
                ),
                owned_get=True,
            )
            if not isinstance(data, list):
                # Forem list endpoints always return a JSON array; anything
                # else is a changed or error response, not "no matches".
                raise ValueError(f"unexpected dev.to response shape: {type(data).__name__}")
            _RESPONSE_CACHE[url] = [row for row in data if isinstance(row, dict)]
        return [dict(row) for row in _RESPONSE_CACHE[url]]


def _published(article: dict[str, Any]) -> str:
    return str(article.get("published_at") or "")[:10]


def _fetch_rows(
    base_url: str,
    params: dict[str, Any],
    to_date: str | None,
    *,
    label: str,
    deadline: float,
    partial_errors: list[str],
    headers: dict[str, str] | None = None,
) -> list[dict[str, Any]]:
    """News adaptation: one page even for historical windows."""
    return _get_list(f"{base_url}?{urllib.parse.urlencode(params)}", headers=headers)


def _top_engaged(rows: list[dict[str, Any]], limit: int) -> list[dict[str, Any]]:
    return sorted(
        rows,
        key=lambda row: int(row.get("public_reactions_count") or row.get("positive_reactions_count") or 0),
        reverse=True,
    )[:limit]


def _in_window(article: dict[str, Any], from_date: str | None, to_date: str | None) -> bool:
    published = _published(article)
    if not published:
        return True
    if from_date and published < from_date:
        return False
    if to_date and published > to_date:
        return False
    return True


def _article_text(article: dict[str, Any]) -> str:
    tags = article.get("tag_list") or []
    if isinstance(tags, str):
        tags = [t.strip() for t in tags.split(",")]
    return " ".join([str(article.get("title") or ""), str(article.get("description") or ""), " ".join(tags)])


def search_devto(
    topic: str,
    from_date: str | None = None,
    to_date: str | None = None,
    *,
    depth: str = "default",
    tags: list[str] | None = None,
    search_query: str | None = None,
) -> dict[str, Any]:
    """Fetch tag-feed and keyword-search articles for the topic.

    Returns ``{"articles": [...], "tags": [...], "errors": [...]}``. A failed
    endpoint is recorded in ``errors`` and the other endpoint still counts.
    """
    days = _window_days(from_date, to_date)
    historical = _is_historical(to_date)
    paging_deadline = time.monotonic() + HISTORICAL_BUDGET_SECONDS
    resolved_tags = resolve_tags(tags, depth)
    articles: dict[int, dict[str, Any]] = {}
    errors: list[str] = []
    partial_errors: list[str] = []

    for tag in resolved_tags:
        params = {"tag": tag, "top": days, "per_page": TAG_PER_PAGE}
        try:
            rows = _fetch_rows(
                ARTICLES_URL, params, to_date, label=f"tag '{tag}'",
                deadline=paging_deadline, partial_errors=partial_errors,
            )
        except Exception as exc:
            errors.append(f"tag {tag}: {exc}")
            _log(f"tag feed failed for '{tag}': {exc}")
            continue
        rows = [row for row in rows if row.get("id") is not None and _in_window(row, from_date, to_date)]
        if historical:
            rows = _top_engaged(rows, TAG_PER_PAGE)
        kept = 0
        for row in rows:
            row.setdefault("_devto_match", f"tag:{tag}")
            articles.setdefault(row["id"], row)
            kept += 1
        _log(f"tag '{tag}': {kept} articles in window")

    # Planner queries quote phrases for engines with phrase syntax; Forem
    # search treats the quotes as literal characters.
    query = (search_query or topic or "").replace('"', " ").strip()
    query = " ".join(query.split())
    if query:
        per_page = SEARCH_PER_PAGE.get(depth, SEARCH_PER_PAGE["default"])
        params = {"q": query, "top": days, "per_page": per_page}
        try:
            rows = _fetch_rows(
                SEARCH_URL, params, to_date, label=f"search '{query}'",
                deadline=paging_deadline, partial_errors=partial_errors, headers=_SEARCH_HEADERS,
            )
        except Exception as exc:
            errors.append(f"search: {exc}")
            _log(f"search failed for '{query}': {exc}")
            rows = []
        kept = dropped = 0
        relevant = []
        for row in rows:
            if row.get("id") is None or not _in_window(row, from_date, to_date):
                continue
            if token_overlap_relevance(topic or query, _article_text(row)) < SEARCH_RELEVANCE_FLOOR:
                dropped += 1
                continue
            relevant.append(row)
        if historical:
            # A current window keeps the newest page; a past one keeps the
            # most-engaged in-window hits so the item count stays comparable.
            relevant = _top_engaged(relevant, per_page)
        for row in relevant:
            row.setdefault("_devto_match", "search")
            articles.setdefault(row["id"], row)
            kept += 1
        _log(f"search '{query}': kept {kept}, dropped {dropped} off-topic")

    result: dict[str, Any] = {"articles": list(articles.values()), "tags": resolved_tags, "errors": errors}
    if partial_errors:
        result["partial_error"] = "; ".join(partial_errors + errors)
    attempted = len(resolved_tags) + (1 if query else 0)
    if attempted and len(errors) == attempted:
        # Every endpoint failed: surface it so the run reports a source
        # failure instead of a quiet empty result.
        result["error"] = "; ".join(errors)
    return result


def parse_devto_response(response: dict[str, Any], query: str = "") -> list[dict[str, Any]]:
    """Map Forem articles to engine item dicts (the HN item shape)."""
    items: list[dict[str, Any]] = []
    for article in response.get("articles") or []:
        reactions = int(article.get("public_reactions_count") or article.get("positive_reactions_count") or 0)
        comments = int(article.get("comments_count") or 0)
        user = article.get("user") or {}
        content_score = token_overlap_relevance(query, _article_text(article)) if query else 0.5
        relevance = min(1.0, 0.7 * content_score + min(0.3, (reactions + comments) / 100))
        tags = article.get("tag_list") or []
        if isinstance(tags, str):
            tags = [t.strip() for t in tags.split(",") if t.strip()]
        items.append({
            "id": str(article.get("id")),
            "title": str(article.get("title") or "").strip(),
            "url": str(article.get("url") or ""),
            "author": str(user.get("username") or user.get("name") or ""),
            "date": str(article.get("published_at") or "")[:10] or None,
            "timestamp": article.get("published_at"),
            "origin": article.get("canonical_url"),
            "text": str(article.get("description") or "").strip(),
            "engagement": {"reactions": reactions, "comments": comments},
            "relevance": round(relevance, 2),
            "why_relevant": f"dev.to article ({article.get('_devto_match', 'match')})",
            "metadata": {
                "tags": tags,
                "reading_time_minutes": article.get("reading_time_minutes"),
                "ai_disclosure_level": article.get("ai_disclosure_level"),
                "match": article.get("_devto_match"),
            },
        })
    return items
