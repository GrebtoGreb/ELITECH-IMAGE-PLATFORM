"""Single synchronous Qwen request. The server alone resolves the credential."""
import base64
import http.client
import json
import os
import re
import subprocess
import sys
import io
from PIL import Image, ImageOps

MODEL = "qwen-image-3.0-pro"
ENDPOINT = "/compatible-mode/v1/images/generations"


def config():
    host = os.getenv("ELITECH_QWEN_HOST", "").strip()
    if not re.fullmatch(r"ws-[a-z0-9-]+\.ap-southeast-1\.maas\.aliyuncs\.com", host):
        raise ValueError("Задайте ELITECH_QWEN_HOST для рабочего пространства Singapore.")
    key = os.getenv("ELITECH_QWEN_KEY", "").strip()
    if not key and sys.platform == "darwin":
        try:
            key = subprocess.run(
                ["/usr/bin/security", "find-generic-password", "-a", "elitech",
                 "-s", "ELITECH-QWEN-HERO-SG", "-w"], capture_output=True,
                text=True, timeout=30, check=True).stdout.strip()
        except (OSError, subprocess.SubprocessError):
            key = ""
    if not key.startswith("sk-") or not key.isascii() or not key.isprintable() or " " in key:
        raise ValueError("Не найден ключ Qwen для Singapore.")
    return host, key


def submit(host, key, image, prompt):
    # Pad the image to the same portrait canvas used in our single-image pilot.
    fitted = ImageOps.contain(image.convert("RGB"), (960,1280), Image.Resampling.LANCZOS)
    canvas = Image.new("RGB", (960,1280), "white")
    canvas.paste(fitted, ((960-fitted.width)//2,(1280-fitted.height)//2))
    buf = io.BytesIO()
    canvas.save(buf, format="PNG")
    body = dict(model=MODEL, prompt=prompt, n=1, size="960x1280", response_format="b64_json",
                image="data:image/png;base64,"+base64.b64encode(buf.getvalue()).decode("ascii"),
                prompt_extend=False, watermark=False)
    conn = http.client.HTTPSConnection(host, timeout=480)
    try:
        conn.request("POST", ENDPOINT, json.dumps(body).encode(),
                     {"Authorization":"Bearer "+key, "Content-Type":"application/json"})
        response = conn.getresponse()
        if response.status != 200:
            raise RuntimeError("Qwen HTTP "+str(response.status))
        items = json.loads(response.read(40*1024*1024))["data"]
        if not isinstance(items,list) or len(items)!=1:
            raise ValueError("Invalid response count")
        return base64.b64decode(items[0]["b64_json"].split(",")[-1],validate=True)
    finally:
        conn.close()
