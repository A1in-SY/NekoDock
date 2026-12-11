"""Render Xiaohongshu post and video cards from validated local assets."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'plugin-system' / 'render'))
import nekodock_cards as shared
from nekodock_posts import PostRenderer


class Renderer(PostRenderer):
    error_prefix = 'XIAOHONGSHU'
    brand_name = '小红书'
    brand_color = '#ff2442'
    fallback_author = '小红书作者'
    post_name = '笔记'
    original_name = '原文'

    def heading(self):
        return '视频笔记' if self.content.get('type') == 'video' else '图文笔记'

    def author_subtitle(self):
        if self.content.get('type') == 'video':
            return shared.stamp(self.content.get('publishedAt'))
        return super().author_subtitle()

    def plan(self):
        if self.content.get('type') == 'video':
            self.max_pages = 1
            self.video_document(cover_max_height=860)
            if self.content.get('retrieval', {}).get('status') == 'partial':
                self.paragraph('部分资料或图片未能取得，完整内容以原文为准。', size=23, color=shared.MUTED, gap=0)
            return self.pages()
        return super().plan()


def main():
    shared.run_cli(Renderer, 'XIAOHONGSHU')


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print(type(error).__name__, file=sys.stderr)
        raise SystemExit(1)
