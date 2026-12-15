"""Immutable PNG revisions within an existing local job."""
from __future__ import annotations

import errno
import hashlib
import json
import os
import re
from datetime import datetime, timezone
from pathlib import Path
from tempfile import TemporaryDirectory

from .difference_map import difference_map
from .pixel_lock import _decode

VERSION_ID = re.compile(r"V-[a-f0-9]{64}")
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
ASSETS = {"result.png", "mask.png", "difference.png", "version.json"}


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def job_asset(folder: Path, metadata: dict) -> bytes:
    name = metadata.get("stored_name")
    if not isinstance(name, str) or not name or Path(name).name != name:
        raise ValueError("Invalid job asset metadata")
    path = (folder / name).resolve()
    if path.parent != folder or not path.is_file():
        raise ValueError("Required job asset is missing")
    return path.read_bytes()


def read_version(folder: Path) -> dict:
    return json.loads((folder / "version.json").read_text(encoding="utf-8"))


def list_versions(job: Path) -> list[dict]:
    folder = job / "versions"
    if not folder.is_dir():
        return []
    if folder.resolve() != folder:
        raise ValueError("Invalid versions directory")
    versions = [read_version(child) for child in folder.iterdir()
                if VERSION_ID.fullmatch(child.name) and child.is_dir() and child.resolve() == child]
    return sorted(versions, key=lambda version: (version["created_at"], version["version_id"]), reverse=True)


def version_asset(job: Path, version_id: str, filename: str) -> Path:
    if not VERSION_ID.fullmatch(version_id) or filename not in ASSETS:
        raise FileNotFoundError(filename)
    folder = job / "versions" / version_id
    target = folder / filename
    if folder.resolve() != folder or target.resolve().parent != folder or not target.is_file():
        raise FileNotFoundError(filename)
    return target


def save_version(job: Path, manifest: dict, result: bytes, uploaded_mask: bytes | None, *, hero: dict | None = None) -> dict:
    if not result.startswith(PNG_SIGNATURE):
        raise ValueError("Result must be PNG")
    result_size = _decode(result).size
    original = job_asset(job, manifest.get("source") or {})
    if _decode(original).size != result_size:
        raise ValueError("Result dimensions must match the original")

    job_mask = manifest.get("mask")
    mask = uploaded_mask if uploaded_mask is not None else job_asset(job, job_mask) if job_mask else None
    result_hash = sha256(result)
    snapshot = {
        "job_revision": manifest.get("revision", 1),
        "source": {**manifest["source"], "sha256": sha256(original)},
        "references": manifest.get("references", []),
        "operations": manifest.get("operations", []),
        "protected_elements": manifest.get("protected_elements", []),
        "provider": manifest.get("provider"),
        "prompt_original": manifest.get("prompt_original"),
        "prompt_prepared": manifest.get("prompt_prepared"),
        "prompt_mode": manifest.get("prompt_mode"),
        "template": manifest.get("template"),
        "mask": {"sha256": sha256(mask), "origin": "uploaded" if uploaded_mask is not None else "job"} if mask is not None else None,
        "result": {"sha256": result_hash, "width": result_size[0], "height": result_size[1], "size_bytes": len(result)},
    }
    if hero is not None:
        snapshot["hero"] = hero
    version_id = "V-" + sha256(json.dumps(snapshot, sort_keys=True, ensure_ascii=False).encode())
    versions = job / "versions"
    if versions.resolve() != versions:
        raise ValueError("Invalid versions directory")
    versions.mkdir(exist_ok=True)
    destination = versions / version_id
    if destination.resolve() != destination:
        raise ValueError("Invalid version directory")
    if destination.exists():
        return read_version(destination)

    delta = None
    qc = {"qc": "NOT_RUN"}
    if mask is not None:
        delta, report = difference_map(original, result, result, mask)
        qc = {key: report[key] for key in (
            "qc", "allowed_pixels", "protected_pixels", "protection_violations", "final_changed_pixels",
        )}
    record = {
        "version_id": version_id,
        "job_id": manifest["job_id"],
        "created_at": datetime.now(timezone.utc).isoformat(),
        "action": "RESULT_VERSION_SAVED",
        **snapshot,
        "qc": qc,
    }
    # A revision becomes visible only after its complete directory is renamed into place.
    with TemporaryDirectory(prefix=".pending-", dir=versions) as pending:
        staging = Path(pending) / "version"
        staging.mkdir()
        (staging / "result.png").write_bytes(result)
        if mask is not None and delta is not None:
            (staging / "mask.png").write_bytes(mask)
            (staging / "difference.png").write_bytes(delta)
        (staging / "version.json").write_text(json.dumps(record, ensure_ascii=False, indent=2), encoding="utf-8")
        try:
            os.rename(staging, destination)
        except OSError as exc:
            if exc.errno not in (errno.EEXIST, errno.ENOTEMPTY):
                raise
            return read_version(destination)
    return record
