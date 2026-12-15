from __future__ import annotations

import copy
import hashlib
import io
import json
import mimetypes
import os
import re
import shutil
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Annotated

from fastapi import FastAPI, File, Form, HTTPException, Query, Response, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from starlette.concurrency import run_in_threadpool
from PIL import Image, UnidentifiedImageError

from .segmentation import segment_object
from .pixel_lock import _decode, pixel_lock
from .difference_map import difference_map
from .result_versions import job_asset, list_versions, read_version, save_version, sha256, version_asset
from . import magnific

ROOT = Path(os.getenv("ELITECH_DATA_DIR", "./data")).resolve()
JOBS = ROOT / "jobs"
JOBS.mkdir(parents=True, exist_ok=True)

MAX_FILE_BYTES = 25 * 1024 * 1024
ALLOWED_IMAGE_TYPES = {"image/jpeg", "image/png", "image/webp", "image/tiff"}
ALLOWED_REFERENCE_TYPES = ALLOWED_IMAGE_TYPES | {"application/pdf"}
ALLOWED_PROVIDERS = {"magnific_nano_banana", "openai", "other"}
ALLOWED_PROMPT_MODES = {"manual", "assist", "template"}
JOB_ID_PATTERN = re.compile(r"ELI-[A-F0-9]{12}")
JOB_LOCK = threading.RLock()

app = FastAPI(title="ELITECH IMAGE PLATFORM API", version="0.5.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=[value.strip() for value in os.getenv("CORS_ORIGINS", "").split(",") if value.strip()],
    allow_origin_regex=r"^http://(?:localhost|127\.0\.0\.1):517[0-9]$",
    allow_credentials=False,
    allow_methods=["GET", "POST", "PATCH", "PUT"],
    allow_headers=["*"],
    expose_headers=["X-Pixel-Lock-Mode", "X-Pixel-Lock-QC", "X-Pixel-Lock-Protected-Changes",
                    "X-Pixel-Lock-Result-Changes", "X-Pixel-Lock-Violations",
                    "X-Pixel-Lock-Allowed-Pixels", "X-Pixel-Lock-Protected-Pixels", "X-Difference-Report"],
)


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def parse_list(value: str, field: str) -> list[str]:
    try:
        data = json.loads(value)
        if not isinstance(data, list) or not all(isinstance(item, str) for item in data):
            raise ValueError()
        return data
    except Exception:
        raise HTTPException(422, f"{field} must be a JSON array of strings")


def safe_name(name: str) -> str:
    name = Path(name or "upload").name
    name = re.sub(r"[^A-Za-z0-9._-]+", "_", name).strip("._")
    return name[:120] or "upload"


async def store_upload(upload: UploadFile, folder: Path, allowed: set[str]) -> dict:
    if upload.content_type not in allowed:
        raise HTTPException(415, f"Unsupported file type: {upload.content_type}")
    payload = await upload.read(MAX_FILE_BYTES + 1)
    if not payload or len(payload) > MAX_FILE_BYTES:
        raise HTTPException(413, "Each file must be between 1 byte and 25 MB")
    name = safe_name(upload.filename or "upload")
    stored = f"{uuid.uuid4().hex[:10]}_{name}"
    (folder / stored).write_bytes(payload)
    return {
        "original_name": name,
        "stored_name": stored,
        "content_type": upload.content_type,
        "size_bytes": len(payload),
    }


def read_manifest(path: Path) -> dict | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except (OSError, json.JSONDecodeError):
        return None


def write_manifest(path: Path, manifest: dict) -> None:
    temporary = path.with_name(path.name + ".tmp")
    temporary.write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    temporary.replace(path)


def append_audit(folder: Path, event: dict) -> None:
    audit_path = folder / "audit_log.jsonl"
    with audit_path.open("a", encoding="utf-8") as stream:
        stream.write(json.dumps(event, ensure_ascii=False) + "\n")


def validate_job_id(job_id: str) -> None:
    if not JOB_ID_PATTERN.fullmatch(job_id):
        raise HTTPException(400, "Invalid job id")


def load_job(job_id: str) -> tuple[Path, Path, dict]:
    validate_job_id(job_id)
    folder = (JOBS / job_id).resolve()
    if folder.parent != JOBS.resolve() or not folder.is_dir():
        raise HTTPException(404, "Job not found")
    manifest_path = folder / "job_manifest.json"
    if not manifest_path.is_file():
        raise HTTPException(404, "Job manifest not found")
    manifest = read_manifest(manifest_path)
    if not manifest:
        raise HTTPException(500, "Job manifest is unreadable")
    return folder, manifest_path, manifest


