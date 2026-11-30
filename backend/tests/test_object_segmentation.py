import asyncio
import io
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
            self.assertEqual(set(alpha.getdata()) - {0, 255}, set())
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


if __name__ == "__main__":
    unittest.main()
