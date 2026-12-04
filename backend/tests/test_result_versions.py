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

    def approve(self, version_id, revision=None):
        if revision is None:
            revision = self.client.get(self.job).json()["revision"]
        return self.client.put(self.job + "/approval", json={"version_id": version_id, "revision": revision})

    def test_browser_can_send_approval_from_allowed_local_origin(self):
        headers = {
            "Origin": "http://127.0.0.1:5174",
            "Access-Control-Request-Method": "PUT",
            "Access-Control-Request-Headers": "content-type",
        }
        response = self.client.options(self.job + "/approval", headers=headers)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["access-control-allow-origin"], headers["Origin"])
        self.assertIn("PUT", response.headers["access-control-allow-methods"].split(", "))

        headers["Origin"] = "https://unrelated.example"
        rejected = self.client.options(self.job + "/approval", headers=headers)
        self.assertEqual(rejected.status_code, 400)
        self.assertNotIn("access-control-allow-origin", rejected.headers)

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

    def test_approval_names_exact_png_and_survives_saving_a_new_version(self):
        mask = png(changed=((2, 3), (255, 255, 255)))
        first = self.save(png(color=(20, 40, 60), changed=((2, 3), (90, 90, 90))), mask).json()
        initial = self.approve(first["version_id"])
        self.assertEqual(initial.status_code, 200)
        approved = initial.json()
        self.assertEqual(approved["approval"]["version_id"], first["version_id"])
        self.assertEqual(approved["approval"]["result_sha256"], first["result"]["sha256"])
        self.assertFalse(approved["execution"]["publication_eligible"])
        self.assertEqual(self.approve(first["version_id"]).json(), approved)
        second = self.save(png(color=(20, 40, 60), changed=((2, 3), (140, 140, 140))), mask).json()
        self.assertEqual(self.client.get(self.job).json()["approval"], approved["approval"])
        self.assertEqual(self.approve(second["version_id"], revision=1).status_code, 409)
        self.assertEqual(self.approve(second["version_id"]).json()["approval"]["version_id"], second["version_id"])
        duplicate = self.client.post(self.job + "/duplicate").json()
        self.assertNotIn("approval", duplicate)
        self.assertNotIn("approval", self.approve(None).json())
        events = [json.loads(line) for line in (self.folder / "audit_log.jsonl").read_text().splitlines()]
        decisions = [event for event in events if event["action"].startswith("RESULT_")]
        self.assertEqual([event["action"] for event in decisions],
                         ["RESULT_VERSION_APPROVED", "RESULT_VERSION_APPROVED", "RESULT_APPROVAL_REVOKED"])
        self.assertEqual(decisions[1]["changes"]["approval"]["before"], approved["approval"])

    def test_approval_rejects_unverified_incompatible_or_altered_assets(self):
        result = png(color=(20, 40, 60), changed=((2, 3), (90, 90, 90)))
        unverified = self.save(result).json()
        failed = self.save(result, png()).json()
        for version in (unverified, failed):
            self.assertEqual(self.approve(version["version_id"]).status_code, 409)

        allowed = png(changed=((2, 3), (255, 255, 255)))
        passed = self.save(result, allowed).json()
        self.assertEqual(self.approve(passed["version_id"]).status_code, 200)
        changed_mask = self.client.post(self.job + "/mask", files={"file": ("mask.png", png(), "image/png")})
        self.assertEqual(changed_mask.status_code, 200)
        self.assertNotIn("approval", self.client.get(self.job).json())
        self.assertIn("текущей маске", self.approve(passed["version_id"]).json()["detail"])

        new_version = self.save(self.original).json()
        (self.folder / "versions" / new_version["version_id"] / "result.png").write_bytes(result)
        self.assertIn("контрольными суммами", self.approve(new_version["version_id"]).json()["detail"])

    def test_approval_is_cleared_on_edit_and_archived_approval_is_read_only(self):
        passed = self.save(self.original, png()).json()
        version_id = passed["version_id"]
        approved = self.approve(version_id).json()["approval"]
        archived = self.client.post(self.job + "/archive").json()
        self.assertEqual(archived["approval"], approved)
        self.assertEqual(self.approve(None).status_code, 409)
        self.client.post(self.job + "/restore")
        edited = self.client.patch(self.job, json={"prompt_original": "Новый промпт"}).json()
        self.assertNotIn("approval", edited)
        stale = self.approve(version_id)
        self.assertEqual(stale.status_code, 409)
        self.assertIn("Параметры задания изменились", stale.json()["detail"])