def ensure_editable(manifest: dict) -> None:
    execution = manifest.get("execution") or {}
    if manifest.get("archived", False):
        raise HTTPException(409, "Archived jobs must be restored before editing")
    if manifest.get("status", "DRAFT") != "DRAFT":
        raise HTTPException(409, "Only DRAFT jobs can be edited")
    if execution.get("started") or execution.get("provider_called"):
        raise HTTPException(409, "A job that has entered execution cannot be edited")


def commit_manifest_change(
    folder: Path,
    manifest_path: Path,
    manifest: dict,
    action: str,
    changes: dict,
) -> dict:
    timestamp = now_iso()
    manifest["schema_version"] = "1.1.0"
    manifest["updated_at"] = timestamp
    try:
        manifest["revision"] = max(1, int(manifest.get("revision", 1))) + 1
    except (TypeError, ValueError):
        manifest["revision"] = 2

    event = {
        "timestamp": timestamp,
        "job_id": manifest["job_id"],
        "revision": manifest["revision"],
        "action": action,
        "changes": changes,
    }
    append_audit(folder, event)
    write_manifest(manifest_path, manifest)
    return manifest


@app.get("/health")
def health():
    return {
        "status": "ok",
        "service": "elitech-image-platform-api",
        "version": "0.5.0",
    }


@app.post("/api/jobs")
async def create_job(
    source: Annotated[UploadFile, File()],
    references: Annotated[list[UploadFile] | None, File()] = None,
    operations: Annotated[str, Form()] = "[]",
    protected_elements: Annotated[str, Form()] = "[]",
    provider: Annotated[str, Form()] = "magnific_nano_banana",
    prompt: Annotated[str, Form()] = "",
    prompt_mode: Annotated[str, Form()] = "manual",
    template: Annotated[str, Form()] = "",
):
    ops = parse_list(operations, "operations")
    protected = parse_list(protected_elements, "protected_elements")
    if not ops:
        raise HTTPException(422, "Select at least one operation")
    if not prompt.strip():
        raise HTTPException(422, "Prompt / technical brief is required")
    if provider not in ALLOWED_PROVIDERS:
        raise HTTPException(422, "Unknown provider")
    if prompt_mode not in ALLOWED_PROMPT_MODES:
        raise HTTPException(422, "Unknown prompt mode")

    job_id = "ELI-" + uuid.uuid4().hex[:12].upper()
    folder = JOBS / job_id
    folder.mkdir(parents=True)
    created_at = now_iso()
    source_meta = await store_upload(source, folder, ALLOWED_IMAGE_TYPES)
    ref_meta = [
        await store_upload(item, folder, ALLOWED_REFERENCE_TYPES)
        for item in (references or [])
    ]
    manifest = {
        "schema_version": "1.1.0",
        "job_id": job_id,
        "status": "DRAFT",
        "created_at": created_at,
        "updated_at": created_at,
        "revision": 1,
        "archived": False,
        "archived_at": None,
        "source": source_meta,
        "references": ref_meta,
        "operations": ops,
        "protected_elements": protected,
        "provider": provider,
        "prompt_mode": prompt_mode,
        "prompt_original": prompt,
        "prompt_prepared": None,
        "template": template or None,
        "execution": {
            "started": False,
            "provider_called": False,
            "qc_passed": False,
            "human_approval_required": True,
            "publication_eligible": False,
        },
    }
    write_manifest(folder / "job_manifest.json", manifest)
    append_audit(
        folder,
        {
            "timestamp": created_at,
            "job_id": job_id,
            "revision": 1,
            "action": "CREATED",
            "changes": {},
        },
    )
    return manifest


@app.get("/api/jobs")
def list_jobs(
    limit: int = Query(default=100, ge=1, le=500),
    include_archived: bool = Query(default=False),
    archived_only: bool = Query(default=False),
):
    folders = sorted(
        (folder for folder in JOBS.iterdir() if folder.is_dir()),
        key=lambda folder: folder.stat().st_mtime,
        reverse=True,
    )
    items = []
    total = 0

    for folder in folders:
        manifest = read_manifest(folder / "job_manifest.json")
        if not manifest:
            continue
        is_archived = bool(manifest.get("archived", False))
        if archived_only and not is_archived:
            continue
        if not archived_only and not include_archived and is_archived:
            continue

        total += 1
        if len(items) >= limit:
            continue
        items.append(
            {
                "job_id": manifest.get("job_id", folder.name),
                "status": manifest.get("status", "UNKNOWN"),
                "created_at": manifest.get("created_at", ""),
                "updated_at": manifest.get("updated_at", manifest.get("created_at", "")),
                "revision": manifest.get("revision", 1),
                "archived": is_archived,
                "source": manifest.get("source") or {},
                "operations": manifest.get("operations") or [],
                "provider": manifest.get("provider", "unknown"),
                "references_count": len(manifest.get("references") or []),
            }
        )

    return {"items": items, "total": total, "limit": limit}


