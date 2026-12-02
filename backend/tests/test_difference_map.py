import io
import unittest
from PIL import Image
from app.difference_map import difference_map, COLORS

def png(values, size=(4, 1)):
    im = Image.new("RGBA", size)
    im.putdata(values)
    b = io.BytesIO()
    im.save(b, format="PNG")
    return b.getvalue()

class DifferenceMapTests(unittest.TestCase):
    def setUp(self):
        self.a = (10, 20, 30, 255)
        self.b = (90, 80, 70, 255)
        self.black = (0, 0, 0, 255)
        self.white = (255, 255, 255, 255)
        self.original = png([self.a]*4)
        self.candidate = png([self.a,self.b,self.b,self.b])
        self.mask = png([self.white,self.white,self.black,self.black])
        self.final = png([self.a,self.b,self.a,self.a])

    def audit(self, final=None, mode="final", mask=None):
        data, report = difference_map(self.original, self.candidate,
                                      self.final if final is None else final,
                                      self.mask if mask is None else mask, mode)
        with Image.open(io.BytesIO(data)) as im:
            self.assertEqual(im.size, (4,1))
            self.assertEqual(im.format, "PNG")
            return [im.getpixel((x, 0)) for x in range(im.width)], report

    def test_final_categories_and_counts(self):
        pixels, report = self.audit()
        self.assertEqual(pixels, [COLORS["unchanged"], COLORS["allowed_changed"], COLORS["restored"], COLORS["restored"]])
        self.assertEqual(report["qc"], "PASS")
        self.assertEqual(report["restored_pixels"], 2)
        self.assertEqual(report["final_changed_pixels"], 1)
        self.assertEqual(sum(report["map_counts"].values()), 4)

    def test_candidate_view(self):
        pixels, report = self.audit(mode="candidate")
        self.assertEqual(pixels, [COLORS["unchanged"], COLORS["allowed_changed"], COLORS["violation"], COLORS["violation"]])
        self.assertEqual(report["map_counts"]["violation"], 2)
        self.assertEqual(report["protection_violations"], 0)

    def test_actual_final_violation(self):
        pixels, report = self.audit(final=self.candidate)
        self.assertEqual(pixels[2], COLORS["violation"])
        self.assertEqual(report["protection_violations"], 2)
        self.assertEqual(report["qc"], "FAIL")

    def test_allowed_candidate_mismatch(self):
        _, report = self.audit(final=self.original)
        self.assertEqual(report["allowed_candidate_mismatches"], 1)
        self.assertEqual(report["qc"], "FAIL")

    def test_alpha_difference_is_detected(self):
        altered = png([self.a,self.b,(10,20,30,254),self.a])
        _, report = self.audit(final=altered)
        self.assertEqual(report["protection_violations"], 1)

    def test_invalid_mask(self):
        with self.assertRaises(ValueError):
            self.audit(mask=png([(128,128,128,255)]*4))

    def test_size_mismatch(self):
        with self.assertRaises(ValueError):
            self.audit(final=png([self.a],(1,1)))

    def test_invalid_mode(self):
        with self.assertRaises(ValueError):
            self.audit(mode="unknown")
