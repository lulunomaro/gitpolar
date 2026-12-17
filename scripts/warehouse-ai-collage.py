"""Render up to two numbered 4×4 reference sheets in memory."""
import base64
import io
import json
import sys
import warnings

from PIL import Image, ImageDraw, ImageFont, ImageOps


def font(size):
    for path in ("C:/Windows/Fonts/msyhbd.ttc",
                 "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
                 "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
                 "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
                 "DejaVuSans.ttf"):
        try:
            return ImageFont.truetype(path, size), "DejaVu" not in path
        except OSError:
            continue
    return ImageFont.load_default(), False


def main():
    warnings.simplefilter("error", Image.DecompressionBombWarning)
    badge, _ = font(29)
    caption, chinese = font(17)
    sheets, indices = [], []
    for index, ref in enumerate(json.load(sys.stdin.buffer)):
        try:
            with Image.open(ref["path"], formats=["PNG", "JPEG", "WEBP"]) as source:
                source.thumbnail((356, 265))
                thumb = ImageOps.exif_transpose(source).convert("RGBA")
        except (OSError, ValueError, Image.DecompressionBombError, Image.DecompressionBombWarning):
            continue
        slot = len(indices) % 16
        if not slot:
            sheets.append(Image.new("RGB", (1600, 1480), "#eff2f5"))
        sheet = sheets[-1]
        indices.append(index)
        x, y = slot % 4 * 400, slot // 4 * 370
        draw = ImageDraw.Draw(sheet)
        draw.rectangle((x+4, y+4, x+395, y+365), fill="white")
        draw.rounded_rectangle((x+12, y+10, x+99, y+50), radius=8, fill="#be1926")
        draw.text((x+20, y+10), f"C{len(indices)}", fill="white", font=badge)
        sheet.paste(thumb, (x+200-thumb.width//2, y+188-thumb.height//2), thumb)
        dims = ref["dimensions"].split(",")
        label = "×".join(dims) + " mm · " if len(dims) == 3 else ""
        label += f'×{ref["quantity"]}' + ("件" if chinese else " pcs")
        draw.text((x+14, y+329), label, fill="#17202a", font=caption)
        if len(indices) == 32:
            break
    pages = []
    for sheet in sheets:
        stream = io.BytesIO()
        sheet.save(stream, "JPEG", quality=91)
        pages.append(base64.b64encode(stream.getvalue()).decode("ascii"))
    json.dump({"indices": indices, "pages": pages}, sys.stdout)


if __name__ == "__main__":
    main()