@app.get("/api/jobs/{job_id}")
def get_job(job_id: str):
    _, _, manifest = load_job(job_id)
    manifest.setdefault("archived", False)
    manifest.setdefault("revision", 1)
    manifest.setdefault("updated_at", manifest.get("created_at", ""))
    return manifest


@app.patch("/api/jobs/{job_id}")
def update_job(job_id: str, payload: dict):
    if not isinstance(payload, dict) or not payload:
        raise HTTPException(422, "A non-empty JSON object is required")

    allowed_fields = {
        "operations",
        "protected_elements",
        "provider",
        "prompt_mode",
        "prompt_original",
        "template",
    }
    unknown_fields = set(payload) - allowed_fields
    if unknown_fields:
        raise HTTPException(
            422,
            "Unsupported or immutable fields: " + ", ".join(sorted(unknown_fields)),
        )

    with JOB_LOCK:
        folder, manifest_path, manifest = load_job(job_id)
        ensure_editable(manifest)
        if manifest.get("hero_profile") == "G03":
            raise HTTPException(409, "Измените исходное задание и создайте новый черновик камеры")
        changes = {}

        for field, value in payload.items():
            if field in {"operations", "protected_elements"}:
                if not isinstance(value, list) or not all(
                    isinstance(item, str) and item.strip() for item in value
                ):
                    raise HTTPException(422, f"{field} must be an array of non-empty strings")
                if field == "operations" and not value:
                    raise HTTPException(422, "Select at least one operation")
                value = list(dict.fromkeys(item.strip() for item in value))
            elif field == "provider":
                if not isinstance(value, str) or value not in ALLOWED_PROVIDERS:
                    raise HTTPException(422, "Unknown provider")
            elif field == "prompt_mode":
                if not isinstance(value, str) or value not in ALLOWED_PROMPT_MODES:
                    raise HTTPException(422, "Unknown prompt mode")
            elif field == "prompt_original":
                if not isinstance(value, str) or not value.strip():
                    raise HTTPException(422, "Prompt / technical brief is required")
                if len(value) > 20000:
                    raise HTTPException(422, "Prompt / technical brief is too long")
            elif field == "template":
                if value is not None and not isinstance(value, str):
                    raise HTTPException(422, "template must be a string or null")
                if isinstance(value, str):
                    value = value.strip() or None
                    if value and len(value) > 200:
                        raise HTTPException(422, "template name is too long")

            previous = manifest.get(field)
            if previous != value:
                changes[field] = {"before": previous, "after": value}
                manifest[field] = value

        if not changes:
            return manifest

        clear_result_approval(manifest, changes)
        return commit_manifest_change(
            folder,
            manifest_path,
            manifest,
            "UPDATED",
            changes,
        )


def copy_job_file(source_folder: Path, target_folder: Path, metadata: dict) -> None:
    stored_name = metadata.get("stored_name")
    if not isinstance(stored_name, str) or not stored_name or Path(stored_name).name != stored_name:
        raise HTTPException(409, "Job contains invalid file metadata")
    source_path = (source_folder / stored_name).resolve()
    if source_path.parent != source_folder.resolve() or not source_path.is_file():
        raise HTTPException(409, f"Required source file is missing: {stored_name}")
    shutil.copy2(source_path, target_folder / stored_name)


@app.post("/api/jobs/{job_id}/duplicate")
def duplicate_job(job_id: str):
    with JOB_LOCK:
        source_folder, _, source_manifest = load_job(job_id)
        new_id = "ELI-" + uuid.uuid4().hex[:12].upper()
        target_folder = JOBS / new_id
        target_folder.mkdir(parents=True)

        try:
            copy_job_file(source_folder, target_folder, source_manifest.get("source") or {})
            for reference in source_manifest.get("references") or []:
                copy_job_file(source_folder, target_folder, reference)

            manifest = copy.deepcopy(source_manifest)
            manifest.pop("magnific", None)
            manifest.pop("hero_run", None)
            manifest.pop("hero_profile", None)
            if manifest.get("provider") == "hero_qwen":
                manifest["provider"] = "other"
            manifest.pop("approval", None)
            created_at = now_iso()
            manifest.update(
                {
                    "schema_version": "1.1.0",
                    "job_id": new_id,
                    "status": "DRAFT",
                    "created_at": created_at,
                    "updated_at": created_at,
                    "revision": 1,
                    "archived": False,
                    "archived_at": None,
                    "duplicated_from": job_id,
                    "mask": None,
                    "execution": {
                        "started": False,
                        "provider_called": False,
                        "qc_passed": False,
                        "human_approval_required": True,
                        "publication_eligible": False,
                    },
                }
            )
            write_manifest(target_folder / "job_manifest.json", manifest)
            append_audit(
                target_folder,
                {
                    "timestamp": created_at,
                    "job_id": new_id,
                    "revision": 1,
                    "action": "DUPLICATED",
                    "duplicated_from": job_id,
                    "changes": {},
                },
            )
            return manifest
        except Exception:
            shutil.rmtree(target_folder, ignore_errors=True)
            raise


