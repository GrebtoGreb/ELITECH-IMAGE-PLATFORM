"""Local, opt-in GrabCut preview. No files are persisted or sent to external APIs."""
from __future__ import annotations

import io
from PIL import Image, UnidentifiedImageError


MAX_PREVIEW_SIDE = 960
MAX_SOURCE_PIXELS = 24_000_000


def segment_object(image_bytes: bytes, rectangle: tuple[int, int, int, int], points: list[tuple[int, int, str]] | None = None) -> bytes:
    """Return transparent RGBA PNG: white + opaque for selected object only.

    Rectangle is (left, top, width, height) in original image coordinates.
    Computation is bounded to a preview and the output is a *proposal*, not an
    approved mask. Fail closed if model cannot isolate an object.
    """
    import cv2
    import numpy as np

    try:
        with Image.open(io.BytesIO(image_bytes)) as input_image:
            if input_image.width * input_image.height > MAX_SOURCE_PIXELS:
                raise ValueError("Изображение слишком большое для локального предпросмотра (максимум 24 Мп).")
            original_width, original_height = input_image.size
            if original_width < 20 or original_height < 20:
                raise ValueError("Изображение слишком маленькое.")
            input_image.load()
            source = input_image.convert("RGB")
    except (UnidentifiedImageError, OSError, Image.DecompressionBombError) as exc:
        raise ValueError("Не удалось прочитать изображение.") from exc

    x, y, w, h = rectangle
    if w < 12 or h < 12 or x < 0 or y < 0 or x + w > original_width or y + h > original_height:
        raise ValueError("Прямоугольник выходит за изображение или слишком мал.")

    points = points or []
    if len(points) > 100:
        raise ValueError("Максимум 100 уточняющих точек.")
    for px, py, kind in points:
        if kind not in {"foreground", "background"} or not (0 <= px < original_width and 0 <= py < original_height):
            raise ValueError("Некорректная уточняющая точка.")
        if kind == "foreground" and not (x <= px < x + w and y <= py < y + h):
            raise ValueError("Точка товара должна находиться внутри рамки.")

    scale = min(1.0, MAX_PREVIEW_SIDE / max(original_width, original_height))
    target_width = max(1, round(original_width * scale))
    target_height = max(1, round(original_height * scale))
    if scale < 1:
        source = source.resize((target_width, target_height), Image.Resampling.BILINEAR)
    rgb = np.asarray(source)
    bgr = cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)

    left = max(1, round(x * target_width / original_width))
    top = max(1, round(y * target_height / original_height))
    right = min(target_width - 1, round((x + w) * target_width / original_width))
    bottom = min(target_height - 1, round((y + h) * target_height / original_height))
    if right - left < 6 or bottom - top < 6:
        raise ValueError("Прямоугольник слишком мал в масштабе предпросмотра.")
    if left >= target_width - 1 or top >= target_height - 1:
        raise ValueError("Область слишком близко к краю изображения.")

    labels = np.zeros((target_height, target_width), dtype=np.uint8)
    background = np.zeros((1, 65), dtype=np.float64)
    foreground = np.zeros((1, 65), dtype=np.float64)
    try:
        cv2.grabCut(bgr, labels, (left, top, right - left, bottom - top),
                    background, foreground, 5, cv2.GC_INIT_WITH_RECT)
        if points:
            # Explicit labels override the initial estimate. The last point wins on overlap.
            radius = max(2, round(min(target_width, target_height) * 0.008))
            for px, py, kind in points:
                cx = min(target_width - 1, round(px * target_width / original_width))
                cy = min(target_height - 1, round(py * target_height / original_height))
                cv2.circle(labels, (cx, cy), radius, int(cv2.GC_FGD if kind == "foreground" else cv2.GC_BGD), -1)
            cv2.grabCut(bgr, labels, None, background, foreground, 5, cv2.GC_INIT_WITH_MASK)
    except cv2.error as exc:
        raise ValueError("Не удалось выделить объект. Попробуйте прямоугольник с небольшим полем фона.") from exc

    selected = np.where((labels == cv2.GC_FGD) | (labels == cv2.GC_PR_FGD), 255, 0).astype(np.uint8)
    if cv2.countNonZero(selected) < 16:
        raise ValueError("Объект не найден. Уточните рамку выделения.")

    # Keep the largest component to reduce disconnected background noise.
    count, components, stats, _ = cv2.connectedComponentsWithStats(selected, connectivity=8)
    if count <= 1:
        raise ValueError("Объект не найден. Уточните рамку выделения.")
    largest = 1 + int(np.argmax(stats[1:, cv2.CC_STAT_AREA]))
    keep = {largest}
    # Preserve components explicitly identified as foreground, even if disconnected.
    if points:
        keep.update(int(v) for v in np.unique(components[labels == cv2.GC_FGD]) if v != 0)
    selected = np.where(np.isin(components, list(keep)), 255, 0).astype(np.uint8)
    rgba = np.zeros((target_height, target_width, 4), dtype=np.uint8)
    rgba[:, :, :3] = 255
    rgba[:, :, 3] = selected
    output = io.BytesIO()
    Image.fromarray(rgba, "RGBA").save(output, format="PNG")
    return output.getvalue()
