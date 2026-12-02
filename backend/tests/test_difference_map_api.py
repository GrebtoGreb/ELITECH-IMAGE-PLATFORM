import io
import unittest
import json
from PIL import Image
from fastapi.testclient import TestClient
from app.main import app


def png(colors):
    im = Image.new("RGBA", (len(colors), 1))
    im.putdata(colors)
    buf = io.BytesIO()
    im.save(buf, format="PNG")
    return buf.getvalue()


class DifferenceMapApiTests(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(app)
        a, b = (10,20,30,255), (90,80,70,255)
        self.original = png([a,a])
        self.candidate = png([b,b])
        self.final = png([b,a])
        self.mask = png([(255,255,255,255),(0,0,0,255)])

    def post(self, mode="final", **overrides):
        files = {k: (k+".png", getattr(self,k), "image/png")
                 for k in ("original","candidate","final","mask")}
        files.update(overrides)
        return self.client.post("/api/difference-map/preview", files=files, data={"mode":mode})

    def test_pass_report_and_png(self):
        r = self.post()
        self.assertEqual(r.status_code, 200)
        report = json.loads(r.headers["X-Difference-Report"])
        self.assertEqual(report["qc"], "PASS")
        self.assertEqual(report["restored_pixels"], 1)
        self.assertEqual(report["protection_violations"], 0)
        self.assertEqual(r.headers["cache-control"], "no-store")
        with Image.open(io.BytesIO(r.content)) as im:
            self.assertEqual(im.size, (2,1))
            self.assertEqual(im.format, "PNG")

    def test_candidate_view(self):
        r = self.post("candidate")
        self.assertEqual(r.status_code, 200)
        report = json.loads(r.headers["X-Difference-Report"])
        self.assertEqual(report["map_counts"]["violation"], 1)
        self.assertEqual(report["qc"], "PASS")

    def test_final_violation_report(self):
        r = self.post(final=("bad.png", self.candidate, "image/png"))
        self.assertEqual(r.status_code, 200)
        report = json.loads(r.headers["X-Difference-Report"])
        self.assertEqual(report["qc"], "FAIL")
        self.assertEqual(report["protection_violations"], 1)

    def test_allowed_mismatch_report(self):
        r = self.post(final=("bad.png", self.original, "image/png"))
        self.assertEqual(r.status_code, 200)
        report = json.loads(r.headers["X-Difference-Report"])
        self.assertEqual(report["qc"], "FAIL")
        self.assertEqual(report["allowed_candidate_mismatches"], 1)

    def test_invalid_mode(self):
        self.assertEqual(self.post("unknown").status_code, 422)

    def test_bad_mask_type(self):
        self.assertEqual(self.post(mask=("mask.jpg", self.mask, "image/jpeg")).status_code, 415)

    def test_empty_upload(self):
        self.assertEqual(self.post(original=("empty.png", b"", "image/png")).status_code, 413)

    def test_bad_final_signature(self):
        self.assertEqual(self.post(final=("bad.png", b"invalid", "image/png")).status_code, 422)

    def test_cors_report_header(self):
        files = {k: (k+".png", getattr(self,k), "image/png")
                 for k in ("original","candidate","final","mask")}
        r = self.client.post("/api/difference-map/preview", files=files,
                             headers={"Origin":"http://localhost:5173"})
        self.assertEqual(r.status_code, 200)
        self.assertIn("x-difference-report", r.headers["access-control-expose-headers"].lower())