def set_archived(job_id: str, archived: bool) -> dict:
    with JOB_LOCK:
        folder, manifest_path, manifest = load_job(job_id)
        current = bool(manifest.get("archived", False))
        if current == archived:
            return manifest

        execution = manifest.get("execution") or {}
        if archived and manifest.get("status") == "PROCESSING":
            raise HTTPException(409, "A processing job cannot be archived")
        if archived and execution.get("started") and not execution.get("provider_called"):
            raise HTTPException(409, "A job entering execution cannot be archived")

        timestamp = now_iso()
        previous_archived_at = manifest.get("archived_at")
        manifest["archived"] = archived
        manifest["archived_at"] = timestamp if archived else None
        return commit_manifest_change(
            folder,
            manifest_path,
            manifest,
            "ARCHIVED" if archived else "RESTORED",
            {
                "archived": {"before": current, "after": archived},
                "archived_at": {"before": previous_archived_at, "after": manifest["archived_at"]},
            },
        )


@app.post("/api/jobs/{job_id}/archive")
def archive_job(job_id: str):
    return set_archived(job_id, True)


@app.post("/api/jobs/{job_id}/restore")
def restore_job(job_id: str):
    return set_archived(job_id, False)


@app.post("/api/segmentation/preview")
async def preview_object_segmentation(
    file: UploadFile = File(...),
    x: int = Form(...),
    y: int = Form(...),
    width: int = Form(...),
    height: int = Form(...),
    points: Annotated[str | None, Form()] = None,
):
    """In-memory, local-only GrabCut proposal. Does not change jobs or source."""
    if file.content_type not in {"image/jpeg", "image/png", "image/webp"}:
        raise HTTPException(415, "Unsupported input image type")
    payload = await file.read(MAX_FILE_BYTES + 1)
    if not payload or len(payload) > MAX_FILE_BYTES:
        raise HTTPException(413, "Source image is empty or exceeds 25 MB")
    try:
        if points is None:
            png = segment_object(payload, (x, y, width, height))
        else:
            if len(points) > 16000:
                raise ValueError("Слишком большой список точек.")
            raw = json.loads(points)
            if not isinstance(raw, list) or len(raw) > 100:
                raise ValueError("Ожидается список до 100 точек.")
            parsed = []
            for item in raw:
                if (not isinstance(item, dict) or set(item) != {"x", "y", "kind"}
                        or type(item["x"]) is not int or type(item["y"]) is not int
                        or item["kind"] not in ("foreground", "background")):
                    raise ValueError("Некорректная уточняющая точка.")
                parsed.append((item["x"], item["y"], item["kind"]))
            png = segment_object(payload, (x, y, width, height), parsed)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    return Response(
        content=png, media_type="image/png",
        headers={"Cache-Control": "no-store", "X-Segmentation-Status": "proposal-only"},
    )


@app.post("/api/difference-map/preview")
async def preview_difference_map(
    original: UploadFile = File(...),
    candidate: UploadFile = File(...),
    final: UploadFile = File(...),
    mask: UploadFile = File(...),
    mode: str = Form("final"),
):
    """Audit the supplied final PNG without persisting or publishing anything."""
    if any(u.content_type not in ALLOWED_IMAGE_TYPES for u in (original, candidate)):
        raise HTTPException(415, "Unsupported input image type")
    if final.content_type != "image/png" or mask.content_type != "image/png":
        raise HTTPException(415, "Final and mask must be PNG")
    payloads = []
    for label, upload in (("original", original), ("candidate", candidate), ("final", final), ("mask", mask)):
        payload = await upload.read(MAX_FILE_BYTES + 1)
        if not payload or len(payload) > MAX_FILE_BYTES:
            raise HTTPException(413, f"{label} is empty or exceeds 25 MB")
        payloads.append(payload)
    if not payloads[2].startswith(bytes.fromhex("89504e470d0a1a0a")):
        raise HTTPException(422, "Invalid final PNG signature")
    try:
        png, report = difference_map(*payloads, mode=mode)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    return Response(content=png, media_type="image/png", headers={
        "Cache-Control": "no-store",
        "X-Difference-Report": json.dumps(report, separators=(",", ":")),
    })


