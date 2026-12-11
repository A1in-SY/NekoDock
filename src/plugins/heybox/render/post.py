"""Render bounded Heybox posts from validated local text and image assets."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'plugin-system' / 'render'))
import nekodock_cards as shared
from nekodock_posts import PostRenderer


class Renderer(PostRenderer):
    error_prefix = 'HEYBOX'
    brand_name = '小黑盒'
    brand_color = '#20242b'
    accent_segments = ((0, 260, '#f3c544'),)
    fallback_author = '小黑盒作者'
    post_name = '帖子'
    original_name = '原帖'

    def heading(self):
        return '图文帖子'


def main():
    shared.run_cli(Renderer, 'HEYBOX')


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print(type(error).__name__, file=sys.stderr)
        raise SystemExit(1)
