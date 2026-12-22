"""One-request transport for the News host. Uses no proxy, cookies or redirects."""

import http.client
import json
import urllib.parse

_MAX_BYTES = 512 * 1024
_ENDPOINTS = {
    "hn": ("GET", "https://hn.algolia.com/api/v1/search"),
    "devto": ("GET", "https://dev.to/api/articles/search"),
    "v2ex": ("GET", "https://www.sov2ex.com/api/search"),
    "juejin": ("POST", "https://api.juejin.cn/search_api/v1/search"),
}
_source = None
_used = False


class HTTPError(Exception):
    pass


def authorize(source):
    global _source
    if _source is not None or source not in _ENDPOINTS:
        raise HTTPError("invalid source")
    _source = source


def _send(host, method, path, headers, body):
    connection = http.client.HTTPSConnection(host, timeout=15)
    try:
        connection.request(method, path, body=body, headers=headers)
        response = connection.getresponse()
        if response.status != 200:
            raise HTTPError("unexpected HTTP status")
        data = response.read(_MAX_BYTES + 1)
        if len(data) > _MAX_BYTES:
            raise HTTPError("oversized response")
        return data
    finally:
        connection.close()


def request(method, url, *, headers=None, json_data=None, **_):
    global _used
    if _used or _source is None:
        raise HTTPError("request budget exhausted")
    _used = True
    try:
        parts = urllib.parse.urlsplit(url)
        endpoint = urllib.parse.urlunsplit((parts.scheme, parts.netloc, parts.path, "", ""))
        if (method, endpoint) != _ENDPOINTS[_source] or parts.fragment:
            raise HTTPError("invalid endpoint")
        allowed_headers = {
            "Accept": "application/vnd.forem.api-v1+json" if _source == "devto" else "application/json",
            "User-Agent": "always-on-agent-news",
            "Accept-Encoding": "identity",
        }
        body = None
        if method == "POST":
            allowed_headers["Content-Type"] = "application/json"
            body = json.dumps(json_data, ensure_ascii=True).encode("utf-8")
        path = parts.path + ("?" + parts.query if parts.query else "")
        raw = _send(parts.hostname, method, path, allowed_headers, body)
        if len(raw) > _MAX_BYTES:
            raise HTTPError("oversized response")
        return json.loads(raw.decode("utf-8"), parse_constant=_reject_constant)
    except Exception:
        raise HTTPError("source request failed") from None


def _reject_constant(_):
    raise ValueError("non-finite JSON number")
