# Adapted from last30days-skill (mvanhorn), MIT; see ../SKILL.md and LICENSE.
"""Hacker News search via Algolia API (free, no auth required).

Uses hn.algolia.com/api/v1 for story discovery and comment enrichment.
No API key needed - just HTTP calls via stdlib urllib.
"""

import datetime
import html
import math
from typing import Any, Dict, List, Optional

import re

from . import http, log
from .query import extract_core_subject
from .relevance import token_overlap_relevance

# Common HN prefixes that can cause false-positive keyword matches
_HN_PREFIXES = re.compile(r"^(Tell HN|Show HN|Ask HN|Launch HN)\s*:\s*", re.IGNORECASE)

ALGOLIA_SEARCH_URL = "https://hn.algolia.com/api/v1/search"

DEPTH_CONFIG = {
    "quick": 15,
    "default": 30,
    "deep": 60,
}

MIN_STORY_POINTS = 2
HN_OVERFETCH_MULTIPLIER = 2



def _log(msg: str):
    log.source_log("HN", msg, tty_only=False)


def _date_to_unix(date_str: str) -> int:
    """Convert YYYY-MM-DD to Unix timestamp (start of day UTC)."""
    parts = date_str.split("-")
    year, month, day = int(parts[0]), int(parts[1]), int(parts[2])
    dt = datetime.datetime(year, month, day, tzinfo=datetime.timezone.utc)
    return int(dt.timestamp())


def _unix_to_date(ts: int) -> str:
    """Convert Unix timestamp to YYYY-MM-DD."""
    dt = datetime.datetime.fromtimestamp(ts, tz=datetime.timezone.utc)
    return dt.strftime("%Y-%m-%d")


def _strip_html(text: str) -> str:
    """Strip HTML tags and decode entities from HN comment text."""
    text = re.sub(r'<p>', '\n', text)
    text = re.sub(r'<[^>]+>', '', text)
    return html.unescape(text).strip()


def _story_hits(response: Any) -> list[dict[str, Any]]:
    if not isinstance(response, dict) or not isinstance(response.get("hits"), list):
        raise ValueError("unexpected Hacker News response shape")
    return [
        hit for hit in response["hits"]
        if isinstance(hit, dict) and isinstance(hit.get("title", ""), str)
    ]


def _story_count(value: Any) -> int:
    return value if type(value) is int and value > 0 else 0


def search_hackernews(
    topic: str,
    from_date: str,
    to_date: str,
    depth: str = "default",
    *,
    window: tuple[int, int] | None = None,
) -> Dict[str, Any]:
    """Search Hacker News via Algolia API.

    Args:
        topic: Search topic
        from_date: Start date (YYYY-MM-DD)
        to_date: End date (YYYY-MM-DD)
        depth: 'quick', 'default', or 'deep'

    Returns:
        Dict with Algolia response (contains 'hits' list).
    """
    count = DEPTH_CONFIG.get(depth, DEPTH_CONFIG["default"])
    fetch_count = count * HN_OVERFETCH_MULTIPLIER
    from_ts = _date_to_unix(from_date)
    to_ts = _date_to_unix(to_date) + 86400  # Include the end date

    # Use extracted core subject instead of raw topic for cleaner Algolia matching.
    # Strip quotes/edge punctuation before and after core extraction so planner-quoted
    # proper nouns like '"Claude Code"' never leak unbalanced quotes into optionalWords.
    core_flat = _normalize_query(topic)
    _log(f"Searching for '{core_flat}' (raw: '{topic}', since {from_date}, count={count})")

    # Use relevance-sorted search. The HN Algolia index only allows
    # `created_at_i` in numericFilters; `points` is NOT in its
    # `numericAttributesForFiltering`, so a `points>N` clause makes the API
    # return HTTP 400 ("invalid numeric attribute(points)") and zero stories.
    # Low-engagement stories are filtered client-side after overfetching so the
    # invalid numeric filter is not reintroduced.
    # NOTE: restrictSearchableAttributes=title omitted intentionally — it would
    # miss Ask HN/Show HN threads where the topic appears in the body.
    params = {
        "query": core_flat,
        "tags": "story",
        "numericFilters": f"created_at_i>{from_ts},created_at_i<{to_ts}",
        "hitsPerPage": str(fetch_count),
    }
    # Algolia defaults to AND across query tokens, so a 4-5 word theme query
    # matches no stories. Mark all-but-the-first token as optional so Algolia
    # ranks by how many tokens match instead of requiring every one.
    if window is not None:
        params["numericFilters"] = f"created_at_i>={window[0]},created_at_i<={window[1]}"
    tokens = core_flat.split()
    if len(tokens) > 1:
        params["optionalWords"] = " ".join(tokens[1:])

    from urllib.parse import urlencode
    url = f"{ALGOLIA_SEARCH_URL}?{urlencode(params)}"

    try:
        response = http.request("GET", url, timeout=30)
        raw_hits = _story_hits(response)
    except http.HTTPError as e:
        _log(f"Search failed: {e}")
        return {"hits": [], "error": str(e)}
    except Exception as e:
        _log(f"Search failed: {e}")
        return {"hits": [], "error": str(e)}

    qualifying_hits = [
        hit for hit in raw_hits
        if _story_count(hit.get("points")) > MIN_STORY_POINTS
    ]
    hits = qualifying_hits[:count]
    dropped_low_engagement = len(raw_hits) - len(qualifying_hits)
    if dropped_low_engagement:
        _log(f"Filtered {dropped_low_engagement}/{len(raw_hits)} low-engagement stories")
    response = {**response, "hits": hits}
    _log(f"Found {len(hits)} stories")
    return response


