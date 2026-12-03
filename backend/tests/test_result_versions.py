import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient
from PIL import Image

from app import main


def png(size=(16, 20), color=(0, 0, 0), changed=None):
    image = Image.new("RGB", size, color)
    if changed:
        image.putpixel(*changed)
    stream = io.BytesIO()
    image.save(stream, format="PNG")
    return stream.getvalue()


class ResultVersionsTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        jobs = Path(temporary.name) / "jobs"
        jobs.mkdir()
        self.enterContext(patch.object(main, "JOBS", jobs))
        self.client = TestClient(main.app)
        self.original = png(color=(20, 40, 60))
        response = self.client.post("/api/jobs", files={"source": ("original.png", self.original, "image/png")},
                                    data={"prompt": "Исходное задание", "operations": json.dumps(["FOOTER_02"])})
        self.assertEqual(response.status_code, 200)
        self.manifest = response.json()
        self.job = "/api/jobs/" + self.manifest["job_id"]
        self.url = self.job + "/versions"
        self.folder = jobs / self.manifest["job_id"]

    def save(self, payload, mask=None):
        files = {"result": ("result.png", payload, "image/png")}
        if mask is not None:
            files["mask"] = ("mask.png", mask, "image/png")
        return self.client.post(self.url, files=files)

    def test_roundtrip_and_retry_do_not_overwrite_prior_version_or_source(self):
        mask = png(changed=((2, 3), (255, 255, 255)))
        first = png(color=(20, 40, 60), changed=((2, 3), (90, 90, 90)))
        response = self.save(first, mask)
        self.assertEqual(response.status_code, 200)
        version = response.json()
        self.assertEqual(version["qc"]["qc"], "PASS")
        self.assertEqual(version["prompt_original"], "Исходное задание")
        self.assertEqual(version["action"], "RESULT_VERSION_SAVED")
        self.assertEqual(self.save(first, mask).json()["version_id"], version["version_id"])

        second = png(color=(20, 40, 60), changed=((2, 3), (140, 140, 140)))
        saved = self.save(second, mask).json()
        self.assertEqual([item["version_id"] for item in self.client.get(self.url).json()["items"]],
                         [saved["version_id"], version["version_id"]])
        first_url = self.url + "/" + version["version_id"]
        answer = self.client.get(first_url + "/result.png?download=true")
        self.assertEqual(answer.content, first)
        self.assertTrue(answer.headers["content-disposition"].startswith("attachment"))
        self.assertEqual(self.client.get(first_url + "/mask.png").content, mask)
        self.assertEqual(self.client.get(first_url + "/difference.png").status_code, 200)
        self.assertEqual(self.client.get(first_url + "/version.json").json(), version)
        self.assertEqual(self.client.get(self.job).json(), self.manifest)
        self.assertEqual((self.folder / self.manifest["source"]["stored_name"]).read_bytes(), self.original)

    def test_qc_distinguishes_unverified_result_from_protection_failure(self):
        result = png(color=(20, 40, 60), changed=((2, 3), (90, 90, 90)))
        pending = self.save(result).json()
        self.assertEqual(pending["qc"], {"qc": "NOT_RUN"})
        saved_mask = self.client.post(self.job + "/mask", files={"file": ("mask.png", png(), "image/png")})
        self.assertEqual(saved_mask.status_code, 200)
        failed = self.save(result).json()
        self.assertEqual(failed["mask"]["origin"], "job")
        self.assertEqual(failed["qc"]["qc"], "FAIL")
        self.assertEqual(failed["qc"]["protection_violations"], 1)
        self.assertEqual(self.client.get(self.url + "/" + pending["version_id"] + "/difference.png").status_code, 404)

    def test_invalid_images_and_archived_job_do_not_create_versions(self):
        for result, mask in [(png(size=(15, 20)), None), (b"Invalid PNG", None), (self.original, png(color=(128, 128, 128)))]:
            self.assertEqual(self.save(result, mask).status_code, 422)
        self.assertEqual(self.client.get(self.url).json(), {"items": []})
        self.assertEqual(self.client.post(self.job + "/archive").status_code, 200)
        self.assertEqual(self.save(self.original).status_code, 409)
        self.assertEqual(self.client.get(self.url + "/fake/result.png").status_code, 404)
