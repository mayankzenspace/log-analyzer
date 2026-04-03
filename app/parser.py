"""Heuristic log line parsing — tolerates syslog, JSON lines, nginx-ish, and plain text."""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

from dateutil import parser as date_parser

LEVEL_PATTERN = re.compile(
    r"\b(TRACE|DEBUG|INFO|INFORMATION|NOTICE|WARN|WARNING|ERR|ERROR|CRITICAL|FATAL|EMERG)\b",
    re.I,
)
ISO_LIKE = re.compile(
    r"(?P<ts>\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)"
)
SYSLOG_TS = re.compile(r"^(?P<ts>\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2})\b")
NGINX_LIKE = re.compile(
    r'^(?P<ip>\S+)\s+-\s+-\s+\[(?P<ts>[^\]]+)\]\s+"(?P<method>\S+)\s+(?P<path>\S+)'
)

VALID_PROFILES = frozenset({"auto", "jsonl", "access", "syslog", "plain"})


@dataclass
class ParsedLine:
    raw: str
    timestamp: datetime | None
    level: str | None
    message: str
    source: str | None
    meta: dict[str, Any]


def _normalize_level(raw: str | None) -> str | None:
    if not raw:
        return None
    u = raw.upper()
    if u in ("INFORMATION",):
        return "INFO"
    if u in ("WARN", "WARNING"):
        return "WARN"
    if u in ("ERR", "ERROR"):
        return "ERROR"
    if u in ("FATAL", "EMERG"):
        return "CRITICAL"
    return u


def _parse_ts(text: str) -> datetime | None:
    text = text.strip()
    if not text:
        return None
    try:
        dt = date_parser.parse(text, fuzzy=False)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt
    except (ValueError, TypeError, OverflowError):
        return None


def _try_json_line(line: str, line_no: int) -> ParsedLine | None:
    if not line.lstrip().startswith("{"):
        return None
    try:
        obj = json.loads(line)
    except json.JSONDecodeError:
        return None
    ts = None
    lvl = None
    msg = ""
    src = None
    if isinstance(obj, dict):
        for k in ("ts", "time", "timestamp", "@timestamp"):
            if k in obj:
                v = obj[k]
                if isinstance(v, (int, float)):
                    ts = datetime.fromtimestamp(float(v), tz=timezone.utc)
                elif isinstance(v, str):
                    ts = _parse_ts(v)
                break
        for k in ("level", "severity", "loglevel", "status"):
            if k in obj and isinstance(obj[k], str):
                lvl = _normalize_level(obj[k])
                break
        for k in ("msg", "message", "text", "error"):
            if k in obj:
                msg = str(obj[k])
                break
        if not msg:
            msg = json.dumps(obj, ensure_ascii=False)[:500]
        for k in ("logger", "source", "service", "component"):
            if k in obj and obj[k]:
                src = str(obj[k])
                break
    if not lvl:
        m = LEVEL_PATTERN.search(line)
        if m:
            lvl = _normalize_level(m.group(1))
    return ParsedLine(
        raw=line,
        timestamp=ts,
        level=lvl,
        message=msg or line[:2000],
        source=src,
        meta={"line_no": line_no, "format": "json"},
    )


def _try_nginx_line(line: str, line_no: int) -> ParsedLine | None:
    nm = NGINX_LIKE.match(line)
    if not nm:
        return None
    raw_ts = nm.group("ts")
    ts = _parse_ts(raw_ts.replace(":", " ", 1) if ":" in raw_ts else raw_ts)
    code_m = re.search(r'" (\d{3}) ', line)
    status = code_m.group(1) if code_m else None
    lvl = (
        "ERROR"
        if status and int(status) >= 500
        else ("WARN" if status and int(status) >= 400 else "INFO")
    )
    return ParsedLine(
        raw=line,
        timestamp=ts,
        level=lvl,
        message=f"{nm.group('method')} {nm.group('path')}" + (f" → {status}" if status else ""),
        source="access",
        meta={"line_no": line_no, "format": "nginx", "status": status},
    )


def _parse_text_fallback(line: str, line_no: int) -> ParsedLine:
    sm = SYSLOG_TS.match(line)
    ts = _parse_ts(sm.group("ts")) if sm else None
    if sm and not ts:
        ts = _parse_ts(f"{datetime.now(timezone.utc).year} {sm.group('ts')}")

    rest = line
    if sm:
        rest = line[sm.end() :].strip()

    lvl = None
    lm = LEVEL_PATTERN.search(rest)
    if lm:
        lvl = _normalize_level(lm.group(1))

    im = ISO_LIKE.search(line)
    if im and not ts:
        ts = _parse_ts(im.group("ts"))

    message = rest
    if not ts and im:
        message = line.replace(im.group("ts"), "", 1).strip()

    return ParsedLine(
        raw=line,
        timestamp=ts,
        level=lvl,
        message=message[:4000] if message else line[:4000],
        source=None,
        meta={"line_no": line_no, "format": "text"},
    )


def parse_line(line: str, line_no: int, profile: str = "auto") -> ParsedLine:
    line = line.rstrip("\n\r")
    prof = (profile or "auto").lower().strip()
    if prof not in VALID_PROFILES:
        prof = "auto"

    if not line.strip():
        return ParsedLine(
            raw=line,
            timestamp=None,
            level=None,
            message="",
            source=None,
            meta={"line_no": line_no, "empty": True},
        )

    if prof == "jsonl":
        j = _try_json_line(line, line_no)
        if j:
            return j
        return _parse_text_fallback(line, line_no)

    if prof == "access":
        n = _try_nginx_line(line, line_no)
        if n:
            return n
        return _parse_text_fallback(line, line_no)

    if prof == "plain":
        return _parse_text_fallback(line, line_no)

    if prof == "syslog":
        return _parse_text_fallback(line, line_no)

    # auto
    if line.lstrip().startswith("{"):
        j = _try_json_line(line, line_no)
        if j:
            return j
    n = _try_nginx_line(line, line_no)
    if n:
        return n
    return _parse_text_fallback(line, line_no)