@app.post("/api/pixel-lock/preview")
async def preview_pixel_lock(
    original: UploadFile = File(...),
    candidate: UploadFile = File(...),
    mask: UploadFile = File(...),
):
    """Apply a binary mask to an edit candidate in memory; never persists or calls a provider."""
    allowed_image_types = {"image/jpeg", "image/png", "image/webp", "image/tiff"}
    if original.content_type not in allowed_image_types or candidate.content_type not in allowed_image_types:
        raise HTTPException(415, "Original and candidate must be JPEG, PNG, WebP or TIFF")
    if mask.content_type != "image/png":
        raise HTTPException(415, "Mask must be PNG")

    payloads = []
    for label, upload in (("original", original), ("candidate", candidate), ("mask", mask)):
        payload = await upload.read(MAX_FILE_BYTES + 1)
        if not payload or len(payload) > MAX_FILE_BYTES:
            raise HTTPException(413, f"{label} is empty or exceeds 25 MB")
        payloads.append(payload)
    try:
        result, qc = pixel_lock(payloads[0], payloads[1], payloads[2])
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(500, "Pixel lock invariant failed") from exc

    return Response(
        content=result,
        media_type="image/png",
        headers={
            "Cache-Control": "no-store",
            "X-Pixel-Lock-Mode": "preview-only",
            "X-Pixel-Lock-QC": qc["qc"],
            "X-Pixel-Lock-Protected-Changes": str(qc["candidate_protected_changes"]),
            "X-Pixel-Lock-Result-Changes": str(qc["result_changed_pixels"]),
            "X-Pixel-Lock-Violations": str(qc["protection_violations"]),
            "X-Pixel-Lock-Allowed-Pixels": str(qc["allowed_pixels"]),
            "X-Pixel-Lock-Protected-Pixels": str(qc["protected_pixels"]),
        },
    )


@app.post("/api/jobs/{job_id}/mask")
async def save_job_mask(job_id: str, file: UploadFile = File(...)):
    """Store a binary edit mask as a separate versioned asset, never rewriting source."""
    if file.content_type != "image/png":
        raise HTTPException(415, "Only PNG masks are supported")
    payload = await file.read(MAX_FILE_BYTES + 1)
    if not payload or len(payload) > MAX_FILE_BYTES:
        raise HTTPException(413, "Mask is empty or exceeds 25 MB")
    if not payload.startswith(bytes.fromhex("89504e470d0a1a0a")):
        raise HTTPException(422, "Invalid PNG signature")
    try:
        with Image.open(io.BytesIO(payload)) as image:
            image.load()
            if image.format != "PNG":
                raise ValueError("Expected PNG")
            if image.mode not in {"1", "L", "RGB", "RGBA"}:
                raise ValueError("Mask must be grayscale or RGB")
            if image.mode == "RGBA" and image.getchannel("A").getextrema() != (255, 255):
                raise ValueError("Mask must be fully opaque")
            mask_rgb = image.convert("RGB")
            colors = mask_rgb.getcolors(maxcolors=3)
            if colors is None or any(rgb not in {(0, 0, 0), (255, 255, 255)} for _, rgb in colors):
                raise ValueError("Mask must contain only black and white pixels")
            width, height = image.size
    except (UnidentifiedImageError, OSError, ValueError, Image.DecompressionBombError) as exc:
        raise HTTPException(422, f"Invalid binary PNG mask: {exc}") from exc

    with JOB_LOCK:
        folder, manifest_path, manifest = load_job(job_id)
        ensure_editable(manifest)
        original = folder / (manifest.get("source") or {}).get("stored_name", "")
        if not original.is_file():
            raise HTTPException(404, "Job source is missing")
        try:
            with Image.open(original) as image:
                source_size = image.size
        except (UnidentifiedImageError, OSError) as exc:
            raise HTTPException(422, "Cannot inspect source image") from exc
        if (width, height) != source_size:
            raise HTTPException(
                422,
                f"Mask dimensions {width}x{height} do not match source {source_size[0]}x{source_size[1]}",
            )
        next_revision = max(1, int(manifest.get("revision", 1))) + 1
        filename = f"mask_rev_{next_revision:04d}.png"
        destination = folder / filename
        if destination.exists():
            raise HTTPException(409, "Mask revision filename already exists")
        temporary = folder / (filename + ".tmp")
        try:
            temporary.write_bytes(payload)
            temporary.replace(destination)
            old_mask = manifest.get("mask")
            new_mask = {
                "stored_name": filename,
                "content_type": "image/png",
                "width": width,
                "height": height,
                "size_bytes": len(payload),
                "sha256": hashlib.sha256(payload).hexdigest(),
            }
            manifest["mask"] = new_mask
            changes = {
                "mask": {"before": old_mask, "after": new_mask},
            }
            if not old_mask or old_mask.get("sha256") != new_mask["sha256"]:
                clear_result_approval(manifest, changes)
            commit_manifest_change(folder, manifest_path, manifest, "MASK_SAVED", changes)
            return {"job_id": job_id, "revision": manifest["revision"], "mask": new_mask}
        except Exception:
            if temporary.exists():
                temporary.unlink()
            raise


