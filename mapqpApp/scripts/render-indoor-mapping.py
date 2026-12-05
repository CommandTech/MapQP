"""Render private mapping QA overlays over the original blank drawings (Pillow)."""

import argparse
import json
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont


def render_floor(record, private_dir, destination):
    plan = private_dir / "floor-plans" / (record["asset"] + ".png")
    image = Image.open(plan).convert("RGB")
    legend_height = 31
    canvas = Image.new("RGB", (image.width, image.height + legend_height), "white")
    canvas.paste(image, (0, legend_height))
    draw = ImageDraw.Draw(canvas)
    font = ImageFont.load_default(size=12)
    draw.text((10, 8), f'{record["floor"]}  |  green: walking  orange: thresholds  purple: destination-only'
              '  blue: entrances  pink: connectors', fill="#161c21", font=font)

    def above_legend(point):
        return point[0], point[1] + legend_height

    for edge in record["edges"]:
        start, end = map(above_legend, edge["points"])
        color = ("#8250a6" if edge["scoped"] else "#006c9c" if edge["entrance"] else
                 "#b44d00" if edge["doorway"] else "#00763f")
        draw.line((start, end), fill=color, width=2)

    for node in record["nodes"]:
        x, y = above_legend(node["point"])
        kind = node["kind"]
        radius, color = {
            "entrance": (5, "#006c9c"), "elevator": (5, "#931677"), "stairs": (5, "#931677"),
            "door": (3, "#b44d00"),
        }.get(kind, (2, "#00763f"))
        draw.ellipse((x - radius, y - radius, x + radius, y + radius), fill=color, outline="white", width=1)

    for label in record["labels"]:
        x, y = above_legend(label["point"])
        draw.text((x, y), label["display"], fill="#1e2534" if label["mapped"] else "#a21425",
                  anchor="mm", font=font, stroke_width=2, stroke_fill="white")

    canvas.save(destination / f'{record["floor"]}.png')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dataset", type=Path, help="Building output folder under private/mapping")
    args = parser.parse_args()
    private_dir = Path(__file__).resolve().parents[1] / "private"
    dataset = args.dataset.resolve(strict=True)
    if not dataset.is_relative_to((private_dir / "mapping").resolve()):
        parser.error("Use an output folder inside private/mapping.")
    data = json.loads((dataset / "debug.json").read_text(encoding="utf-8"))
    for record in data:
        render_floor(record, private_dir, dataset)


if __name__ == "__main__":
    main()
