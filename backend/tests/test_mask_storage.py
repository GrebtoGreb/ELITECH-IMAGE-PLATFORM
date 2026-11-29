import asyncio
import hashlib
import io
import json
import tempfile
import unittest
from pathlib import Path

from fastapi import HTTPException, UploadFile
from PIL import Image

from app import main


def png(size=(20, 30), color=(0, 0, 0), mode="RGB"):
    image = Image.new(mode, size, color)
    buf = io.BytesIO()
    image.save(buf, format="PNG")
    return buf.getvalue()


def uploaded(data, media_type="image/png"):
    return UploadFile(filename="mask.png", file=io.BytesIO(data), headers={"content-type": media_type})


class MaskStorageTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.previous_jobs = main.JOBS
        main.JOBS = Path(self.temp.name) / "jobs"
        main.JOBS.mkdir()
        self.job_id = "ELI-123456ABCDEF"
        self.folder = main.JOBS / self.job_id
        self.folder.mkdir()
        source = png(size=(20, 30), color=(80, 40, 20))
        (self.folder / "original.png").write_bytes(source)
        self.original_sha = hashlib.sha256(source).hexdigest()
        self.manifest = {
            "job_id": self.job_id,
            "schema_version": "1.1.0",
            "status": "DRAFT",
            "revision": 1,
            "source": {"original_name": "original.png", "stored_name": "original.png",
                       "content_type": "image/png", "size_bytes": len(source)},
            "references": [],
            "operations": ["Замена фона"],
            "protected_elements": ["Товар"],
            "provider": "openai",
            "prompt_mode": "manual",
            "prompt_original": "Тест",
            "execution": {"started": False, "provider_called": False,
                          "qc_passed": False, "human_approval_required": True,
                          "publication_eligible": False},
        }
        main.write_manifest(self.folder / "job_manifest.json", self.manifest)

    def tearDown(self):
        main.JOBS = self.previous_jobs
        self.temp.cleanup()

    def save(self, data, media_type="image/png"):
        return asyncio.run(main.save_job_mask(self.job_id, uploaded(data, media_type)))

    def test_save_and_version_mask_preserve_source(self):
        first_data = png(color=(255, 255, 255))
        first = self.save(first_data)
        self.assertEqual(first["revision"], 2)
        self.assertEqual(first["mask"]["stored_name"], "mask_rev_0002.png")
        self.assertEqual(first["mask"]["sha256"], hashlib.sha256(first_data).hexdigest())
        second = self.save(png(color=(0, 0, 0)))
        self.assertEqual(second["revision"], 3)
        self.assertTrue((self.folder / "mask_rev_0002.png").is_file())
        self.assertTrue((self.folder / "mask_rev_0003.png").is_file())
        self.assertEqual(hashlib.sha256((self.folder / "original.png").read_bytes()).hexdigest(), self.original_sha)
        events = [json.loads(row) for row in (self.folder / "audit_log.jsonl").read_text().splitlines()]
        self.assertEqual([event["action"] for event in events], ["MASK_SAVED", "MASK_SAVED"])
        self.assertEqual(events[-1]["changes"]["mask"]["before"]["stored_name"], "mask_rev_0002.png")

    def test_bad_dimensions_rejected_without_writes(self):
        with self.assertRaises(HTTPException) as err:
            self.save(png(size=(21, 30)))
        self.assertEqual(err.exception.status_code, 422)
        self.assertFalse((self.folder / "audit_log.jsonl").exists())
        self.assertEqual(main.get_job(self.job_id).get("revision", 1), 1)

    def test_nonbinary_and_transparent_masks_rejected(self):
        for payload in [png(color=(128, 128, 128)),
                        png(color=(255, 255, 255, 64), mode="RGBA")]:
            with self.assertRaises(HTTPException) as err:
                self.save(payload)
            self.assertEqual(err.exception.status_code, 422)

    def test_bad_format_and_non_draft_rejected(self):
        with self.assertRaises(HTTPException) as err:
            self.save(b"garbage")
        self.assertEqual(err.exception.status_code, 422)
        changed = dict(self.manifest)
        changed["status"] = "APPROVED"
        main.write_manifest(self.folder / "job_manifest.json", changed)
        with self.assertRaises(HTTPException) as err:
            self.save(png())
        self.assertEqual(err.exception.status_code, 409)

    def test_duplicate_clears_mask_pointer(self):
        self.save(png())
        duplicate = main.duplicate_job(self.job_id)
        self.assertIsNone(duplicate["mask"])
        self.assertTrue((main.JOBS / duplicate["job_id"] / "original.png").is_file())
        self.assertFalse((main.JOBS / duplicate["job_id"] / "mask_rev_0002.png").exists())


if __name__ == "__main__":
    unittest.main()
