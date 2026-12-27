"""Opt-in, server-side feedback. Never fall back to the trace credential."""
import http.client
import json
import os
import re
import urllib.request
from urllib.parse import urlsplit

from ._export import _NoRedirect


def feedback(trace_id, *, event_id, kind, occurred_at, value=None, action="record",
             replaces_event_id=None, outcome_key=None, reason_code=None,
             endpoint=None, feedback_key=None):
    """Send one event with a stable ID and UTC millisecond timestamp. Return acceptance."""
    try:
        base = (endpoint or os.getenv("EVALKIT_ENDPOINT", "http://127.0.0.1:3000")).rstrip("/")
        url = urlsplit(base)
        key = feedback_key or os.getenv("EVALKIT_FEEDBACK_KEY", "")
        if (not url.hostname or url.username or url.password or url.query or url.fragment
                or not (url.scheme == "https" or (url.scheme == "http"
                        and url.hostname in {"127.0.0.1", "localhost", "::1"}))
                or not re.fullmatch(r"ekf_[a-f0-9]{64}", key)):
            return False
        event = dict(traceId=trace_id, eventId=event_id, occurredAt=occurred_at,
                     type=kind, value=value, action=action, outcomeKey=outcome_key,
                     replacesEventId=replaces_event_id, reasonCode=reason_code)
        data = json.dumps({k: v for k, v in event.items() if v is not None},
                          allow_nan=False).encode()
        if len(data) > 8192:
            return False
        req = urllib.request.Request(base + "/api/v1/feedback", data, {
            "Authorization": "Bearer " + key, "Content-Type": "application/json"})
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())
        with opener.open(req, timeout=2) as res:
            return res.status == 202
    except (OSError, ValueError, TypeError, AttributeError, http.client.HTTPException):
        return False
