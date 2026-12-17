"""Build a clean CAD reference contact sheet from cached procurement thumbs."""
import io
import json
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont


def font(size, bold=False):
    candidates = [
        "C:/Windows/Fonts/msyhbd.ttc" if bold else "C:/Windows/Fonts/msyh.ttc",
        "C:/Windows/Fonts/arialbd.ttf" if bold else "C:/Windows/Fonts/arial.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf" if bold else "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    ]
    for name in candidates:
        try:
            return ImageFont.truetype(name, size)
        except OSError:
            pass
    return ImageFont.load_default()


def main():
    payload = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    refs = payload.get("refs", [])[:32]
    width, cell_w, cell_h, gap = 1280, 300, 270, 20
    rows = max(1, (len(refs) + 3) // 4)
    image = Image.new("RGB", (width, 70 + rows * (cell_h + gap) + gap), "#f5f7fa")
    draw = ImageDraw.Draw(image)
    draw.text((gap, 18), "采购待入库 CAD 碳板参考图鉴", fill="#17202a", font=font(28, True))
    title_font, badge_font, small_font = font(20, True), font(22, True), font(17)
    for index, ref in enumerate(refs):
        row, col = divmod(index, 4)
        x, y = gap + col * (cell_w + gap), 70 + gap + row * (cell_h + gap)
        draw.rounded_rectangle((x, y, x + cell_w, y + cell_h), radius=12, fill="white", outline="#ccd5df", width=2)
        draw.rounded_rectangle((x + 10, y + 10, x + 64, y + 47), radius=8, fill="#c62828")
        draw.text((x + 22, y + 15), str(ref.get("ref", "C?")), fill="white", font=badge_font)
        try:
            with Image.open(Path(ref["path"])) as thumb:
                thumb = thumb.convert("RGBA")
                thumb.thumbnail((cell_w - 30, 150))
                px = x + (cell_w - thumb.width) // 2
                py = y + 58 + (145 - thumb.height) // 2
                image.paste(thumb, (px, py), thumb)
        except (OSError, KeyError):
            draw.text((x + 80, y + 105), "缩略图不可用", fill="#8b949e", font=small_font)
        dims = str(ref.get("dimensions") or "尺寸未知")[:80]
        count = int(ref.get("itemCount") or 1)
        draw.text((x + 12, y + cell_h - 54), f"{dims} mm · ×{count}件", fill="#17202a", font=small_font)
        name = str(ref.get("name") or "")[:22]
        draw.text((x + 12, y + cell_h - 29), name, fill="#57606a", font=title_font)
    output = io.BytesIO()
    image.save(output, "PNG", optimize=True)
    sys.stdout.buffer.write(output.getvalue())


if __name__ == "__main__":
    main()
