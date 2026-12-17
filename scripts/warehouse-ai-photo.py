"""Decode and clean a warehouse AI input image to a bounded JPEG."""
import io
import sys
import warnings

from PIL import Image, ImageOps


def main():
    warnings.simplefilter("error", Image.DecompressionBombWarning)
    with Image.open(io.BytesIO(sys.stdin.buffer.read()), formats=["JPEG", "PNG", "WEBP"]) as image:
        image.draft("RGB", (1600, 1600))
        image.thumbnail((1600, 1600))
        image = ImageOps.exif_transpose(image).convert("RGB")
        image.info.clear()
        image.save(sys.stdout.buffer, "JPEG", quality=88, optimize=True)


if __name__ == "__main__":
    main()
