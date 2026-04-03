"""Aggregate parsed lines into chart-friendly intelligence."""

from __future__ import annotations

import re
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
from typing import Any

from .parser import ParsedLine

TOKEN_SPLIT = re.compile(r"[^\w\-./]+")


def bucket_key(dt: datetime, bucket_minutes: int) -> str:
    dt = dt.astimezone(timezone.utc)
    floored = dt.replace(second=0, microsecond=0)
    m = (floored.minute // bucket_minutes) * bucket_minutes
    floored = floored.replace(minute=m)
    return floored.isoformat().replace("+00:00", "Z")


def analyze(
    lines: list[ParsedLine],
    *,
    bucket_minutes: int = 1,
    top_n: int = 15,
) -> dict[str, Any]:
    non_empty = [p for p in lines if not p.meta.get("empty")]
    total = len(non_empty)

    levels: Counter[str] = Counter()
    sources: Counter[str] = Counter()
    with_ts = [p for p in non_empty if p.timestamp]
    without_ts = [p for p in non_empty if not p.timestamp]

    timeline: dict[str, dict[str, int]] = defaultdict(lambda: defaultdict(int))
    errors_recent: list[dict[str, Any]] = []

    for p in non_empty:
        if p.level:
            levels[p.level] += 1
        if p.source:
            sources[p.source] += 1
        if p.timestamp:
            bk = bucket_key(p.timestamp, bucket_minutes)
            lvl = p.level or "UNKNOWN"
            timeline[bk][lvl] += 1

    # Sort timeline keys
    t_keys = sorted(timeline.keys())
    level_set = set(levels.keys())
    if not level_set:
        level_set = {"UNKNOWN"}

    datasets_levels = []
    color_map = {
        "TRACE": "#94a3b8",
        "DEBUG": "#64748b",
        "INFO": "#38bdf8",
        "NOTICE": "#22d3ee",
        "WARN": "#fbbf24",
        "ERROR": "#fb7185",
        "CRITICAL": "#f472b6",
        "UNKNOWN": "#a78bfa",
    }
    for lvl in sorted(level_set, key=lambda x: (x == "UNKNOWN", x)):
        data = [timeline[k].get(lvl, 0) for k in t_keys]
        datasets_levels.append(
            {
                "label": lvl,
                "data": data,
                "backgroundColor": color_map.get(lvl, "#94a3b8") + "cc",
                "borderColor": color_map.get(lvl, "#94a3b8"),
                "fill": True,
                "tension": 0.35,
            }
        )

    # Histogram by line index if sparse timestamps (bootstrap view)
    line_buckets = 24
    idx_counts = [0] * line_buckets
    if len(with_ts) < max(10, total // 10) and total > 0:
        for p in non_empty:
            ln = int(p.meta.get("line_no", 0))
            slot = min(line_buckets - 1, int((ln / max(total, 1)) * line_buckets))
            idx_counts[slot] += 1
    else:
        idx_counts = []

    # Top message patterns (normalized whitespace / truncated)
    msg_key = Counter()
    for p in non_empty:
        m = re.sub(r"\d{4,}", "<n>", p.message)
        m = re.sub(r"0x[0-9a-f]+", "<hex>", m, flags=re.I)
        m = re.sub(r"\b[0-9a-f]{8}-[0-9a-f-]{27}\b", "<uuid>", m, flags=re.I)
        m = " ".join(m.split())[:120].strip()
        if m:
            msg_key[m] += 1

    top_messages = [{"text": t, "count": c} for t, c in msg_key.most_common(top_n)]

    # Tokens for simple keyword signal (non stopword-ish)
    stop = {
        "the", "a", "an", "to", "of", "in", "for", "on", "at", "is", "was", "it",
        "and", "or", "with", "from", "by", "be", "as", "not", "has", "have",
        "this", "that", "http", "https", "get", "post",
    }
    tok_count: Counter[str] = Counter()
    for p in non_empty:
        words = [w.lower() for w in TOKEN_SPLIT.split(p.message) if len(w) > 2]
        for w in words:
            if w in stop or w.isdigit():
                continue
            tok_count[w] += 1
    top_tokens = [{"word": w, "count": c} for w, c in tok_count.most_common(20)]

    # Severity pulse: last buckets error rate
    now = datetime.now(timezone.utc)
    pulse = {"healthy_ratio": 1.0, "window_label": "recent"}
    if with_ts:
        recent_cut = now - timedelta(minutes=bucket_minutes * 10)
        bad = sum(1 for p in with_ts if p.timestamp and p.timestamp >= recent_cut and p.level in ("ERROR", "CRITICAL", "WARN"))
        good = sum(1 for p in with_ts if p.timestamp and p.timestamp >= recent_cut)
        if good:
            pulse["healthy_ratio"] = max(0.0, 1.0 - (bad / good))

    for p in reversed(non_empty):
        if p.level in ("ERROR", "CRITICAL"):
            errors_recent.append(
                {
                    "time": p.timestamp.isoformat() if p.timestamp else None,
                    "level": p.level,
                    "message": p.message[:500],
                    "line": p.meta.get("line_no"),
                }
            )
        if len(errors_recent) >= 12:
            break

    ts_values = [p.timestamp for p in with_ts if p.timestamp]
    tr_start = min(ts_values).isoformat() if ts_values else None
    tr_end = max(ts_values).isoformat() if ts_values else None

    lvl_labels = list(levels.keys())
    _lvl_data = [levels[k] for k in lvl_labels]
    unlabeled = total - sum(_lvl_data)
    if unlabeled > 0:
        lvl_labels = lvl_labels + ["OTHER"]
        _lvl_data = _lvl_data + [unlabeled]
    if not lvl_labels:
        lvl_labels = ["NEUTRAL"]
        _lvl_data = [total] if total else [0]
    lvl_data = _lvl_data

    return {
        "summary": {
            "total_lines": total,
            "with_timestamp": len(with_ts),
            "without_timestamp": len(without_ts),
            "time_range": {"start": tr_start, "end": tr_end},
            "pulse": pulse,
        },
        "levels_doughnut": {"labels": lvl_labels, "data": lvl_data},
        "sources_bar": {
            "labels": list(dict(sources.most_common(12)).keys()),
            "data": list(dict(sources.most_common(12)).values()),
        },
        "timeline": {
            "labels": t_keys,
            "datasets": datasets_levels,
        },
        "line_index_histogram": {
            "labels": [f"segment {i+1}" for i in range(len(idx_counts))],
            "data": idx_counts,
        },
        "top_messages": top_messages,
        "top_tokens": top_tokens,
        "errors_recent": errors_recent,
    }
