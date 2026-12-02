"""Local pixel-lock compositor. No network, publication or file writes."""
from __future__ import annotations

import io
from PIL import Image, UnidentifiedImageError
import numpy as np

MAX_PIXELS = 24_000_000
MAX_BYTES = 25 * 1024 * 1024


def _decode(data: bytes, mask: bool = False) -> Image.Image:
    if not data or len(data) > MAX_BYTES:
        raise ValueError("Invalid image byte size")
    try:
        with Image.open(io.BytesIO(data)) as im:
            if im.width * im.height > MAX_PIXELS or getattr(im, "n_frames", 1) != 1:
                raise ValueError("Unsupported image size or frame count")
            if mask and im.format != "PNG":
                raise ValueError("Mask must be PNG")
            im.load()
            return im.convert("RGBA")
    except (UnidentifiedImageError, OSError, Image.DecompressionBombError) as exc:
        raise ValueError("Invalid image") from exc


def pixel_lock(original: bytes, candidate: bytes, mask: bytes) -> tuple[bytes, dict]:
    """Return lossless RGBA PNG and pixel QC; white permits, black locks.

    Equality is defined on decoded RGBA pixels, not compressed file bytes.
    No resize, color adjustment, feathering or external provider calls.
    """
    src, edit, m = _decode(original), _decode(candidate), _decode(mask, True)
    if src.size != edit.size or src.size != m.size:
        raise ValueError("Image and mask dimensions must match")
    a, b, q = np.asarray(src), np.asarray(edit), np.asarray(m)
    v = q[:, :, 0]
    if np.any((v != 0) & (v != 255)) or np.any(q[:, :, 1] != v) or np.any(q[:, :, 2] != v) or np.any(q[:, :, 3] != 255):
        raise ValueError("Mask must be opaque binary black and white")
    allowed = v == 255
    changed = np.any(a != b, axis=2)
    result = a.copy()
    result[allowed] = b[allowed]
    final_changed = np.any(a != result, axis=2)
    violations = int(np.count_nonzero(final_changed & ~allowed))
    if violations:
        raise RuntimeError("Pixel lock invariant failed")
    out = io.BytesIO()
    Image.fromarray(result).save(out, format="PNG")
    return out.getvalue(), {
        "width": src.width, "height": src.height,
        "allowed_pixels": int(np.count_nonzero(allowed)),
        "protected_pixels": int(np.count_nonzero(~allowed)),
        "candidate_protected_changes": int(np.count_nonzero(changed & ~allowed)),
        "result_changed_pixels": int(np.count_nonzero(final_changed)),
        "protection_violations": violations,
        "qc": "PASS",
    }
