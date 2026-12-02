import io
import unittest

from PIL import Image
from app.pixel_lock import pixel_lock


def png(color, size=(4, 3)):
    im = Image.new("RGBA", size, color)
    stream = io.BytesIO()
    im.save(stream, format="PNG")
    return stream.getvalue()


class PixelLockTests(unittest.TestCase):
    def setUp(self):
        self.src = png((10, 20, 30, 200))
        self.edit = png((200, 150, 100, 255))

    def test_partial_mask_preserves_rgba(self):
        m = Image.new("RGBA", (4, 3), (0, 0, 0, 255))
        m.putpixel((1, 1), (255, 255, 255, 255))
        stream = io.BytesIO()
        m.save(stream, format="PNG")
        out, qc = pixel_lock(self.src, self.edit, stream.getvalue())
        im = Image.open(io.BytesIO(out))
        self.assertEqual(im.getpixel((1, 1)), (200, 150, 100, 255))
        self.assertEqual(im.getpixel((0, 0)), (10, 20, 30, 200))
        self.assertEqual(qc["allowed_pixels"], 1)
        self.assertEqual(qc["candidate_protected_changes"], 11)
        self.assertEqual(qc["result_changed_pixels"], 1)
        self.assertEqual(qc["protection_violations"], 0)

    def test_all_protected(self):
        out, qc = pixel_lock(self.src, self.edit, png((0, 0, 0, 255)))
        self.assertEqual(Image.open(io.BytesIO(out)).tobytes(), Image.open(io.BytesIO(self.src)).tobytes())
        self.assertEqual(qc["result_changed_pixels"], 0)

    def test_all_allowed(self):
        out, qc = pixel_lock(self.src, self.edit, png((255, 255, 255, 255)))
        self.assertEqual(Image.open(io.BytesIO(out)).tobytes(), Image.open(io.BytesIO(self.edit)).tobytes())
        self.assertEqual(qc["result_changed_pixels"], 12)

    def test_reject_invalid_masks(self):
        for color in [(128,128,128,255), (0,255,0,255), (0,0,0,0)]:
            with self.subTest(color=color), self.assertRaises(ValueError):
                pixel_lock(self.src, self.edit, png(color))

    def test_reject_size_mismatch(self):
        with self.assertRaises(ValueError):
            pixel_lock(self.src, self.edit, png((0,0,0,255), (3,3)))

    def test_reject_invalid_candidate(self):
        with self.assertRaises(ValueError):
            pixel_lock(self.src, b"not an image", png((0,0,0,255)))

    def test_reject_non_png_mask(self):
        stream = io.BytesIO()
        Image.new("RGB", (4,3), "black").save(stream, format="JPEG")
        with self.assertRaises(ValueError):
            pixel_lock(self.src, self.edit, stream.getvalue())


if __name__ == "__main__":
    unittest.main()
