"""Run after a frontend build with VITE_API_BASE_URL=http://127.0.0.1:8001.

Requires Playwright and Google Chrome. Uses isolated storage and synthetic pixels.
Only the child processes launched by this check are stopped.
"""
import io
import os
import subprocess
import sys
import time
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.request import urlopen

from PIL import Image, ImageDraw
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[2]
API = 'http://127.0.0.1:8001'
WEB = 'http://127.0.0.1:5175'


def run():
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="chrome", headless=True)
        page = browser.new_page(viewport={"width": 1390, "height": 940})
        errors = []
        page.on("pageerror", lambda exc: errors.append(str(exc)))
        page.set_default_timeout(20000)
        image = Image.new("RGB", (600, 800), "white")
        ImageDraw.Draw(image).rounded_rectangle((75, 120, 520, 670), radius=30, fill="firebrick")
        payload = io.BytesIO()
        image.save(payload, format="PNG")
        response = page.request.post(API + "/api/jobs", multipart={
            "source": {"name": "123456_00.png", "mimeType": "image/png", "buffer": payload.getvalue()},
            "operations": '["HERO LOOK"]', "prompt": "HERO LOOK", "provider": "other"})
        assert response.ok
        job = response.json()["job_id"]
        page.goto(WEB)
        page.get_by_role("button", name="История заданий").click()
        enter = page.get_by_role("button", name="Открыть HERO LOOK")
        enter.click()
        studio = page.frame_locator("#heroStudio")
        expect(studio.locator("#name")).to_contain_text("123456_00.png")
        studio.locator("#mask").click()
        studio.locator("#checked").check()
        studio.locator("#preview").click()
        studio.locator("#save").click()
        expect(studio.locator("#msg")).to_contain_text("QC PASS", timeout=20000)
        page.get_by_role("button", name="Закрыть и обновить историю").click()
        expect(page.get_by_text("QC пройден", exact=False).first).to_be_visible()
        saved = page.request.get(API + "/api/jobs/" + job + "/versions").json()["items"]
        assert len(saved) == 1 and saved[0]["qc"]["protection_violations"] == 0
        print("Browser lighting and version history OK", flush=True)
        enter.click()
        expect(studio.locator("#name")).to_contain_text("123456_00.png")
        studio.locator("#provider").select_option("qwen")
        expect(studio.locator("#camera")).to_be_disabled()
        studio.locator("#full").check()
        studio.locator("#camera").click()
        expect(studio.locator("#prompt")).to_contain_text("17 degrees", timeout=20000)
        expect(studio.locator("#pay")).to_be_disabled()
        assert len(page.request.get(API + '/api/jobs').json()['items']) == 2
        child = studio.locator("#id").inner_text().split()[0]
        assert child != job
        assert not page.request.get(API + "/api/jobs/" + child).json()["execution"]["provider_called"]
        page.get_by_role("button", name="Закрыть и обновить историю").click()
        expect(page.locator(".jm-item.active")).to_contain_text(child)
        assert not errors, errors
        print("Camera draft isolated and paid submit disabled OK")
        browser.close()


if __name__ == "__main__":
    with TemporaryDirectory() as work:
        env = dict(os.environ, ELITECH_DATA_DIR=work, ELITECH_QWEN_HOST="",
                   MAGNIFIC_API_KEY="mock-key-only", ELITECH_QWEN_KEY="mock-key-only")
        processes = []
        try:
            for cmd, cwd, address in [
                (["uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", "8001"], ROOT/"backend", API+"/health"),
                (["http.server", "5175", "--bind", "127.0.0.1"], ROOT/"frontend/dist", WEB)
            ]:
                proc = subprocess.Popen([sys.executable, "-m", *cmd], cwd=cwd, env=env)
                processes.append(proc)
                for _ in range(100):
                    if proc.poll() is not None:
                        raise RuntimeError("Server startup failed")
                    try:
                        with urlopen(address, timeout=1):
                            break
                    except OSError:
                        time.sleep(.15)
                else:
                    raise RuntimeError("Server did not start")
            run()
        finally:
            for proc in processes:
                proc.terminate()
                proc.wait(timeout=15)
