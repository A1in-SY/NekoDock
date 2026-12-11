"""Paginated post cards with platform-specific branding and content deduplication."""
from PIL import Image, ImageOps

import nekodock_cards as shared


class PostRenderer(shared.Renderer):
    post_name = '帖子'
    original_name = '原帖'
    generic_titles = ('小黑盒帖子', '小红书图文', '小红书笔记', '哔哩哔哩动态')
    page_body_limit = 4700

    def __init__(self, request, root):
        super().__init__(request, root)
        self.max_pages = min(4, max(1, int(request.get('maxPages', 4))))
        self.slice_count = 0

    def author_subtitle(self):
        parts = []
        ts = shared.stamp(self.content.get('publishedAt'))
        if ts:
            parts.append(ts)
        image_count = sum(1 for block in self.content.get('blocks', []) if block.get('type') == 'image')
        if image_count > 1:
            parts.append(f'共 {image_count} 张配图')
        return ' · '.join(parts)

    def picture(self, ref, indent=0, max_height=4300, quote=False, **kwargs):
        if self.content.get('type') != 'post':
            return super().picture(ref, indent=indent, max_height=max_height, quote=quote, **kwargs)
        path = self.local(ref)
        if path is None:
            self.paragraph(f'配图未能取得，请查看{self.original_name}。', size=24, color=shared.MUTED, indent=indent, quote=quote)
            return
        with Image.open(path) as source:
            width, height = shared.display_size(source)
            if width * height > Image.MAX_IMAGE_PIXELS:
                raise ValueError(self.error_prefix + '_IMAGE_LIMIT')
            box_w = self._content_width(indent, quote)
            if height * box_w / width <= max_height:
                return super().picture(ref, indent=indent, max_height=max_height, quote=quote)
            picture = ImageOps.exif_transpose(source)
            slice_height = max(1, int(max_height * picture.width / box_w))
            end = min(picture.height, (self.max_pages + 1) * slice_height)
            offsets = list(range(0, end, slice_height))
            for idx, y in enumerate(offsets):
                name = f'render-slice-{self.slice_count}.png'
                key = f'render-slice-{self.slice_count}'
                self.slice_count += 1
                with picture.crop((0, y, picture.width, min(y + slice_height, picture.height))) as piece:
                    piece.save(self.root / name)
                self.paths[key] = str(self.root / name)
                super().picture(
                    {'assetKey': key},
                    indent=indent,
                    max_height=max_height,
                    quote=quote,
                    round_top=(idx == 0),
                    round_bottom=(idx == len(offsets) - 1),
                    pad_bottom=18 if idx == len(offsets) - 1 else 6,
                )

    def pages(self):
        pages = [[]]
        used = 0
        for item in self.items:
            if used + item['height'] > self.page_body_limit and pages[-1]:
                if len(pages) == self.max_pages:
                    self.truncated = True
                    break
                pages.append([])
                used = 0
            pages[-1].append(item)
            used += item['height']
        if self.truncated:
            first = len(self.items)
            self.paragraph(
                f'{self.post_name}超过 {self.max_pages} 页展示上限，剩余内容请查看{self.original_name}。',
                size=24, color=shared.MUTED, gap=0,
            )
            notice = self.items[first:]
            while pages[-1] and sum(item['height'] for item in pages[-1] + notice) > self.page_body_limit:
                pages[-1].pop()
            pages[-1].extend(notice)
        return pages

    def is_generic_title(self, title):
        clean = (title or '').strip()
        if not clean or clean in self.generic_titles:
            return True
        author = self.author_name()
        return bool(author and clean == f'{author}的动态')

    def plan_post_blocks(self):
        content = self.content
        raw_title = (content.get('title') or '').strip()
        blocks = list(content.get('blocks', []))
        first_para_index = next((i for i, b in enumerate(blocks) if b.get('type') == 'paragraph' and (b.get('text') or '').strip()), None)

        show_title = bool(raw_title) and not self.is_generic_title(raw_title)
        skip_first_para = False
        trimmed_first_para = None

        if show_title and first_para_index == 0:
            first_text = (blocks[0].get('text') or '').strip()
            norm_title = shared.normalize_compare(raw_title)
            norm_first = shared.normalize_compare(first_text)
            if norm_first == norm_title:
                # Untitled posts fall back to using body text as title: keep it as body copy unless
                # it is a short heading followed by additional body paragraphs.
                has_more_body = any(b.get('type') == 'paragraph' and (b.get('text') or '').strip() for b in blocks[1:])
                looks_like_heading = (
                    len(raw_title) <= 28
                    and '\n' not in raw_title
                    and '#' not in raw_title
                    and not any(ch in raw_title for ch in '。！？')
                    and has_more_body
                )
                if looks_like_heading:
                    skip_first_para = True
                else:
                    show_title = False
            elif first_text.startswith(raw_title) and first_text[len(raw_title):len(raw_title) + 1] in ('\n', '\r'):
                trimmed_first_para = first_text[len(raw_title):].lstrip('\r\n')

        if show_title:
            self.paragraph(raw_title, size=40, color=shared.INK, bold=True, gap=18)

        for idx, block in enumerate(blocks):
            if idx == 0 and skip_first_para:
                continue
            btype = block.get('type')
            if btype == 'paragraph':
                text = trimmed_first_para if (idx == 0 and trimmed_first_para is not None) else block.get('text', '')
                spans = None if (idx == 0 and trimmed_first_para is not None) else block.get('spans')
                self.paragraph(text, spans=spans, size=31, color=shared.BODY, gap=16)
            elif btype == 'image':
                self.picture(block['image'])
            elif btype == 'resource':
                title_part = block.get('title') or '分享内容'
                self.paragraph(title_part + '\n' + block['resource']['url'], size=25, color=shared.BLUE, gap=16)

        if content.get('retrieval', {}).get('status') == 'partial':
            self.paragraph(f'部分内容或配图未能取得，完整内容以{self.original_name}为准。', size=23, color=shared.MUTED, gap=0)

    def plan(self):
        self.plan_post_blocks()
        return self.pages()


def render_post(renderer, request_path):
    shared.run_cli(renderer, renderer.error_prefix)
