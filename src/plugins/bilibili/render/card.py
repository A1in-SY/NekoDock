"""Render bounded Bilibili presentation cards from validated local assets."""
import sys
from email.utils import parsedate_to_datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'plugin-system' / 'render'))
import nekodock_cards as shared
from nekodock_posts import PostRenderer


class Renderer(PostRenderer):
    error_prefix = 'BILIBILI'
    brand_name = '哔哩哔哩'
    brand_color = shared.PINK
    fallback_author = '哔哩哔哩'
    post_name = '动态'
    original_name = '原动态'

    def heading(self):
        kind = self.content.get('type')
        if kind == 'video':
            return '视频分享'
        if kind == 'live':
            return '直播分享'
        return '动态分享'

    def author_subtitle(self):
        if self.content.get('type') == 'live':
            room_id = self.content.get('live', {}).get('roomId', '')
            return f'直播间 {room_id}' if room_id else ''
        if self.content.get('type') == 'video':
            return shared.stamp(self.content.get('publishedAt'))
        return super().author_subtitle()

    def _render_blocks(self, content, indent=0, quote=False, include_title=True):
        raw_title = (content.get('title') or '').strip()
        blocks = list(content.get('blocks', []))
        first_para_index = next(
            (i for i, b in enumerate(blocks) if b.get('type') == 'paragraph' and (b.get('text') or '').strip()),
            None,
        )
        author = ' '.join((content.get('author') or '').split())
        is_generic = not raw_title or raw_title == '哔哩哔哩动态' or (author and raw_title == f'{author}的动态')
        show_title = include_title and not is_generic
        skip_first = False
        trimmed_first = None

        if show_title and first_para_index == 0:
            first_text = (blocks[0].get('text') or '').strip()
            if shared.normalize_compare(first_text) == shared.normalize_compare(raw_title):
                has_more_body = any(b.get('type') == 'paragraph' and (b.get('text') or '').strip() for b in blocks[1:])
                looks_like_heading = (
                    len(raw_title) <= 28
                    and '\n' not in raw_title
                    and '#' not in raw_title
                    and not any(ch in raw_title for ch in '。！？')
                    and has_more_body
                )
                if looks_like_heading:
                    skip_first = True
                else:
                    show_title = False
            elif first_text.startswith(raw_title) and first_text[len(raw_title):len(raw_title) + 1] in ('\n', '\r'):
                trimmed_first = first_text[len(raw_title):].lstrip('\r\n')

        if show_title:
            self.paragraph(raw_title, size=34 if quote else 40, indent=indent, color=shared.INK, bold=True, gap=16, quote=quote)

        for idx, b in enumerate(blocks):
            if idx == 0 and skip_first:
                continue
            btype = b.get('type')
            if btype == 'paragraph':
                text = trimmed_first if (idx == 0 and trimmed_first is not None) else b.get('text', '')
                spans = None if (idx == 0 and trimmed_first is not None) else b.get('spans')
                self.paragraph(text, spans=spans, size=29 if quote else 32, indent=indent, color=shared.BODY, gap=14, quote=quote)
            elif btype == 'image':
                self.picture(b['image'], indent=indent, quote=quote)
            elif btype == 'resource':
                self.paragraph((b.get('title') or '分享内容') + '\n' + b['resource']['url'], size=25, indent=indent, color=shared.BLUE, gap=14, quote=quote)

        original = content.get('original')
        if original and not quote:
            self.items.append({'kind': 'gap', 'height': 16, 'indent': 34, 'quote': True})
            orig_header = '转发自 ' + (original.get('author') or '原作者')
            if original.get('publishedAt'):
                orig_header += '  ·  ' + shared.stamp(original['publishedAt'])
            self.paragraph(orig_header, size=23, indent=34, color=shared.MUTED, bold=True, gap=12, quote=True)
            self._render_blocks(original, indent=34, quote=True, include_title=True)
            self.items.append({'kind': 'gap', 'height': 14, 'indent': 34, 'quote': True})
            self.items.append({'kind': 'gap', 'height': 14, 'indent': 0, 'quote': False})

    def _plan_live(self):
        c = self.content
        self.paragraph(c['title'], size=40, color=shared.INK, bold=True, max_lines=3, gap=12)
        live = c.get('live', {})
        status = {'live': '直播中', 'offline': '未开播', 'replay': '轮播中'}.get(live.get('status'), '状态未知')
        meta = [status]
        area = ' / '.join(filter(None, [live.get('parentArea'), live.get('area')]))
        if area:
            meta.append(area)
        if live.get('startedAt') and live.get('status') == 'live':
            started = shared.stamp(live['startedAt'])
            if started:
                meta.append('开播 ' + started.replace(' UTC+8', ''))
        self.paragraph(' · '.join(meta), size=24, color=shared.MUTED, gap=18)

        preview = live.get('preview') or {}
        cover = live.get('cover') or {}
        selected = preview if self.local(preview) else (cover if self.local(cover) else None)
        if selected:
            self.picture(selected, max_height=760)
            caption_parts = ['平台直播预览' if selected is preview else '直播间封面']
            fetched = shared.stamp(selected.get('fetchedAt') or c.get('observedAt'))
            if fetched:
                caption_parts.append('获取于 ' + fetched)
            if selected.get('imageLastModified'):
                try:
                    modified = parsedate_to_datetime(selected['imageLastModified']).astimezone(shared.TZ).strftime('%H:%M:%S')
                    caption_parts.append(f'图片更新于 {modified}')
                except (ValueError, TypeError):
                    pass
            self.paragraph(' · '.join(caption_parts), size=22, color=shared.MUTED, gap=10)
        elif c.get('observedAt'):
            self.paragraph('资料获取于 ' + shared.stamp(c['observedAt']), size=22, color=shared.MUTED, gap=10)

    def plan(self):
        c = self.content
        kind = c.get('type')
        if kind == 'video':
            self.max_pages = 1
            self.video_document()
        elif kind == 'live':
            self.max_pages = 1
            self._plan_live()
        else:
            self._render_blocks(c)
        if c.get('retrieval', {}).get('status') == 'partial':
            notice = '部分资料或图片未能取得，以原视频为准。' if kind == 'video' else '部分资料或图片未能取得，完整内容以原分享为准。'
            self.paragraph(notice, size=23, color=shared.MUTED, gap=0)
        return self.pages()


def main():
    shared.run_cli(Renderer, 'BILIBILI')


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print(type(error).__name__, file=sys.stderr)
        raise SystemExit(1)
