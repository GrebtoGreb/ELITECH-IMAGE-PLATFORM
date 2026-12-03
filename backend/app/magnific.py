"""Server-side Nano Banana Pro Flash adapter for the local editor."""
from __future__ import annotations

import io
import json
import os
import re
import subprocess
import sys
from functools import lru_cache
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from PIL import Image

from .pixel_lock import MAX_BYTES, _decode

BASE = "https://api.magnific.com"
MODEL = "nano-banana-pro-flash"
GENERATE = f"{BASE}/v1/ai/text-to-image/{MODEL}"
RESOLUTION = "1K"
IMAGE_TYPES = {"image/png", "image/jpeg", "image/webp"}
ASPECTS = ("1:1", "2:3", "3:2", "4:3", "3:4", "5:4", "4:5", "16:9", "9:16", "21:9")
TASK_ID = re.compile(r"[A-Za-z0-9_-]{1,128}")
KEYCHAIN_SERVICE = "ELITECH Image Platform Magnific"
KEYCHAIN_ACCOUNT = "magnific"
KEY_REQUIRED = f"Настройте MAGNIFIC_API_KEY или добавьте на Mac запись «{KEYCHAIN_SERVICE}» в Связку ключей"


class MagnificError(RuntimeError):
    pass


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


@lru_cache(maxsize=1)
def keychain_key() -> str:
    try:
        result = subprocess.run(
            ["/usr/bin/security", "find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT, "-w"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            encoding="utf-8",
            check=True,
            timeout=15,
        )
    except (OSError, UnicodeError, subprocess.SubprocessError):
        return ""
    return result.stdout.strip()


def api_key() -> str:
    configured = os.getenv("MAGNIFIC_API_KEY", "").strip()
    if configured or sys.platform != "darwin":
        return configured
    return keychain_key()


def request(method: str, url: str, body: bytes | None, headers: dict, limit: int = 1024 * 1024) -> bytes:
    try:
        with build_opener(NoRedirect()).open(Request(url, data=body, headers=headers, method=method), timeout=30) as reply:
            data = reply.read(limit + 1)
    except HTTPError as exc:
        raise MagnificError(f"Magnific HTTP {exc.code}") from exc
    except (URLError, TimeoutError, OSError, ValueError) as exc:
        raise MagnificError("Не удалось подтвердить ответ Magnific") from exc
    if len(data) > limit:
        raise MagnificError("Ответ Magnific превышает допустимый размер")
    return data


def api(method: str, url: str, key: str, payload: dict | None = None) -> dict:
    headers = {"Accept": "application/json", "x-magnific-api-key": key}
    data = None
    if payload is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(payload).encode()
    try:
        value = json.loads(request(method, url, data, headers))
    except (ValueError, UnicodeError) as exc:
        raise MagnificError("Magnific вернул некорректный JSON") from exc
    if not isinstance(value, dict):
        raise MagnificError("Некорректная структура ответа Magnific")
    return value


def asset_url(value: object) -> str:
    if not isinstance(value, str):
        raise MagnificError("В ответе Magnific отсутствует адрес файла")
    url = urlsplit(value)
    host = url.hostname or ""
    domains = ("storage.googleapis.com", "freepik.com", "magnific.com")
    if (url.scheme != "https" or url.username or url.password or url.port not in (443, None)
            or not any(host == domain or host.endswith("." + domain) for domain in domains)):
        raise MagnificError("Неизвестный адрес хранилища Magnific")
    return value


def aspect_for(size: tuple[int, int]) -> str:
    image_ratio = size[0] / size[1]
    ratios = {value: int(value.split(":")[0]) / int(value.split(":")[1]) for value in ASPECTS}
    match = min(ratios, key=lambda value: abs(ratios[value] / image_ratio - 1))
    if abs(ratios[match] / image_ratio - 1) > 0.02:
        raise ValueError("Пропорции исходника не совпадают с поддерживаемыми форматами Nano Banana")
    return match


def task(data: dict) -> dict:
    value = data.get("data")
    identifier = value.get("task_id") if isinstance(value, dict) else None
    if not isinstance(identifier, str) or not TASK_ID.fullmatch(identifier):
        raise MagnificError("Magnific не вернул идентификатор задания")
    return value


def submit(key: str, prompt: str, aspect: str, images: list[tuple[str, bytes]]) -> str:
    response = api("POST", f"{BASE}/v1/ai/uploads/request-url", key,
                   {"files": [{"content_type": mime} for mime, _ in images]})
    uploads = response.get("files")
    if not isinstance(uploads, list) or len(uploads) != len(images):
        raise MagnificError("Magnific вернул неполный список адресов загрузки")
    references = []
    for index, (entry, (mime, payload)) in enumerate(zip(uploads, images)):
        if not isinstance(entry, dict) or not isinstance(entry.get("headers"), dict):
            raise MagnificError("В ответе Magnific отсутствуют заголовки загрузки")
        address = asset_url(entry.get("asset_url"))
        upload = asset_url(entry.get("upload_url"))
        headers = entry["headers"]
        if not all(isinstance(k, str) and isinstance(v, str) for k, v in headers.items()):
            raise MagnificError("Некорректные заголовки загрузки Magnific")
        request("PUT", upload, payload, headers)
        references.append({"image": address, "mime_type": mime,
                           "text": "Исходное изображение для редактирования" if index == 0 else "Референс к заданию"})
    response = api("POST", GENERATE, key, {
        "prompt": prompt, "aspect_ratio": aspect, "resolution": RESOLUTION,
        "reference_images": references, "use_google_search_tool": False,
    })
    return task(response)["task_id"]


def check(key: str, task_id: str) -> tuple[str, bytes | None]:
    if not TASK_ID.fullmatch(task_id):
        raise MagnificError("Некорректный идентификатор Magnific")
    value = task(api("GET", f"{GENERATE}/{task_id}", key))
    if value["task_id"] != task_id:
        raise MagnificError("Ответ Magnific относится к другому заданию")
    status = value.get("status")
    if status != "COMPLETED":
        if status not in ("CREATED", "IN_PROGRESS", "FAILED"):
            raise MagnificError("Неизвестный статус задания Magnific")
        return status, None
    generated = value.get("generated")
    if not isinstance(generated, list) or not generated:
        raise MagnificError("Magnific не вернул изображение")
    return status, request("GET", asset_url(generated[0]), None, {}, MAX_BYTES)


def normalize_result(payload: bytes, size: tuple[int, int]) -> bytes:
    image = _decode(payload)
    if abs((image.width / image.height) / (size[0] / size[1]) - 1) > 0.02:
        raise ValueError("Magnific вернул изображение с другими пропорциями")
    if image.size != size:
        image = image.resize(size, Image.Resampling.LANCZOS)
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()