def prepare_magnific(folder: Path, manifest: dict) -> tuple[dict, list[tuple[str, bytes]]]:
    ensure_editable(manifest)
    if manifest.get("provider") != "magnific_nano_banana":
        raise HTTPException(422, "Выберите Nano Banana через Magnific в параметрах задания")
    source = manifest.get("source") or {}
    if source.get("content_type") not in magnific.IMAGE_TYPES:
        raise ValueError("Для Magnific нужен исходник PNG, JPG или WebP")
    references = manifest.get("references") or []
    selected = [source, *(ref for ref in references if ref.get("content_type") in magnific.IMAGE_TYPES)]
    if len(selected) > 14:
        raise ValueError("Magnific принимает до 14 изображений вместе с исходником")
    images = [(item["content_type"], job_asset(folder, item)) for item in selected]
    original = _decode(images[0][1])
    for _, payload in images[1:]:
        _decode(payload)
    mask_info = manifest.get("mask")
    if not mask_info:
        raise ValueError("Сохраните маску в задании, чтобы проверить защищённые пиксели результата")
    mask = job_asset(folder, mask_info)
    if sha256(mask) != mask_info.get("sha256") or _decode(mask, True).size != original.size:
        raise ValueError("Сохранённая маска не соответствует исходнику")
    prompt = (manifest.get("prompt_prepared") or manifest.get("prompt_original") or "").strip()
    if not prompt:
        raise ValueError("В задании отсутствует промпт")
    canvas = {}
    if "HERO LOOK" in manifest.get("operations", []):
        aspect, images[0], canvas = magnific.hero_source(original, images[0])
        profile = magnific.HERO_LOOK_GUIDANCE
        if manifest.get("hero_profile") == "G03":
            from .hero import profile as camera
            from .hero.lighting import permission
            if (not permission(mask, original.size).all() or len(images) >= 14
                    or manifest["operations"] != ["HERO LOOK"]):
                raise ValueError("Для камеры G03 нужны весь кадр и отдельная операция HERO LOOK")
            profile = camera.CAMERA + camera.GUIDANCE
            if len(images) == 2:
                profile += camera.DETAIL
            images.append(("image/jpeg", camera.GUIDE.read_bytes()))
            selected.append({"original_name": "G03.jpg"})
        if canvas:
            profile += (
                f" Исходник расположен по центру служебного холста {canvas['width']} × {canvas['height']} px. "
                f"Используй добавленные поля для фона и размести товар в пределах исходной области "
                f"{original.width} × {original.height} px."
            )
        prompt = f"{profile}\n\nТехническое задание пользователя\n{prompt}"
    else:
        aspect = magnific.aspect_for(original.size)
    return {
        "revision": manifest.get("revision", 1), "model": magnific.MODEL,
        "resolution": magnific.RESOLUTION, "aspect_ratio": aspect, "prompt": prompt,
        "files": [item["original_name"] for item in selected],
        **({"canvas": canvas} if canvas else {}),
    }, images


@app.get("/api/jobs/{job_id}/magnific")
def magnific_preview(job_id: str):
    folder, _, manifest = load_job(job_id)
    if manifest.get("magnific"):
        return {"run": manifest["magnific"]}
    try:
        preview, _ = prepare_magnific(folder, manifest)
    except HTTPException as exc:
        return {"ready": False, "reason": exc.detail}
    except ValueError as exc:
        return {"ready": False, "reason": str(exc)}
    ready = bool(magnific.api_key())
    return {"preview": preview, "ready": ready, "reason": None if ready else magnific.KEY_REQUIRED}


