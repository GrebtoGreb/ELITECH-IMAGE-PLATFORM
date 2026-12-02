"""Exact RGBA audit of original, candidate, final and binary mask."""
from __future__ import annotations

import io
import numpy as np
from PIL import Image
from .pixel_lock import _decode

COLORS = {
    "unchanged": (80, 83, 89),
    "allowed_changed": (37, 141, 86),
    "restored": (229, 163, 35),
    "violation": (229, 57, 53),
}


def difference_map(original: bytes, candidate: bytes, final: bytes, mask: bytes,
                   mode: str = "final") -> tuple[bytes, dict]:
    """Audit the actual final asset, not a recomputed ideal result."""
    if mode not in {"candidate", "final"}:
        raise ValueError("Unknown difference map mode")
    images = [_decode(original), _decode(candidate), _decode(final), _decode(mask, True)]
    if any(im.size != images[0].size for im in images):
        raise ValueError("Image and mask dimensions must match")
    a, b, f, q = map(np.asarray, images)
    v = q[:, :, 0]
    if np.any((v != 0) & (v != 255)) or np.any(q[:, :, 1] != v) or np.any(q[:, :, 2] != v) or np.any(q[:, :, 3] != 255):
        raise ValueError("Mask must be opaque binary black and white")
    allowed = v == 255
    candidate_changed = np.any(a != b, axis=2)
    final_changed = np.any(a != f, axis=2)
    violations = ~allowed & final_changed
    restored = ~allowed & candidate_changed & ~final_changed
    mismatch = allowed & np.any(b != f, axis=2)
    visible = candidate_changed if mode == "candidate" else final_changed
    changed = allowed & visible
    flagged = (~allowed & candidate_changed) if mode == "candidate" else restored
    red = (~allowed & candidate_changed) if mode == "candidate" else violations
    canvas = np.empty((*v.shape, 3), dtype=np.uint8)
    canvas[:] = COLORS["unchanged"]
    canvas[changed] = COLORS["allowed_changed"]
    if mode == "final":
        canvas[flagged] = COLORS["restored"]
    canvas[red] = COLORS["violation"]
    count = lambda x: int(np.count_nonzero(x))
    report = {
        "width": images[0].width, "height": images[0].height,
        "mode": mode, "allowed_pixels": count(allowed),
        "protected_pixels": count(~allowed),
        "candidate_protected_changes": count(~allowed & candidate_changed),
        "restored_pixels": count(restored),
        "final_changed_pixels": count(final_changed),
        "protection_violations": count(violations),
        "allowed_candidate_mismatches": count(mismatch),
        "qc": "FAIL" if count(violations) or count(mismatch) else "PASS",
        "map_counts": {"allowed_changed": count(changed), "restored": count(restored) if mode == "final" else 0,
                       "violation": count(red), "unchanged": int(v.size) - count(changed) - count(red) - (count(restored) if mode == "final" else 0)},
    }
    out = io.BytesIO()
    Image.fromarray(canvas).save(out, format="PNG")
    return out.getvalue(), report
