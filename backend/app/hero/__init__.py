"""HERO LOOK pilot: local preparation and explicit paid camera runs."""
from __future__ import annotations

import os
import io
import json
import threading
import uuid
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Literal

from fastapi import APIRouter, HTTPException, Response, UploadFile, File, Form
from fastapi.responses import FileResponse
from pydantic import BaseModel, ConfigDict, Field, StrictInt, ValidationError
from PIL import Image, ImageOps

from ..pixel_lock import _decode, MAX_PIXELS, MAX_BYTES
from ..result_versions import job_asset, save_version, sha256, version_asset, read_version
from . import scan, profile, qwen
from .lighting import render, png, permission

ROOT = Path(__file__).parent
router = APIRouter(prefix="/api/jobs/{job_id}/hero")
compute = threading.Lock()
LABELS = json.loads(Path(os.environ.get("ELITECH_HERO_LABELS", scan.LABELS)).read_text(encoding="utf-8"))


class Revision(BaseModel):
    model_config = ConfigDict(extra="forbid")
    revision: StrictInt


Box = tuple[StrictInt,StrictInt,StrictInt,StrictInt]


class Edit(Revision):
    mode: Literal["lighting","fix"] = "lighting"
    protect: list[Box] = Field(default_factory=list, max_length=128)
    fix: list[Box] = Field(default_factory=list, max_length=128)
    approved_mask: bool = Field(False, strict=True)
    save_hash: str | None = None


class Copy(Revision):
    use: Literal["work","magnific","qwen"]
    index: StrictInt = 0
    version_id: str | None = None
    detail: StrictInt | None = None
    full_edit: bool = Field(False, strict=True)


class Approval(Revision):
    confirmed: bool = Field(strict=True)
    digest: str


def load(job_id, revision=None):
    folder, path, job = core.load_job(job_id)
    if "HERO LOOK" not in job.get("operations", []):
        raise HTTPException(422, "Добавьте операцию HERO LOOK")
    if job.get("archived") or job.get("status")=="PROCESSING":
        raise HTTPException(409, "Задание в архиве или в обработке")
    if revision is not None and revision != job.get("revision",1):
        raise HTTPException(409, "Задание изменилось. Откройте HERO LOOK заново.")
    return folder, path, job


def inputs(folder, job):
    source = job_asset(folder,job["source"])
    info = job.get("mask")
    mask = job_asset(folder,info) if info else None
    if info and sha256(mask)!=info["sha256"]:
        raise HTTPException(409,"Нарушена целостность маски задания")
    return source, mask


def gallery(job):
    return [job["source"], *(v for v in job.get("references",[]) if v["content_type"] in core.magnific.IMAGE_TYPES)]


def same_sku(job, item):
    a,b = [scan.NAME.fullmatch(t["original_name"]) for t in (job["source"],item)]
    return bool(a and b and a[1]==b[1])


@router.get("/studio")
def studio(job_id: str):
    core.load_job(job_id)
    return FileResponse(ROOT/"studio.html",media_type="text/html",headers={
        "Cache-Control":"no-store",
        "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob:; frame-ancestors 'self' http://127.0.0.1:* http://localhost:*",
    })


@router.get("/studio.js")
def javascript(job_id: str):
    core.validate_job_id(job_id)
    return FileResponse(ROOT/"studio.js",media_type="text/javascript",headers={"Cache-Control":"no-store"})


@router.get("/select")
def select(job_id: str):
    folder,_,job=load(job_id)
    entries=[]
    with TemporaryDirectory() as temp:
        for index,item in enumerate(gallery(job)[:14]):
            if not same_sku(job,item):
                continue
            path=Path(temp)/item["original_name"]
            try:
                path.write_bytes(job_asset(folder,item))
                record=scan.inspect(path)
                record["index"]=index
                entries.append(record)
            except (OSError,ValueError,Image.DecompressionBombError):
                if not index:
                    raise HTTPException(422,"Не удалось проверить исходник")
    return scan.choose(entries,LABELS) if entries else {"route":"REVIEW","flag":"NO_PAIR","images":[]}


