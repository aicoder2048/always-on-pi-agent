import datetime
import json
import math
import pathlib
import re
import sys
import urllib.parse

# -I excludes the script's directory, so explicitly load only our vendored lib.
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from lib import dates, devto, hackernews, http, juejin, v2ex

_SOURCES = {
    "hn": (hackernews.search_hackernews, hackernews.parse_hackernews_response),
    "devto": (devto.search_devto, devto.parse_devto_response),
    "v2ex": (v2ex.search_v2ex, v2ex.parse_v2ex_response),
    "juejin": (juejin.search_juejin, juejin.parse_juejin_response),
}


def _timestamp(source, value):
    if source in ("devto", "v2ex"):
        if not isinstance(value, str) or not re.match(r"^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d", value):
            raise ValueError("invalid timestamp")
        parsed = dates.parse_date(value[:-1] + "+00:00" if value.endswith("Z") else value)
        if parsed is None:
            raise ValueError("invalid timestamp")
        return math.floor(parsed.timestamp())
    if source == "juejin" and isinstance(value, str) and re.fullmatch(r"[0-9]{1,20}", value):
        value = int(value)
    if type(value) is not int:
        raise ValueError("invalid timestamp")
    return value


def search(source, term, end, days=30):
    if source not in _SOURCES or not isinstance(term, str) or not term.strip():
        raise ValueError("invalid search")
    if type(end) is not int or type(days) is not int or not 1 <= days <= 30:
        raise ValueError("invalid time window")
    start = end - days * 86400
    start_day = datetime.datetime.fromtimestamp(start, datetime.timezone.utc).date().isoformat()
    end_day = datetime.datetime.fromtimestamp(end, datetime.timezone.utc).date().isoformat()

    http.authorize(source)
    retrieve, parse = _SOURCES[source]
    kwargs = {} if source == "devto" else {"window": (start, end)}
    response = retrieve(term, start_day, end_day, depth="quick", **kwargs)
    if response.get("error") or response.get("errors") or response.get("partial_error"):
        raise ValueError("source search failed")

    hits = []
    for item in parse(response, query=term):
        at = _timestamp(source, item["timestamp"])
        if not start <= at <= end:
            continue
        url = item["hn_url"] if source == "hn" else item["url"]
        if source == "devto":
            parts = urllib.parse.urlsplit(url)
            if parts.scheme != "https" or parts.netloc != "dev.to" or parts.path in ("", "/"):
                raise ValueError("invalid article URL")
            url = urllib.parse.urlunsplit((parts.scheme, parts.netloc, parts.path, "", ""))
        elif not re.fullmatch(r"[0-9]{1,20}", str(item["id"])):
            raise ValueError("invalid article ID")
        hit = {"title": item["title"], "text": item["text"], "url": url, "at": at, "heat": item.get("engagement")}
        origin = item["url"] if source == "hn" else item.get("origin")
        if origin:
            hit["origin"] = origin
        hits.append(hit)
    # 简报要先比热度再取舍，多留一些。
    return hits[: 8 if days == 30 else 20]


def main():
    try:
        source, term, end, days = sys.argv[1:]
        print(json.dumps(search(source, term, int(end), int(days)), ensure_ascii=True, allow_nan=False))
    except Exception:
        print("last30days source failed", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