_WORD_BOUNDARY_RE_CACHE: Dict[str, "re.Pattern[str]"] = {}
_EDGE_PUNCT_LEFT = '"\'?!;:()[]{}“”‘’'
_EDGE_PUNCT_RIGHT = '"\'?!.;:()[]{}“”‘’'


def _clean_query_token(token: str) -> str:
    """Strip quotes and edge punctuation while keeping tech symbols (C++, C#, .NET)."""
    cleaned = token.lstrip(_EDGE_PUNCT_LEFT).rstrip(_EDGE_PUNCT_RIGHT)
    if cleaned.startswith(".."):
        cleaned = cleaned.lstrip(".")
    return "" if cleaned == "." else cleaned


def _flatten_query_for_algolia(text: str) -> str:
    """Normalise query for Algolia + post-filter comparison.

    Multi-keyword theme queries frequently contain commas (delimiters),
    hyphens (compound terms like ``ts-bun-node``), planner quotes
    (``"Claude Code"``), or trailing punctuation (``What is Rust?``).
    Flatten them to spaces and strip quotes/edge punctuation so the search
    parameter and the post-filter operate on the same shape while preserving
    symbol-edged tech terms like ``C++``, ``C#``, ``F#``, and ``.NET``.
    """
    raw_tokens = text.replace(",", " ").replace("-", " ").split()
    tokens = [cleaned for tok in raw_tokens if (cleaned := _clean_query_token(tok))]
    return " ".join(tokens)


def _normalize_query(text: str) -> str:
    """Extract core subject and flatten/strip quotes and edge punctuation."""
    flat = _flatten_query_for_algolia(text)
    if not flat:
        return ""
    return _flatten_query_for_algolia(extract_core_subject(flat))


def _word_boundary_pattern(word: str) -> "re.Pattern[str]":
    """Build a cached whole-token regex that works on symbol-edged terms."""
    pattern = _WORD_BOUNDARY_RE_CACHE.get(word)
    if pattern is None:
        if word[-1].isalnum() or word[-1] == "_":
            trailing = r"(?!\w)"
        else:
            trailing = rf"(?![A-Za-z_{re.escape(word[-1])}])"
        pattern = re.compile(rf"(?<!\w){re.escape(word)}{trailing}")
        _WORD_BOUNDARY_RE_CACHE[word] = pattern
    return pattern


