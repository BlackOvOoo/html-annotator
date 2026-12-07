"""
生成扩展图标：一个带批注气泡的文档。

小尺寸（16px）下细节会糊，所以 16px 只画文档轮廓 + 一个色块，
48/128 才加气泡尾巴和文字行。
"""

from PIL import Image, ImageDraw
from pathlib import Path

OUT = Path(__file__).resolve().parent / "icons"
OUT.mkdir(exist_ok=True)

DOC = (37, 99, 235)      # 文档蓝
BUBBLE = (232, 195, 74)  # 批注黄
LINE = (255, 255, 255)


def rounded_rect(draw, box, radius, fill):
    draw.rounded_rectangle(box, radius=radius, fill=fill)


def render(size: int) -> Image.Image:
    # 4 倍超采样后缩小，边缘才不锯齿
    scale = 4
    s = size * scale
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    pad = int(s * 0.10)
    doc_box = (pad, pad, s - pad, s - pad)
    rounded_rect(d, doc_box, int(s * 0.14), DOC)

    if size <= 16:
        # 小图：只放一个高亮条，不画细节
        bar = (int(s * 0.26), int(s * 0.56), int(s * 0.74), int(s * 0.70))
        d.rectangle(bar, fill=BUBBLE)
    else:
        # 正文行
        line_x0, line_x1 = int(s * 0.24), int(s * 0.76)
        for i, y in enumerate((0.30, 0.42, 0.66)):
            top = int(s * y)
            bottom = top + max(1, int(s * 0.055))
            color = BUBBLE if i == 1 else LINE
            d.rounded_rectangle((line_x0, top, line_x1, bottom), radius=bottom - top >> 1, fill=color)

        # 气泡尾巴，指向高亮那一行
        tail_x = int(s * 0.62)
        tail_y = int(s * 0.50)
        d.polygon(
            [
                (tail_x, tail_y),
                (tail_x + int(s * 0.14), tail_y),
                (tail_x + int(s * 0.06), tail_y + int(s * 0.13)),
            ],
            fill=BUBBLE,
        )

    return img.resize((size, size), Image.LANCZOS)


for px in (16, 48, 128):
    path = OUT / f"icon{px}.png"
    render(px).save(path)
    print("生成", path.name)
