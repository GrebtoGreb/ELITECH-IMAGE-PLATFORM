import asyncio
import io
import json
import unittest
from unittest.mock import patch

from fastapi import HTTPException, UploadFile
from PIL import Image, ImageDraw

from app import main
from app.segmentation import segment_object


def photo():
    im = Image.new("RGB", (120, 100), "#eeeeee")
    draw = ImageDraw.Draw(im)
    draw.rectangle((30, 20, 86, 81), fill="#cb202a")
    draw.ellipse((48, 34, 65, 53), fill="#232323")
    buffer = io.BytesIO()
    im.save(buffer, format="PNG")
    return buffer.getvalue()


class ObjectSegmentationTests(unittest.TestCase):
    def test_local_proposal_binary_alpha_and_no_original_resize(self):
        result = segment_object(photo(), (22, 12, 72, 78))
        with Image.open(io.BytesIO(result)) as image:
            self.assertEqual(image.format, "PNG")
            self.assertEqual(image.size, (120, 100))
            self.assertEqual(image.mode, "RGBA")
            alpha = image.getchannel("A")
            self.assertEqual(set(alpha.tobytes()) - {0, 255}, set())
            self.assertEqual(alpha.getpixel((0, 0)), 0)
            self.assertEqual(alpha.getpixel((50, 45)), 255)

    def test_invalid_box_fails_closed(self):
        for box in [(0, 0, 0, 20), (-1, 0, 30, 30), (100, 30, 40, 40)]:
            with self.assertRaises(ValueError):
                segment_object(photo(), box)

    def test_preview_endpoint_is_transient_and_rejects_bad_type(self):
        img = photo()
        upload = UploadFile(filename="source.png", file=io.BytesIO(img), headers={"content-type": "image/png"})
        with patch.object(main, "segment_object", return_value=b"proposal") as fn:
            response = asyncio.run(main.preview_object_segmentation(upload, 20, 10, 70, 70))
            self.assertEqual(response.body, b"proposal")
            self.assertEqual(response.headers["x-segmentation-status"], "proposal-only")
            fn.assert_called_once_with(img, (20, 10, 70, 70))
        invalid = UploadFile(filename="source.txt", file=io.BytesIO(img), headers={"content-type": "text/plain"})
        with self.assertRaises(HTTPException) as err:
            asyncio.run(main.preview_object_segmentation(invalid, 20, 10, 70, 70))
        self.assertEqual(err.exception.status_code, 415)


    def test_refinement_explicit_foreground_and_background(self):
        points = [(50, 45, "background"), (76, 64, "foreground")]
        result = segment_object(photo(), (22, 12, 72, 78), points)
        with Image.open(io.BytesIO(result)) as image:
            alpha = image.getchannel("A")
            self.assertEqual(alpha.getpixel((50, 45)), 0)
            self.assertEqual(alpha.getpixel((76, 64)), 255)
            self.assertEqual(set(alpha.tobytes()) - {0, 255}, set())

    def test_invalid_refinement_points(self):
        for points in [
            [(-1, 25, "foreground")],
            [(5, 5, "foreground")],
            [(50, 45, "unknown")],
            [(120, 10, "background")],
            [(50, 45, "foreground")] * 101,
        ]:
            with self.subTest(points=points[:2]), self.assertRaises(ValueError):
                segment_object(photo(), (22, 12, 72, 78), points)

    def test_preview_endpoint_passes_valid_points(self):
        data = photo()
        upload = UploadFile(filename="source.png", file=io.BytesIO(data), headers={"content-type": "image/png"})
        points = [{"x": 50, "y": 45, "kind": "foreground"}, {"x": 25, "y": 15, "kind": "background"}]
        with patch.object(main, "segment_object", return_value=b"proposal") as fn:
            response = asyncio.run(main.preview_object_segmentation(upload, 20, 10, 70, 70, json.dumps(points)))
            self.assertEqual(response.body, b"proposal")
            fn.assert_called_once_with(data, (20, 10, 70, 70), [(50, 45, "foreground"), (25, 15, "background")])

    def test_preview_endpoint_rejects_malformed_points(self):
        for value in ["{", "{}", "[1]", '[{"x":true,"y":1,"kind":"foreground"}]',
                      '[{"x":1,"y":1,"kind":"invalid"}]', json.dumps([{}] * 101)]:
            upload = UploadFile(filename="source.png", file=io.BytesIO(photo()), headers={"content-type": "image/png"})
            with self.subTest(value=value[:70]), patch.object(main, "segment_object") as fn:
                with self.assertRaises(HTTPException) as err:
                    asyncio.run(main.preview_object_segmentation(upload, 20, 10, 70, 70, value))
                self.assertEqual(err.exception.status_code, 422)
                fn.assert_not_called()


if __name__ == "__main__":
    unittest.main()
