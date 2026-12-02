import asyncio
import io
import unittest

from fastapi import HTTPException, UploadFile
from PIL import Image

from app import main


def png(color, size=(5, 4), mode="RGBA"):
    image = Image.new(mode, size, color)
    stream = io.BytesIO()
    image.save(stream, format="PNG")
    return stream.getvalue()


def upload(name, payload, content_type):
    return UploadFile(filename=name, file=io.BytesIO(payload), headers={"content-type": content_type})


class PixelLockApiTests(unittest.TestCase):
    def setUp(self):
        self.original = png((10, 20, 30, 200))
        self.candidate = png((200, 150, 100, 255))
        self.mask = png((0, 0, 0, 255))
        image = Image.open(io.BytesIO(self.mask)).copy()
        image.putpixel((2, 1), (255, 255, 255, 255))
        stream = io.BytesIO()
        image.save(stream, format="PNG")
        self.mask_one_pixel = stream.getvalue()

    def call_endpoint(self, original=None, candidate=None, mask=None, original_type="image/png",
                      candidate_type="image/png", mask_type="image/png"):
        return asyncio.run(main.preview_pixel_lock(
            upload("original.png", self.original if original is None else original, original_type),
            upload("candidate.png", self.candidate if candidate is None else candidate, candidate_type),
            upload("mask.png", self.mask_one_pixel if mask is None else mask, mask_type),
        ))

    def test_preview_returns_png_and_pixel_lock_qc_headers(self):
        response = self.call_endpoint()
        self.assertEqual(response.media_type, "image/png")
        self.assertEqual(response.headers["x-pixel-lock-mode"], "preview-only")
        self.assertEqual(response.headers["x-pixel-lock-qc"], "PASS")
        self.assertEqual(response.headers["x-pixel-lock-protected-changes"], "19")
        self.assertEqual(response.headers["x-pixel-lock-result-changes"], "1")
        self.assertEqual(response.headers["x-pixel-lock-violations"], "0")
        result = Image.open(io.BytesIO(response.body)).convert("RGBA")
        self.assertEqual(result.getpixel((0, 0)), (10, 20, 30, 200))
        self.assertEqual(result.getpixel((2, 1)), (200, 150, 100, 255))

    def test_rejects_non_png_mask_content_type(self):
        with self.assertRaises(HTTPException) as err:
            self.call_endpoint(mask_type="image/webp")
        self.assertEqual(err.exception.status_code, 415)

    def test_rejects_dimension_mismatch(self):
        with self.assertRaises(HTTPException) as err:
            self.call_endpoint(mask=png((0, 0, 0, 255), size=(4, 4)))
        self.assertEqual(err.exception.status_code, 422)

    def test_rejects_empty_upload(self):
        with self.assertRaises(HTTPException) as err:
            self.call_endpoint(original=b"")
        self.assertEqual(err.exception.status_code, 413)

    def test_rejects_invalid_binary_mask(self):
        with self.assertRaises(HTTPException) as err:
            self.call_endpoint(mask=png((128, 128, 128, 255)))
        self.assertEqual(err.exception.status_code, 422)


if __name__ == "__main__":
    unittest.main()
