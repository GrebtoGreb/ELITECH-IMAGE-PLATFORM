"""Read-only audit history and historical manifest reconstruction.

Snapshots are derived from the current manifest by reversing recorded before/after
deltas. No historical manifest is written back to disk.
"""
from __future__ import annotations

import copy
import json
from pathlib import Path


def read_audit_events(job_folder: Path) -> list[dict]:
    path = job_folder / "audit_log.jsonl"
    if not path.is_file():
        return []
    events: list[dict] = []
    with path.open(encoding="utf-8") as stream:
        for number, line in enumerate(stream, 1):
            if not line.strip():
                continue
            try:
                event = json.loads(line)
            except json.JSONDecodeError as exc:
                raise ValueError(f"Invalid audit JSONL at line {number}") from exc
            if not isinstance(event, dict) or not isinstance(event.get("revision"), int):
                raise ValueError(f"Invalid audit event at line {number}")
            events.append(event)
    return sorted(events, key=lambda item: item["revision"])


def reconstruct_revision(manifest: dict, events: list[dict], revision: int) -> dict | None:
    """Reconstruct known revision without mutating current manifest.

    Return None when the log has gaps or the desired historical state cannot
    be reliably reconstructed.
    """
    current_revision = int(manifest.get("revision", 1))
    if revision < 1 or revision > current_revision:
        return None
    snapshot = copy.deepcopy(manifest)
    if revision == current_revision:
        return snapshot

    by_revision = {event["revision"]: event for event in events}
    for number in range(current_revision, revision, -1):
        event = by_revision.get(number)
        if event is None:
            return None
        changes = event.get("changes")
        if not isinstance(changes, dict):
            return None
        for field, pair in changes.items():
            if not isinstance(pair, dict) or "before" not in pair:
                return None
            snapshot[field] = copy.deepcopy(pair["before"])

    snapshot["revision"] = revision
    # updated_at reflects the timestamp of the requested revision when known.
    requested = by_revision.get(revision)
    if requested and isinstance(requested.get("timestamp"), str):
        snapshot["updated_at"] = requested["timestamp"]
    elif revision == 1:
        snapshot["updated_at"] = snapshot.get("created_at")
    return snapshot
