"""Paginated post cards with platform-specific branding."""
import json
from pathlib import Path

from PIL import Image, ImageOps

import nekodock_cards as shared


class PostRenderer(shared.Renderer):
    post_name = '帖子'
    original_name = '原帖'

    def __init__(self, request, root):
        super().__init__(request, root)
        self.max_pages = min(4, max(1, int(request.get('maxPages', 4))))
        self.truncated = False
        self.slice_count = 0

    def picture(self, ref, indent=0, max_height=4400):
        path = self.local(ref)
        if path is None:
            self.paragraph(f'配图未能取得，请查看{self.original_name}。', size=24, color=shared.MUTED)
            return
        with Image.open(path) as source:
            width, height = shared.display_size(source)
            if width * height > Image.MAX_IMAGE_PIXELS:
                raise ValueError(self.error_prefix + '_IMAGE_LIMIT')
            if height * (976 - indent * 2) / width <= max_height:
                return super().picture(ref, indent, max_height)
            picture = ImageOps.exif_transpose(source)
            slice_height = max(1, int(max_height * picture.width / (976 - indent * 2)))
            # A full slice occupies its own page. The extra slice makes overflow visible.
            end = min(picture.height, (self.max_pages + 1) * slice_height)
            for y in range(0, end, slice_height):
                name = f'render-slice-{self.slice_count}.png'
                self.slice_count += 1
                with picture.crop((0, y, picture.width, min(y + slice_height, picture.height))) as piece:
                    piece.save(self.root / name)
                key = f'render-slice-{self.slice_count}'
                self.paths[key] = str(self.root / name)
                super().picture({'assetKey': key}, indent, max_height)

    def pages(self):
        pages = [[]]
        used = 0
        for item in self.items:
            if used + item['height'] > 4800 and pages[-1]:
                if len(pages) == self.max_pages:
                    self.truncated = True
                    break
                pages.append([])
                used = 0
            pages[-1].append(item)
            used += item['height']
        if self.truncated:
            first = len(self.items)
            self.paragraph(f'{self.post_name}超过 {self.max_pages} 页展示上限，剩余内容请查看{self.original_name}。', size=24, color=shared.MUTED)
            notice = self.items[first:]
            while pages[-1] and sum(item['height'] for item in pages[-1] + notice) > 4800:
                pages[-1].pop()
            pages[-1].extend(notice)
        return pages

    def plan(self):
        content = self.content
        self.paragraph(content['title'], size=43)
        count = sum(block['type'] == 'image' for block in content.get('blocks', []))
        if count:
            self.paragraph(f'{count} 张配图', size=24, color=shared.MUTED)
        for block in content.get('blocks', []):
            if block['type'] == 'paragraph':
                self.paragraph(block['text'], size=30)
            elif block['type'] == 'image':
                self.picture(block['image'])
        if content.get('retrieval', {}).get('status') == 'partial':
            self.paragraph(f'部分内容或配图未能取得，完整内容以{self.original_name}为准。', size=24, color=shared.MUTED)
        return self.pages()


def render_post(renderer, request_path):
    path = Path(request_path).resolve()
    if path.stat().st_size > 1024 * 1024:
        raise ValueError(renderer.error_prefix + '_RENDER_LIMIT')
    instance = renderer(json.loads(path.read_text()), path.parent)
    files = instance.render()
    print(json.dumps({'files': files, 'truncated': instance.truncated}))