def new_draft(folder, job, request):
    options=gallery(job)
    if not 0<=request.index<min(14,len(options)) or (request.index and not same_sku(job,options[request.index])):
        raise HTTPException(422,"Для подмены ракурса нужен файл того же литкода")
    if request.use!="work" and not request.full_edit:
        raise HTTPException(409,"Смена ракурса требует отдельного согласия на весь кадр")
    src=options[request.index]
    data=job_asset(folder,src)
    filename=src["original_name"]
    mime=src["content_type"]
    inherited = None
    if request.version_id is not None:
        if request.use!="work" or request.index!=0:
            raise HTTPException(422,"Сначала откройте результат как рабочую копию")
        path=version_asset(folder, request.version_id, "result.png")
        record=read_version(path.parent)
        data=path.read_bytes()
        if (record.get("job_id")!=job["job_id"] or record["result"]["sha256"]!=sha256(data)
                or record["qc"]["qc"]!="PASS"):
            raise HTTPException(409,"Нужна проверенная версия без нарушений защиты")
        mime="image/png"
        filename=Path(filename).stem+".png"
    if request.use=="work" and request.index==0 and job.get("mask"):
        inherited=inputs(folder,job)[1]
    source_hash=sha256(data)
    with Image.open(io.BytesIO(data)) as original:
        if original.width*original.height>60000000 or getattr(original,"n_frames",1)!=1:
            raise ValueError("Для копии нужен одиночный кадр до 60 Мп")
        if (original.width*original.height>MAX_PIXELS or original.getexif().get(274,1)!=1
                or original.mode!="RGB" or request.use=="qwen" or mime not in core.magnific.IMAGE_TYPES):
            size=(960,1280) if request.use=="qwen" else (3300,3300)
            image=ImageOps.exif_transpose(original).convert("RGBA")
            image.thumbnail(size,Image.Resampling.LANCZOS)
            w,h=size if request.use=="qwen" else image.size
            flat=Image.new("RGB",(w,h),"white")
            flat.paste(image,((w-image.width)//2,(h-image.height)//2),image.getchannel("A"))
            data=png(flat,icc_profile=original.info.get("icc_profile"))
            if len(data)>MAX_BYTES:
                raise ValueError("Копия превышает 25 МБ. Уменьшите файл.")
            filename=Path(filename).stem+".png"
            mime="image/png"
    dims=_decode(data).size
    jid="ELI-"+uuid.uuid4().hex[:12].upper()
    target=core.JOBS/jid
    when=core.now_iso()
    stored="source_"+core.safe_name(filename)
    draft=dict(job_id=jid,status="DRAFT",schema_version="1.1.0",revision=1,created_at=when,
               updated_at=when,archived=False,duplicated_from=job["job_id"],references=[],
               source=dict(original_name=filename,stored_name=stored,content_type=mime,size_bytes=len(data)),
               operations=["HERO LOOK"],protected_elements=job.get("protected_elements",[]),
               prompt_original=job["prompt_original"],prompt_mode=job["prompt_mode"],
               prompt_prepared=job.get("prompt_prepared"),template=job.get("template"),
               hero_parent_sha256=source_hash,provider={"work":job["provider"],"qwen":"hero_qwen",
               "magnific":"magnific_nano_banana"}[request.use],
               execution=dict(started=False,provider_called=False,qc_passed=False,
                              human_approval_required=True,publication_eligible=False))
    if request.use=="work" and draft["provider"]=="hero_qwen":
        draft["provider"]="other"
    with TemporaryDirectory(dir=core.JOBS,prefix=".hero-") as tmp:
        stage=Path(tmp)/jid
        stage.mkdir()
        (stage/stored).write_bytes(data)
        if request.version_id is not None:
            draft["hero_parent_version"]=request.version_id
        if request.detail is not None:
            i=request.detail
            if (request.use!="magnific" or not 0<=i<min(len(options),14) or i==request.index
                    or not same_sku(job,options[i])):
                raise HTTPException(422,"Укажите другой снимок того же литкода")
            other=options[i]
            extra=job_asset(folder,other)
            _decode(extra)
            if sha256(extra)==source_hash:
                raise HTTPException(422,"Деталь дублирует основной снимок")
            name="detail_"+core.safe_name(other["original_name"])
            (stage/name).write_bytes(extra)
            draft["references"]=[{**other,"stored_name":name}]
        if inherited is not None:
            permission(inherited,dims)
            if not request.version_id and sha256(data)!=source_hash:
                raise ValueError("Исходник с маской изменился")
            (stage/"inherited.png").write_bytes(inherited)
            draft["mask"]={**job["mask"],"stored_name":"inherited.png"}
        if request.use!="work":
            mask=png(Image.new("1",dims,1))
            (stage/"camera-mask.png").write_bytes(mask)
            draft["mask"]=dict(stored_name="camera-mask.png",content_type="image/png",
                               width=dims[0],height=dims[1],size_bytes=len(mask),sha256=sha256(mask))
            draft["hero_profile"]="G03"
        core.write_manifest(stage/"job_manifest.json",draft)
        core.append_audit(stage,dict(action="HERO_DRAFT",timestamp=when,job_id=jid,revision=1,
                                     parent=job["job_id"],mode=request.use,source_sha256=source_hash))
        with core.JOB_LOCK:
            load(job["job_id"], request.revision)
            stage.rename(target)
    return draft


@router.post("/copy")
def copy(job_id:str, request:Copy):
    folder,_,job=load(job_id,request.revision)
    try:
        with compute:
            folder,_,job=load(job_id,request.revision)
            return new_draft(folder,job,request)
    except (ValueError,OSError,Image.DecompressionBombError) as exc:
        raise HTTPException(422,"Не удалось создать рабочую копию. Проверьте формат и размер.") from exc


@router.post("/edit/{action}")
def edit(job_id:str,action:Literal["mask","preview","save"],settings:str=Form(...),
         patch:UploadFile|None=File(None)):
    try:
        spec=Edit.model_validate_json(settings)
        folder,_,job=load(job_id,spec.revision)
        if action!="mask" and spec.approved_mask is not True:
            raise HTTPException(409,"Проверьте маску")
        candidate=patch.file.read(MAX_BYTES+1) if patch else None
        if candidate is not None and len(candidate)>MAX_BYTES:
            raise ValueError("Файл больше 25 МБ")
        with compute:
            folder,_,job=load(job_id,spec.revision)
            source,mask=inputs(folder,job)
            output=render(source,mask,spec,candidate,action=="mask")
            if action=="mask":
                return Response(output,media_type="image/png",headers={"Cache-Control":"no-store"})
            result,allowed,qc=output
            # Recompute on save. Bind human review to the pixels, mask, job and revision.
            token=sha256((job_id+str(spec.revision)+sha256(source)+sha256(allowed)+sha256(result)).encode())
            if action=="preview":
                return Response(result,media_type="image/png",headers={"Cache-Control":"no-store",
                                "X-Hero-Token":token,"X-Hero-Changed":str(qc["changed"])})
            if token!=spec.save_hash:
                raise HTTPException(409,"Предпросмотр устарел. Повторите проверку.")
            with core.JOB_LOCK:
                folder,_,job=load(job_id,spec.revision)
                if inputs(folder,job)!=(source,mask):
                    raise HTTPException(409,"Изменился исходник или маска")
                info={"mode":spec.mode,"lock":"0.2","profile":"studio-1" if spec.mode=="lighting" else "local",
                      "mask_reviewed":True,"protect":spec.protect,"fix":spec.fix,
                      "candidate_sha256":sha256(candidate) if candidate else None}
                return save_version(folder,job,result,allowed,hero=info)
    except ValidationError as exc:
        raise HTTPException(422,"Проверьте параметры HERO LOOK") from exc
    except (ValueError,OSError,Image.DecompressionBombError) as exc:
        raise HTTPException(422,str(exc)) from exc


def qwen_input(folder,job):
    core.ensure_editable(job)
    if job.get("hero_profile")!="G03" or job.get("provider")!="hero_qwen" or job["operations"]!=["HERO LOOK"]:
        raise HTTPException(409,"Создайте отдельный черновик камеры Qwen")
    src,mask=inputs(folder,job)
    image=_decode(src)
    if image.size!=(960,1280) or not mask or not permission(mask,image.size).all():
        raise HTTPException(409,"Для камеры нужен весь кадр 960 × 1280")
    data={"model":qwen.MODEL,"prompt":profile.camera_prompt(job),"source_sha256":sha256(src),
          "files":[job["source"]["original_name"]],"size":"960x1280","revision":job["revision"]}
    data["digest"]=sha256(json.dumps(data,sort_keys=True).encode())
    return data,image


@router.get("/qwen")
def preview_qwen(job_id:str):
    folder,_,job=load(job_id)
    return qwen_input(folder,job)[0]


@router.post("/qwen")
def submit_qwen(job_id:str,consent:Approval):
    if not consent.confirmed:
        raise HTTPException(409,"Подтвердите платный запрос")
    try:
        with core.JOB_LOCK:
            folder,path,job=load(job_id,consent.revision)
            data,image=qwen_input(folder,job)
            if data["digest"]!=consent.digest:
                raise HTTPException(409,"Обновите предпросмотр")
            host,key=qwen.config()
            job["status"]="PROCESSING"
            job["execution"].update(started=True,provider_called=True)
            job["hero_run"]={"state":"SUBMITTING","input":data}
            core.commit_manifest_change(folder,path,job,"HERO_QWEN_START",{"model":qwen.MODEL})
    except ValueError as exc:
        raise HTTPException(422,str(exc)) from exc
    try:
        reply=qwen.submit(host,key,image,data["prompt"])
        if _decode(reply).size!=image.size:
            raise ValueError("size")
        with core.JOB_LOCK:
            src,mask=inputs(folder,job)
            if sha256(src)!=data["source_sha256"] or not permission(mask,image.size).all():
                raise ValueError("inputs")
            version=save_version(folder,job,reply,None,hero=profile.metadata(job))
            if version["qc"]["qc"]!="PASS":
                raise ValueError("qc")
            job["status"]="QC_PASS"
            job["execution"]["qc_passed"]=True
            job["hero_run"].update(state="COMPLETE",version_id=version["version_id"])
    except Exception:
        job["status"]="FAILED"
        job["hero_run"]["state"]="SUBMISSION_UNKNOWN"
    with core.JOB_LOCK:
        core.commit_manifest_change(folder,path,job,"HERO_QWEN_END",{"state":job["hero_run"]["state"]})
    return job["hero_run"]


# Import after registering routes so either import order is supported.
from .. import main as core