def _title_matches_query(title: str, query: str, author: str = "") -> bool:
    """Check if any query token appears as a whole token in the title.

    Returns True when the query is empty (no filter), or when at least one
    query token matches as a whole token in the title after stripping
    "Tell HN:", "Show HN:", "Ask HN:", "Launch HN:" prefixes.

    We previously required *every* token to appear (all-words), which killed
    every Algolia hit on multi-keyword themes like "claude, personal agents,
    agentic infra" because real HN titles never contain all five tokens
    verbatim. Relaxing to any-word matches Algolia's `optionalWords` behaviour
    in `search_hackernews`. Token-overlap relevance scoring at parse time
    demotes hits where only one weak token matched, so the loosened gate
    won't surface noise to the top of the ranking.

    Word-character lookarounds (rather than ``\\b`` or naive substring) prevent
    short tokens like ``ai`` or ``ts`` from matching unrelated words like
    ``email`` or ``artists`` while still matching symbol-edged tech terms like
    ``C++``, ``C#``, ``F#``, and ``.NET``.
    """
    if not query:
        return True
    stripped = _HN_PREFIXES.sub("", title).strip()
    check_text = stripped.lower()
    # Normalise the query the same way search_hackernews does so post-filter
    # tokens line up with what Algolia actually saw.
    query_words = [w for w in _normalize_query(query).lower().split() if w]
    if not query_words:
        return True
    for word in query_words:
        if _word_boundary_pattern(word).search(check_text):
            return True
    return False


def parse_hackernews_response(response: Dict[str, Any], query: str = "") -> List[Dict[str, Any]]:
    """Parse Algolia response into normalized item dicts.

    Args:
        response: Algolia search response
        query: Original search query for token-overlap relevance scoring

    Returns:
        List of item dicts ready for normalization.
    """
    try:
        hits = _story_hits(response)
    except ValueError:
        return []
    # Post-filter: remove items where query only matched an HN prefix like "Tell HN:"
    if query:
        before = len(hits)
        hits = [
            h for h in hits
            if _title_matches_query(h.get("title", ""), query, h.get("author", ""))
            or (
                isinstance(h.get("story_text"), str)
                and _title_matches_query(_strip_html(h["story_text"]), query)
            )
        ]
        dropped = before - len(hits)
        if dropped:
            _log(f"Prefix filter removed {dropped}/{before} false-positive hits for '{query}'")
    items = []

    for i, hit in enumerate(hits):
        object_id = hit.get("objectID", "")
        story_text = hit.get("story_text")
        text = _strip_html(story_text) if isinstance(story_text, str) else ""
        points = _story_count(hit.get("points"))
        num_comments = _story_count(hit.get("num_comments"))
        created_at_i = hit.get("created_at_i")

        date_str = None
        if type(created_at_i) is int and created_at_i:
            try:
                date_str = _unix_to_date(created_at_i)
            except (OSError, OverflowError, ValueError):
                pass

        # Article URL vs HN discussion URL
        article_url = hit.get("url") or ""
        hn_url = _hn_item_url(object_id)

        # Relevance: blend Algolia rank with token-overlap content matching
        rank_score = max(0.3, 1.0 - (i * 0.02))  # 1.0 -> 0.3 over 35 items
        engagement_boost = min(0.2, math.log1p(points) / 40)
        if query:
            content_score = token_overlap_relevance(query, f"{hit.get('title', '')} {text}")
            relevance = min(1.0, 0.6 * rank_score + 0.4 * content_score + engagement_boost)
        else:
            relevance = min(1.0, rank_score * 0.7 + engagement_boost + 0.1)

        items.append({
            "id": object_id,
            "title": hit.get("title", ""),
            "text": text,
            "url": article_url,
            "hn_url": hn_url,
            "author": hit.get("author", ""),
            "date": date_str,
            "timestamp": created_at_i,
            "engagement": {
                "points": points,
                "comments": num_comments,
            },
            "relevance": round(relevance, 2),
            "why_relevant": f"HN story about {hit.get('title', 'topic')[:60]}",
        })

    return items


def _hn_item_url(item_id: Any) -> str:
    """HN discussion/comment permalink for an item id."""
    return f"https://news.ycombinator.com/item?id={item_id}"
