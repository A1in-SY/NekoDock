"""Render bounded Heybox posts from validated local text and image assets."""
import json
import os
import sys
from pathlib import Path

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'plugin-system' / 'render'))
import nekodock_cards as shared
from nekodock_posts import PostRenderer, render_post


class Renderer(PostRenderer):
    error_prefix = 'HEYBOX'
    brand_name = 'HEYBOX'
    brand_color = '#20242b'
    accent_segments = ((0, 240, '#f3c544'),)
    fallback_author = '小黑盒作者'

    def heading(self):
        return '小黑盒 · 图文帖子'


def main():
    os.umask(0o077)
    if sys.argv[1] == 'inspect':
        with Image.open(sys.argv[2]) as image:
            if image.format not in ('JPEG', 'PNG', 'GIF', 'WEBP'):
                raise ValueError('HEYBOX_IMAGE_FORMAT')
            width, height = shared.display_size(image)
            if width < 1 or height < 1 or width * height > int(sys.argv[3]):
                raise ValueError('HEYBOX_IMAGE_LIMIT')
        with Image.open(sys.argv[2]) as image:
            image.verify()
        print(json.dumps({'width': width, 'height': height}))
        return
    if sys.argv[1] != 'render':
        raise ValueError('HEYBOX_RENDER_INVALID')
    render_post(Renderer, sys.argv[2])


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print(type(error).__name__, file=sys.stderr)
        raise SystemExit(1)