@app.post("/api/jobs/{job_id}/magnific")
def start_magnific(job_id: str, confirmation: dict):
    key = magnific.api_key()
    if not key:
        raise HTTPException(503, magnific.KEY_REQUIRED)
    with JOB_LOCK:
        folder, path, manifest = load_job(job_id)
        if manifest.get("magnific"):
            return {"run": manifest["magnific"]}
        if confirmation.get("confirmed") is not True or confirmation.get("revision") != manifest.get("revision", 1):
            raise HTTPException(409, "Подтвердите текущую ревизию задания")
        try:
            preview, images = prepare_magnific(folder, manifest)
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc
        manifest["status"] = "PROCESSING"
        manifest.setdefault("execution", {}).update(started=True, provider_called=True)
        manifest["magnific"] = run = {"state": "SUBMITTING", "input": preview}
        commit_manifest_change(folder, path, manifest, "MAGNIFIC_START_CONFIRMED", {"model": magnific.MODEL})

    try:
        task_id = magnific.submit(key, preview["prompt"], preview["aspect_ratio"], images)
        run.update(state="RUNNING", task_id=task_id)
    except (magnific.MagnificError, ValueError) as exc:
        run.update(state="SUBMISSION_UNKNOWN", message=str(exc))
        manifest["status"] = "FAILED"
    with JOB_LOCK:
        commit_manifest_change(folder, path, manifest, "MAGNIFIC_SUBMISSION_RECORDED", {"state": run["state"]})
    return {"run": run}


@app.post("/api/jobs/{job_id}/magnific/check")
def check_magnific(job_id: str):
    folder, _, manifest = load_job(job_id)
    run = manifest.get("magnific")
    if not run or run["state"] != "RUNNING":
        return {"run": run}
    key = magnific.api_key()
    if not key:
        raise HTTPException(503, magnific.KEY_REQUIRED)
    try:
        status, result = magnific.check(key, run["task_id"])
    except (magnific.MagnificError, ValueError) as exc:
        raise HTTPException(502, str(exc)) from exc
    if status in {"CREATED", "IN_PROGRESS"}:
        return {"run": {**run, "provider_status": status}}

    with JOB_LOCK:
        folder, path, manifest = load_job(job_id)
        run = manifest["magnific"]
        if run["state"] != "RUNNING":
            return {"run": run}
        if status == "FAILED":
            run.update(state="FAILED", message="Magnific завершил задание с ошибкой")
            manifest["status"] = "FAILED"
        elif result is not None:
            try:
                original = job_asset(folder, manifest["source"])
                mask = job_asset(folder, manifest["mask"])
                if sha256(mask) != manifest["mask"]["sha256"]:
                    raise ValueError("Сохранённая маска изменилась")
                candidate = magnific.normalize_result(result, _decode(original).size, run["input"].get("canvas"))
                final, _ = pixel_lock(original, candidate, mask)
                _, report = difference_map(original, candidate, final, mask)
                if report["qc"] != "PASS":
                    raise ValueError("DIFFERENCE QC не пройден")
                info = None
                if manifest.get("hero_profile") == "G03":
                    from .hero.profile import metadata
                    info = metadata(manifest)
                saved = save_version(folder, manifest, final, None, hero=info)
                manifest["status"] = "QC_PASS"
                manifest["execution"]["qc_passed"] = True
                run.update(state="COMPLETE", version_id=saved["version_id"],
                           restored_pixels=report["restored_pixels"])
            except ValueError as exc:
                manifest["status"] = "QC_FAIL"
                run.update(state="QC_FAIL", message=str(exc))
        commit_manifest_change(folder, path, manifest, "MAGNIFIC_RESULT_RECORDED", {"state": run["state"]})
        return {"run": run}


@app.get("/api/jobs/{job_id}/versions")
def get_result_versions(job_id: str):
    folder, _, _ = load_job(job_id)
    return {"items": list_versions(folder)}


def clear_result_approval(manifest: dict, changes: dict) -> None:
    previous = manifest.pop("approval", None)
    if previous is not None:
        changes["approval"] = {"before": previous, "after": None}


def check_version_for_approval(folder: Path, manifest: dict, version_id: str) -> dict:
    try:
        record = read_version(version_asset(folder, version_id, "version.json").parent)
        result = version_asset(folder, version_id, "result.png").read_bytes()
    except FileNotFoundError as exc:
        raise HTTPException(404, "Версия результата не найдена") from exc
    except (OSError, ValueError) as exc:
        raise HTTPException(409, "Не удалось прочитать файлы версии") from exc

    if record.get("job_id") != manifest["job_id"] or record.get("version_id") != version_id:
        raise HTTPException(409, "Версия не соответствует заданию")
    qc = record.get("qc") or {}
    if qc.get("qc") != "PASS" or qc.get("protection_violations") != 0:
        raise HTTPException(409, "Для приёмки версия должна пройти QC по маске")
    snapshot_fields = ("references", "operations", "protected_elements", "provider", "prompt_original",
                       "prompt_prepared", "prompt_mode", "template")
    if any(record.get(field) != manifest.get(field) for field in snapshot_fields):
        raise HTTPException(409, "Параметры задания изменились. Сохраните результат как новую версию")

    try:
        source = job_asset(folder, manifest["source"])
        version_mask = version_asset(folder, version_id, "mask.png").read_bytes()
        if (sha256(source) != record["source"]["sha256"]
                or sha256(result) != record["result"]["sha256"]
                or sha256(version_mask) != record["mask"]["sha256"]):
            raise ValueError("Файлы версии не совпадают с сохранёнными контрольными суммами")
        job_mask = manifest.get("mask")
        if job_mask:
            current_mask = job_asset(folder, job_mask)
            if sha256(current_mask) != job_mask["sha256"]:
                raise ValueError("Текущая маска задания не совпадает с контрольной суммой")
            if current_mask != version_mask:
                _, report = difference_map(source, result, result, current_mask)
                if report["qc"] != "PASS":
                    raise ValueError("Версия нарушает защиту по текущей маске задания")
    except (OSError, ValueError, KeyError, TypeError) as exc:
        raise HTTPException(409, str(exc)) from exc
    return record


