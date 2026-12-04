import io
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient
from PIL import Image

from app import magnific, main


def png(size, color, allowed_pixel=None):
    image = Image.new("RGB", size, color)
    if allowed_pixel:
        image.putpixel(allowed_pixel, (255, 255, 255))
    stream = io.BytesIO()
    image.save(stream, format="PNG")
    return stream.getvalue()


class MagnificJobTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        jobs = Path(temporary.name) / "jobs"
        jobs.mkdir()
        self.enterContext(patch.object(main, "JOBS", jobs))
        self.enterContext(patch.dict(main.os.environ, {"MAGNIFIC_API_KEY": "mock-key-only"}))
        self.client = TestClient(main.app)
        self.original = png((16, 20), (20, 40, 60))
        response = self.client.post("/api/jobs", files={"source": ("original.png", self.original, "image/png")},
                                    data={"prompt": "Измени фон", "operations": json.dumps(["Замена фона"])})
        self.assertEqual(response.status_code, 200)
        self.job = "/api/jobs/" + response.json()["job_id"]
        self.url = self.job + "/magnific"

    def put_mask(self):
        mask = png((16, 20), (0, 0, 0), (2, 3))
        saved = self.client.post(self.job + "/mask", files={"file": ("mask.png", mask, "image/png")})
        self.assertEqual(saved.status_code, 200)
        return saved.json()["revision"]

    def test_preview_and_validation_make_no_provider_requests(self):
        with patch.object(magnific, "request") as transport:
            self.assertFalse(self.client.get(self.url).json()["ready"])
            revision = self.put_mask()
            preview = self.client.get(self.url).json()
            self.assertTrue(preview["ready"])
            self.assertEqual(preview["preview"]["files"], ["original.png"])
            self.assertEqual(preview["preview"]["prompt"], "Измени фон")
            self.assertEqual(self.client.post(self.url, json={"confirmed": True, "revision": 0}).status_code, 409)
            self.assertEqual(self.client.post(self.url, json={"confirmed": False, "revision": revision}).status_code, 409)
            transport.assert_not_called()

    def test_hero_look_uses_approved_preview_prompt_and_preserves_user_brief(self):
        changes = {"operations": ["HERO LOOK"], "prompt_original": "Покажи патрон и боковую рукоятку."}
        saved = self.client.patch(self.job, json=changes)
        self.assertEqual(saved.status_code, 200)
        revision = self.put_mask()
        with patch.object(magnific, "submit", return_value="hero-task") as submit:
            preview = self.client.get(self.url).json()["preview"]
            self.assertTrue(preview["prompt"].startswith("HERO LOOK."))
            self.assertIn("немного слева и снизу", preview["prompt"])
            self.assertIn("Сохрани все элементы прибора", preview["prompt"])
            self.assertTrue(preview["prompt"].endswith(changes["prompt_original"]))
            submit.assert_not_called()
            started = self.client.post(self.url, json={"confirmed": True, "revision": revision})
            self.assertEqual(started.json()["run"]["input"]["prompt"], preview["prompt"])
            submit.assert_called_once_with("mock-key-only", preview["prompt"], "4:5", [("image/png", self.original)])
        manifest = self.client.get(self.job).json()
        self.assertEqual(manifest["operations"], changes["operations"])
        self.assertEqual(manifest["prompt_original"], changes["prompt_original"])

    def test_hero_look_crops_provider_canvas_before_saving_protected_version(self):
        original = png((18, 16), (20, 40, 60))
        created = self.client.post("/api/jobs", files={"source": ("catalog.png", original, "image/png")},
                                   data={"prompt": "Предметная съёмка", "operations": '["HERO LOOK"]'})
        self.assertEqual(created.status_code, 200)
        job = "/api/jobs/" + created.json()["job_id"]
        url = job + "/magnific"
        mask = png((18, 16), (0, 0, 0), (0, 3))
        saved = self.client.post(job + "/mask", files={"file": ("mask.png", mask, "image/png")})
        self.assertEqual(saved.status_code, 200)

        preview = self.client.get(url).json()["preview"]
        self.assertEqual(preview["aspect_ratio"], "5:4")
        self.assertEqual(preview["canvas"], {"width": 20, "height": 16, "left": 1, "top": 0})
        generated = png((20, 16), (220, 10, 20), (1, 3))
        with patch.object(magnific, "submit", return_value="hero-padded-task") as submit, \
             patch.object(magnific, "check", return_value=("COMPLETED", generated)):
            response = self.client.post(url, json={"confirmed": True, "revision": saved.json()["revision"]})
            self.assertEqual(response.json()["run"]["state"], "RUNNING")
            mime, sent = submit.call_args.args[3][0]
            self.assertEqual(mime, "image/png")
            with Image.open(io.BytesIO(sent)) as image, Image.open(io.BytesIO(original)) as catalog:
                self.assertEqual(image.size, (20, 16))
                self.assertEqual(image.getpixel((0, 3))[3], 0)
                self.assertEqual(image.crop((1, 0, 19, 16)).tobytes(), catalog.convert("RGBA").tobytes())
            finished = self.client.post(url + "/check").json()["run"]
        self.assertEqual(finished["state"], "COMPLETE")
        self.assertEqual(finished["restored_pixels"], 287)
        versions = self.client.get(job + "/versions").json()["items"]
        self.assertEqual(len(versions), 1)
        self.assertEqual(versions[0]["qc"]["protection_violations"], 0)
        result = self.client.get(f"{job}/versions/{finished['version_id']}/result.png")
        with Image.open(io.BytesIO(result.content)) as image:
            self.assertEqual(image.size, (18, 16))
            self.assertEqual(image.getpixel((0, 3)), (255, 255, 255, 255))
            self.assertEqual(image.getpixel((1, 3)), (20, 40, 60, 255))

    def test_mock_http_flow_saves_a_protected_version_and_starts_once(self):
        revision = self.put_mask()
        generated = png((32, 40), (230, 15, 44))
        calls = []

        def fake_request(method, url, body, headers, limit=0):
            calls.append((method, url))
            if url.endswith("/uploads/request-url"):
                self.assertEqual(json.loads(body), {"files": [{"content_type": "image/png"}]})
                return json.dumps({"files": [{"upload_url": "https://storage.googleapis.com/mock/upload?token=redacted",
                                              "asset_url": "https://cdn-magnific.freepik.com/mock/source.png",
                                              "headers": {"Content-Type": "image/png"}}]}).encode()
            if method == "PUT":
                self.assertEqual(body, self.original)
                self.assertNotIn("x-magnific-api-key", headers)
                return b""
            if url == magnific.GENERATE:
                self.assertEqual(json.loads(body)["aspect_ratio"], "4:5")
                self.assertEqual(json.loads(body)["reference_images"][0]["mime_type"], "image/png")
                return b'{"data":{"task_id":"test-task","status":"CREATED"}}'
            if url.endswith("/test-task"):
                return b'{"data":{"task_id":"test-task","status":"COMPLETED","generated":["https://ai-statics.freepik.com/mock/result.png"]}}'
            if url.endswith("result.png"):
                self.assertNotIn("x-magnific-api-key", headers)
                return generated
            self.fail(f"Unexpected mock request: {method} {url}")

        with patch.object(magnific, "request", side_effect=fake_request):
            start = self.client.post(self.url, json={"confirmed": True, "revision": revision})
            self.assertEqual(start.json()["run"]["state"], "RUNNING")
            again = self.client.post(self.url, json={"confirmed": True, "revision": revision})
            self.assertEqual(start.json(), again.json())
            result = self.client.post(self.url + "/check").json()["run"]
            self.assertEqual(result["state"], "COMPLETE")
            self.assertEqual(result["restored_pixels"], 319)
            self.assertEqual(self.client.post(self.url + "/check").json()["run"], result)
            self.assertEqual([method for method, _ in calls], ["POST", "PUT", "POST", "GET", "GET"])

        items = self.client.get(self.job + "/versions").json()["items"]
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["qc"]["qc"], "PASS")
        png_url = self.job + "/versions/" + result["version_id"] + "/result.png"
        with Image.open(io.BytesIO(self.client.get(png_url).content)) as image:
            self.assertEqual(image.getpixel((0, 0)), (20, 40, 60, 255))
            self.assertEqual(image.getpixel((2, 3)), (230, 15, 44, 255))
        manifest = self.client.get(self.job).json()
        self.assertFalse(manifest["execution"]["publication_eligible"])
        duplicate = self.client.post(self.job + "/duplicate").json()
        self.assertNotIn("magnific", duplicate)

    def test_uncertain_submission_is_not_resent(self):
        revision = self.put_mask()
        payload = {"confirmed": True, "revision": revision}
        with patch.object(magnific, "submit", side_effect=magnific.MagnificError("Timeout")) as submit:
            save = self.client.post(self.url, json=payload).json()
            self.assertEqual(save["run"]["state"], "SUBMISSION_UNKNOWN")
            self.assertEqual(self.client.post(self.url, json=payload).json(), save)
            submit.assert_called_once()

    def test_waits_for_completion_and_rejects_a_result_with_wrong_aspect_ratio(self):
        revision = self.put_mask()
        with patch.object(magnific, "submit", return_value="test-task"):
            start = self.client.post(self.url, json={"confirmed": True, "revision": revision})
            self.assertEqual(start.json()["run"]["state"], "RUNNING")

        square = png((20, 20), (230, 15, 44))
        with patch.object(magnific, "check", side_effect=[("IN_PROGRESS", None), ("COMPLETED", square)]):
            waiting = self.client.post(self.url + "/check").json()["run"]
            self.assertEqual(waiting["state"], "RUNNING")
            self.assertEqual(waiting["provider_status"], "IN_PROGRESS")
            failed = self.client.post(self.url + "/check").json()["run"]
            self.assertEqual(failed["state"], "QC_FAIL")

        self.assertEqual(self.client.get(self.job + "/versions").json()["items"], [])
        self.assertFalse(self.client.get(self.job).json()["execution"]["publication_eligible"])

    def test_reads_macos_key_once_and_keeps_it_out_of_job_data(self):
        revision = self.put_mask()
        magnific.keychain_key.cache_clear()
        self.addCleanup(magnific.keychain_key.cache_clear)
        with patch.object(magnific.sys, "platform", "darwin"), \
             patch.dict(main.os.environ, {"MAGNIFIC_API_KEY": ""}), \
             patch.object(magnific.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, "mock-keychain\n")) as security, \
             patch.object(magnific, "submit", return_value="test-task") as submit, \
             patch.object(magnific, "check", return_value=("IN_PROGRESS", None)) as check:
            preview = self.client.get(self.url)
            self.assertTrue(preview.json()["ready"])
            result = self.client.post(self.url, json={"confirmed": True, "revision": revision})
            self.assertEqual(result.json()["run"]["state"], "RUNNING")
            self.assertEqual(self.client.post(self.url + "/check").status_code, 200)
            self.assertNotIn("mock-keychain", preview.text + result.text + self.client.get(self.job).text)
            submit.assert_called_once()
            self.assertEqual(submit.call_args.args[0], "mock-keychain")
            check.assert_called_once_with("mock-keychain", "test-task")
            security.assert_called_once()
            self.assertEqual(security.call_args.args[0], [
                "/usr/bin/security", "find-generic-password", "-s", "ELITECH Image Platform Magnific",
                "-a", "magnific", "-w",
            ])

    def test_environment_takes_priority_over_macos_keychain(self):
        with patch.object(magnific.sys, "platform", "darwin"), patch.object(magnific, "keychain_key") as keychain:
            self.assertEqual(magnific.api_key(), "mock-key-only")
            keychain.assert_not_called()
