"""Integration with isolated job storage. Provider transports must never run."""
import base64
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient
from PIL import Image, ImageDraw, ImageChops

from app import main, magnific
from app.hero import qwen
from app.hero.lighting import png


def photo(color="#ba2024"):
    im = Image.new("RGB", (600, 800), "white")
    d = ImageDraw.Draw(im)
    d.rounded_rectangle((70, 50, 540, 690), 25, fill=color)
    d.rectangle((95, 100, 310, 170), fill="black")
    d.text((110, 125), "ELITECH", fill="white")
    return png(im)


class HeroTests(unittest.TestCase):
    def setUp(self):
        temp = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.object(main, "JOBS", Path(temp).resolve()))
        self.enterContext(patch.dict(main.os.environ, {"MAGNIFIC_API_KEY": "mock-key-only"}))
        self.enterContext(patch.object(magnific, "request", side_effect=AssertionError))
        self.transport = self.enterContext(patch.object(qwen.http.client, "HTTPSConnection", side_effect=AssertionError))
        self.client = TestClient(main.app)
        self.original = photo()
        files = [("source", ("123456_00.png", self.original, "image/png")),
                 ("references", ("123456_01.png", photo("blue"), "image/png")),
                 ("references", ("999999_01.png", photo("black"), "image/png"))]
        self.base = "/api/jobs/" + self.client.post("/api/jobs", files=files, data={
            "prompt": "HERO LOOK", "operations": '["HERO LOOK"]'}).json()["job_id"]
        self.hero = self.base + "/hero"
        self.spec = dict(revision=1, protect=[[200, 200, 300, 310]])

    def edit(self, action, candidate=None, **settings):
        files = {"patch": ("edited.png", candidate, "image/png")} if candidate else None
        return self.client.post(self.hero + "/edit/" + action, files=files,
                                data={"settings": json.dumps({**self.spec, **settings})})

    def draft(self, use, **kw):
        r = self.client.post(self.hero + "/copy", json={
            "revision": 1, "use": use, "full_edit": use != "work", **kw})
        self.assertEqual(r.status_code, 200, r.text[:200])
        return "/api/jobs/" + r.json()["job_id"]

    def test_select_only_same_sku(self):
        self.assertEqual(self.client.get(self.hero + "/studio").status_code, 200)
        self.assertIn("showSource", self.client.get(self.hero + "/studio.js").text)
        items = self.client.get(self.hero + "/select").json()["images"]
        self.assertEqual({i["index"] for i in items}, {0, 1})
        r = self.client.post(self.hero + "/copy", json=dict(revision=1, use="work", index=2))
        self.assertEqual(r.status_code, 422)
        self.assertEqual(self.client.get(self.draft("work", index=1)).json()["source"]["original_name"],
                         "123456_01.png")
        self.transport.assert_not_called()

    def test_review_and_limits(self):
        self.assertEqual(self.edit("preview").status_code, 409)
        self.assertEqual(self.edit("mask", revision=2).status_code, 409)
        self.assertEqual(self.edit("mask", protect=[[0, 2, 601, 43]]).status_code, 422)
        self.assertEqual(self.edit("mask", mode="fix").status_code, 422)
        self.assertEqual(self.edit("save", approved_mask=True, save_hash="bad").status_code, 409)
        self.assertFalse(self.client.get(self.base + "/versions").json()["items"])

    def test_lighting_review_version_approval_and_rework(self):
        mask = self.edit("mask").content
        m = Image.open(io.BytesIO(mask)).convert("L")
        self.assertEqual(m.getpixel((250, 220)), 0)
        self.assertEqual(m.getpixel((0, 0)), 0)
        self.assertEqual(m.getextrema(), (0, 255))
        preview = self.edit("preview", approved_mask=True)
        args = dict(approved_mask=True, save_hash=preview.headers["x-hero-token"])
        self.assertEqual(self.edit("save", protect=[], **args).status_code, 409)
        version = self.edit("save", **args).json()
        self.assertEqual(version["hero"]["mode"], "lighting")
        self.assertEqual(version["qc"]["protection_violations"], 0)
        self.assertGreater(version["qc"]["final_changed_pixels"], 0)
        vid = version["version_id"]
        self.assertEqual(self.edit("save", **args).json()["version_id"], vid)
        self.assertEqual(len(self.client.get(self.base + "/versions").json()["items"]), 1)
        prefix = self.base + "/versions/" + vid
        self.assertEqual(self.client.get(prefix + "/result.png").content, preview.content)
        self.assertEqual(self.client.get(prefix + "/mask.png").content, mask)
        draft = self.draft("work", version_id=vid)
        stored = self.client.get(draft).json()["source"]["stored_name"]
        self.assertEqual(self.client.get(draft + "/files/" + stored).content, preview.content)
        self.assertFalse(self.client.get(self.base).json().get("approval"))
        result = self.client.put(self.base + "/approval", json=dict(revision=1, version_id=vid))
        self.assertEqual(result.json()["approval"]["version_id"], vid)
        self.assertEqual(self.edit("save", **args).status_code, 409)
        self.transport.assert_not_called()

    def test_fix_intersects_job_mask_and_manual_protection(self):
        mask = Image.new("L", (600, 800), 0)
        ImageDraw.Draw(mask).rectangle((130, 0, 400, 799), fill=255)
        rev = self.client.post(self.base + "/mask", files={"file": ("m.png", png(mask), "image/png")}).json()["revision"]
        opts = dict(mode="fix", fix=[[100, 180, 350, 380]], revision=rev, approved_mask=True)
        r = self.edit("preview", png(Image.new("RGB", (600, 800), "blue")), **opts)
        diff = ImageChops.difference(Image.open(io.BytesIO(r.content)), Image.open(io.BytesIO(self.original)))
        self.assertEqual(diff.getbbox(), (130, 180, 350, 380))
        self.assertEqual(diff.getpixel((250, 220)), (0, 0, 0))
        self.assertEqual(self.edit("preview", png(Image.new("RGB", (200, 200))), **opts).status_code, 422)
        self.draft("work", revision=rev)
        copy = self.draft("magnific", revision=rev)
        self.assertNotEqual(self.client.get(copy).json()["mask"]["sha256"],
                            self.client.get(self.base).json()["mask"]["sha256"])

    def test_no_full_edit_without_consent(self):
        for use in ("magnific", "qwen"):
            r = self.client.post(self.hero + "/copy", json=dict(revision=1, use=use))
            self.assertEqual(r.status_code, 409)
        self.assertEqual(self.client.post(self.hero + "/copy", json=dict(
            revision=1, use="magnific", full_edit=True, detail=2)).status_code, 422)
        self.transport.assert_not_called()

    def test_magnific_guide_one_submission(self):
        draft = self.draft("magnific", detail=1)
        endpoint = draft + "/magnific"
        preview = self.client.get(endpoint).json()["preview"]
        self.assertEqual(preview["files"], ["123456_00.png", "123456_01.png", "G03.jpg"])
        self.assertIn("17 degrees", preview["prompt"])
        with patch.object(magnific, "submit", return_value="abc") as submit:
            for _ in range(2):
                run = self.client.post(endpoint, json={"revision": 1, "confirmed": True}).json()["run"]
                self.assertEqual(run["state"], "RUNNING")
            submit.assert_called_once()
            self.assertEqual(len(submit.call_args.args[3]), 3)
        with patch.object(magnific, "check", return_value=("COMPLETED", photo("grey"))):
            self.assertEqual(self.client.post(endpoint + "/check").json()["run"]["state"], "COMPLETE")
        self.assertEqual(self.client.get(draft + "/versions").json()["items"][0]["hero"]["profile"], "G03")
        self.assertFalse(self.client.get(self.base + "/versions").json()["items"])

    def test_qwen_explicit_preview_and_no_replay(self):
        endpoint = self.draft("qwen") + "/hero/qwen"
        preview = self.client.get(endpoint).json()
        data = dict(revision=1, digest=preview["digest"], confirmed=True)
        with patch.object(qwen, "config", return_value=("test", "dummy")), patch.object(
                qwen, "submit", return_value=png(Image.new("RGB", (960, 1280), "blue"))) as submit:
            for change in (dict(confirmed=False), dict(digest="stale"), dict(revision=2)):
                self.assertEqual(self.client.post(endpoint, json={**data, **change}).status_code, 409)
            submit.assert_not_called()
            self.assertEqual(self.client.post(endpoint, json=data).json()["state"], "COMPLETE")
            self.assertEqual(self.client.post(endpoint, json=data).status_code, 409)
            submit.assert_called_once()

    def test_uncertain_qwen_is_never_retried(self):
        endpoint = self.draft("qwen") + "/hero/qwen"
        data = dict(revision=1, confirmed=True, digest=self.client.get(endpoint).json()["digest"])
        with patch.object(qwen, "config", return_value=("test", "dummy")), patch.object(
                qwen, "submit", side_effect=TimeoutError("private")) as submit:
            r = self.client.post(endpoint, json=data)
            self.assertEqual(r.json()["state"], "SUBMISSION_UNKNOWN")
            self.assertNotIn("private", r.text)
            self.assertEqual(self.client.post(endpoint, json=data).status_code, 409)
            submit.assert_called_once()

    def test_qwen_request_contract(self):
        self.transport.side_effect = None
        conn = self.transport.return_value
        conn.getresponse.return_value.status = 200
        conn.getresponse.return_value.read.return_value = json.dumps({
            "data": [{"b64_json": base64.b64encode(self.original).decode()}]}).encode()
        self.assertEqual(qwen.submit("test", "dummy", Image.open(io.BytesIO(self.original)), "test"), self.original)
        args = conn.request.call_args.args
        self.assertEqual(args[:2], ("POST", "/compatible-mode/v1/images/generations"))
        body = json.loads(args[2])
        self.assertEqual((body["n"], body["size"], body["model"]), (1, "960x1280", qwen.MODEL))
        self.assertNotIn("dummy", args[2].decode())
        conn.close.assert_called_once()

    def test_in_flight_submit_is_single_use(self):
        from concurrent.futures import ThreadPoolExecutor
        from threading import Event
        url = self.draft("qwen") + "/hero/qwen"
        payload = dict(revision=1, confirmed=True, digest=self.client.get(url).json()["digest"])
        entered, release = Event(), Event()

        def wait_for_result(*args):
            entered.set()
            release.wait(5)
            return png(Image.new("RGB", (960, 1280), "blue"))

        with patch.object(qwen, "config", return_value=("test", "dummy")), patch.object(
                qwen, "submit", side_effect=wait_for_result) as submit, ThreadPoolExecutor(1) as pool:
            first = pool.submit(self.client.post, url, json=payload)
            try:
                self.assertTrue(entered.wait(5))
                self.assertEqual(self.client.post(url, json=payload).status_code, 409)
            finally:
                release.set()
            self.assertEqual(first.result().json()["state"], "COMPLETE")
            submit.assert_called_once()

    def test_archived_job_cannot_create_new_camera(self):
        main.set_archived(self.base.split("/")[-1], True)
        r = self.client.post(self.hero + "/copy", json=dict(revision=2, use="qwen", full_edit=True))
        self.assertEqual(r.status_code, 409)
        self.assertEqual(self.edit("mask", revision=2).status_code, 409)

    def test_bad_config_does_not_send_any_request(self):
        url = self.draft("qwen") + "/hero/qwen"
        preview = self.client.get(url).json()
        with patch.dict(main.os.environ, {"ELITECH_QWEN_HOST": "example.invalid"}):
            result = self.client.post(url, json=dict(revision=1, digest=preview["digest"], confirmed=True))
        self.assertEqual(result.status_code, 422)
        self.transport.assert_not_called()
        self.assertEqual(self.client.get(url).json(), preview)
