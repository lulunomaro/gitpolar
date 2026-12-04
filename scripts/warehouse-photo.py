"""校验实拍或上传的入库凭证，按拍摄方向保存可直接预览的 JPEG。"""
import io
import sys
import warnings

from PIL import Image, ImageOps


def main():
    warnings.simplefilter("error", Image.DecompressionBombWarning)
    with Image.open(io.BytesIO(sys.stdin.buffer.read()), formats=["JPEG", "PNG", "WEBP"]) as image:
        image.draft("RGB", (2400, 2400))
        image.thumbnail((2400, 2400))
        photo = ImageOps.exif_transpose(image).convert("RGB")
        photo.save(sys.stdout.buffer, "JPEG", quality=88)


if __name__ == "__main__":
    main()
