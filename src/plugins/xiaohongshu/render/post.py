"""Render Xiaohongshu posts from validated local text and image assets."""
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'plugin-system' / 'render'))
from nekodock_posts import PostRenderer, render_post


class Renderer(PostRenderer):
    error_prefix = 'XIAOHONGSHU'
    brand_name = '小红书'
    brand_color = '#d83352'
    heading_x = 155
    fallback_author = '小红书作者'
    post_name = '笔记'
    original_name = '原文'

    def heading(self):
        return '图文笔记'


if __name__ == '__main__':
    try:
        os.umask(0o077)
        if sys.argv[1] != 'render':
            raise ValueError('XIAOHONGSHU_RENDER_INVALID')
        render_post(Renderer, sys.argv[2])
    except Exception as error:
        print(type(error).__name__, file=sys.stderr)
        raise SystemExit(1)