@app.put("/api/jobs/{job_id}/approval")
def set_result_approval(job_id: str, payload: dict):
    version_id = payload.get("version_id")
    revision = payload.get("revision")
    if ("version_id" not in payload or (version_id is not None and not isinstance(version_id, str))
            or type(revision) is not int):
        raise HTTPException(422, "Укажите версию результата и текущую ревизию задания")
    with JOB_LOCK:
        folder, path, manifest = load_job(job_id)
        if manifest.get("archived") or manifest.get("status") == "PROCESSING":
            raise HTTPException(409, "Приёмка недоступна для архивного задания или задания в обработке")
        if revision != manifest.get("revision", 1):
            raise HTTPException(409, "Задание изменилось. Обновите страницу перед приёмкой")
        previous = manifest.get("approval")
        if version_id is None:
            if not previous:
                return manifest
            changes: dict = {}
            clear_result_approval(manifest, changes)
            return commit_manifest_change(folder, path, manifest, "RESULT_APPROVAL_REVOKED", changes)

        record = check_version_for_approval(folder, manifest, version_id)
        if previous and previous["version_id"] == version_id:
            return manifest
        approval = {
            "version_id": version_id,
            "result_sha256": record["result"]["sha256"],
            "approved_at": now_iso(),
        }
        manifest["approval"] = approval
        return commit_manifest_change(folder, path, manifest, "RESULT_VERSION_APPROVED", {
            "approval": {"before": previous, "after": approval},
        })


@app.post("/api/jobs/{job_id}/versions")
async def store_result_version(job_id: str, result: UploadFile = File(...), mask: UploadFile | None = File(None)):
    uploads = (result,) if mask is None else (result, mask)
    payloads = []
    for upload in uploads:
        if upload.content_type != "image/png":
            raise HTTPException(415, "Result and mask must be PNG")
        payload = await upload.read(MAX_FILE_BYTES + 1)
        if not payload or len(payload) > MAX_FILE_BYTES:
            raise HTTPException(413, "PNG is empty or exceeds 25 MB")
        payloads.append(payload)

    def store():
        with JOB_LOCK:
            folder, _, manifest = load_job(job_id)
            if manifest.get("archived"):
                raise HTTPException(409, "Archived jobs must be restored before saving a version")
            try:
                return save_version(folder, manifest, payloads[0], payloads[1] if mask is not None else None)
            except ValueError as exc:
                raise HTTPException(422, str(exc)) from exc

    return await run_in_threadpool(store)


@app.get("/api/jobs/{job_id}/versions/{version_id}/{filename}")
def get_result_version_asset(job_id: str, version_id: str, filename: str, download: bool = False):
    folder, _, _ = load_job(job_id)
    try:
        asset = version_asset(folder, version_id, filename)
    except FileNotFoundError as exc:
        raise HTTPException(404, "Version asset not found") from exc
    return FileResponse(
        asset, filename=f"{job_id}-{version_id[2:14]}-{filename}",
        content_disposition_type="attachment" if download else "inline",
    )


@app.get("/api/jobs/{job_id}/files/{filename}")
def get_job_file(job_id: str, filename: str):
    validate_job_id(job_id)
    if not filename or filename in {".", ".."} or "/" in filename or "\\" in filename:
        raise HTTPException(400, "Invalid file name")
    folder = (JOBS / job_id).resolve()
    if folder.parent != JOBS.resolve():
        raise HTTPException(404, "Job not found")
    path = (folder / filename).resolve()
    if path.parent != folder or not path.is_file():
        raise HTTPException(404, "Job file not found")
    media_type = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
    return Response(
        content=path.read_bytes(),
        media_type=media_type,
        headers={"Content-Disposition": f'inline; filename="{path.name}"'},
    )


# Register the local HERO workspace after the core job routes.
from .hero import router as hero_router
app.include_router(hero_router)
