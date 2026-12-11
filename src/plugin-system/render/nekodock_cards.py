"""Shared bounded presentation drawing from validated local assets."""
import json
import math
import os
import re
import sys
import unicodedata
import warnings
from datetime import datetime, timezone, timedelta
from functools import lru_cache
from pathlib import Path
from PIL import Image, ImageChops, ImageDraw, ImageFont, ImageOps

Image.MAX_IMAGE_PIXELS = 24_000_000
warnings.simplefilter('error', Image.DecompressionBombWarning)

TZ = timezone(timedelta(hours=8))
CANVAS_WIDTH = 1080
MARGIN_X = 52
CONTENT_WIDTH = CANVAS_WIDTH - MARGIN_X * 2  # 976

INK = '#1f2329'
BODY = '#2e3440'
MUTED = '#7c8492'
SUBTLE = '#a0a7b4'
BORDER = '#e6e9ef'
SURFACE = '#f6f7fa'
QUOTE_BAR = '#cfd5df'
PINK = '#fb7299'
BLUE = '#3276a8'
GREEN = '#2f7a57'

FONT_PATHS = [
    '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
    '/System/Library/Fonts/Hiragino Sans GB.ttc',
]
EMOJI_PATHS = [
    '/usr/share/fonts/truetype/noto/NotoColorEmoji.ttf',
    '/System/Library/Fonts/Apple Color Emoji.ttc',
]

CLOSING_PUNCT = set('，。！？；：、）》】」』”’….,!?;:)]}%')
OPENING_PUNCT = set('（《【「『“‘([')
ASCII_WORD_RE = re.compile(r'^[A-Za-z0-9._+-]+$')


def normalize_compare(text):
    return ' '.join((text or '').split()).strip()


def format_duration(seconds):
    total = max(0, math.ceil(seconds))
    hours, rem = divmod(total, 3600)
    minutes, secs = divmod(rem, 60)
    return f'{hours:02}:{minutes:02}:{secs:02}' if hours else f'{minutes:02}:{secs:02}'


@lru_cache(maxsize=32)
def font(size, bold=False):
    for path in FONT_PATHS:
        if not Path(path).is_file():
            continue
        candidate = path.replace('Regular.ttc', 'Bold.ttc') if bold else path
        if not Path(candidate).is_file():
            candidate = path
        return ImageFont.truetype(candidate, size, index=2 if path.startswith('/System/') and bold else 0)
    raise ValueError('PLUGIN_FONT_UNAVAILABLE')


def stamp(value):
    if not isinstance(value, (int, float)) or not math.isfinite(value) or value <= 0:
        return ''
    try:
        return datetime.fromtimestamp(value, TZ).strftime('%Y-%m-%d %H:%M') + ' UTC+8'
    except (ValueError, TypeError, OverflowError):
        return ''


def display_size(image):
    width, height = image.size
    if image.getexif().get(274) in (5, 6, 7, 8):
        return height, width
    return width, height


def clusters(text):
    result = []
    for c in text:
        code = ord(c)
        skin_tone = 0x1f3fb <= code <= 0x1f3ff
        regional_pair = (
            bool(result)
            and 0x1f1e6 <= code <= 0x1f1ff
            and len(result[-1]) == 1
            and 0x1f1e6 <= ord(result[-1]) <= 0x1f1ff
        )
        if result and (
            unicodedata.combining(c)
            or unicodedata.category(c) in ('Mc', 'Me')
            or skin_tone
            or regional_pair
            or c in '\ufe0e\ufe0f\u200d\u20e3'
            or result[-1].endswith('\u200d')
        ):
            result[-1] += c
        else:
            result.append(c)
    return result


def is_emoji_candidate(cluster):
    if '\ufe0e' in cluster:
        return False
    for ch in cluster:
        code = ord(ch)
        if code >= 0x1f000 or 0x2600 <= code <= 0x27bf or 0x2b00 <= code <= 0x2bff or code == 0x20e3:
            return True
    return False


@lru_cache(maxsize=96)
def emoji_picture(text, size):
    for path in EMOJI_PATHS:
        if not Path(path).is_file():
            continue
        try:
            f = ImageFont.truetype(path, 109 if 'Noto' in path else 64)
            image = Image.new('RGBA', (192, 192))
            ImageDraw.Draw(image).text((0, 0), text, font=f, embedded_color=True, anchor='lt')
            bbox = image.getbbox()
            if bbox:
                image = image.crop(bbox)
                image.thumbnail((size, size), Image.Resampling.LANCZOS)
                return image
        except (OSError, ValueError):
            pass
    return None


def measure_inline(text, size, bold=False, emoji=False):
    f = font(size, bold)
    clean = ' '.join((text or '').split())
    if not emoji:
        return f.getlength(clean)
    total = 0.0
    for token in clusters(clean):
        pic = emoji_picture(token, size + 2) if is_emoji_candidate(token) else None
        total += (size + 4) if pic else f.getlength(token)
    return total


def _plain_label(canvas, clean, x, top, size, fill, bold, max_width, right_x=None):
    f = font(size, bold)
    if max_width is not None and f.getlength(clean) > max_width:
        value = ''
        for c in clusters(clean):
            if f.getlength(value + c + '…') > max_width:
                break
            value += c
        clean = value + '…'
    width = f.getlength(clean)
    draw_x = round(right_x - width) if right_x is not None else round(x)
    ImageDraw.Draw(canvas).text((draw_x, top + f.getmetrics()[0]), clean, font=f, fill=fill, anchor='ls')
    return width


def label(canvas, text, x, top, size=28, fill=INK, bold=False, max_width=None, emoji=False, right_x=None):
    clean = ' '.join((text or '').split())
    if not clean:
        return 0.0
    if emoji:
        return emoji_label(canvas, clean, x, top, size, fill, bold, max_width, right_x=right_x)
    return _plain_label(canvas, clean, x, top, size, fill, bold, max_width, right_x=right_x)


def emoji_label(canvas, text, x, top, size, fill, bold, max_width, right_x=None):
    f = font(size, bold)
    tokens = []
    for token in clusters(text):
        picture = emoji_picture(token, size + 2) if is_emoji_candidate(token) else None
        tokens.append((token, picture, (size + 4) if picture else f.getlength(token)))
    if not any(picture for _, picture, _ in tokens):
        return _plain_label(canvas, text, x, top, size, fill, bold, max_width, right_x=right_x)
    ellipsis_w = f.getlength('…')
    total_w = sum(width for _, _, width in tokens)
    if max_width is not None and total_w > max_width:
        kept, used = [], 0.0
        for token in tokens:
            if used + token[2] + ellipsis_w > max_width:
                break
            kept.append(token)
            used += token[2]
        tokens = kept + [('…', None, ellipsis_w)]
        total_w = used + ellipsis_w
    draw_x = (right_x - total_w) if right_x is not None else float(x)
    baseline = top + f.getmetrics()[0]
    draw = ImageDraw.Draw(canvas)
    run = ''
    run_x = draw_x
    for token_text, picture, width in tokens:
        if picture:
            if run:
                draw.text((round(run_x), baseline), run, font=f, fill=fill, anchor='ls')
                run = ''
            canvas.paste(picture, (round(draw_x), round(baseline - size + (size - picture.height) / 2)), picture)
            draw_x += width
            run_x = draw_x
        else:
            if not run:
                run_x = draw_x
            run += token_text
            draw_x += width
    if run:
        draw.text((round(run_x), baseline), run, font=f, fill=fill, anchor='ls')
    return total_w


def _rounded_mask(size, radius, round_top=True, round_bottom=True):
    w, h = size
    r = min(radius, w // 2, h // 2)
    mask = Image.new('L', (w, h), 0)
    draw = ImageDraw.Draw(mask)
    if r <= 0 or (not round_top and not round_bottom):
        draw.rectangle((0, 0, w - 1, h - 1), fill=255)
        return mask
    draw.rounded_rectangle((0, 0, w - 1, h - 1), radius=r, fill=255)
    if not round_top:
        draw.rectangle((0, 0, w - 1, r), fill=255)
    if not round_bottom:
        draw.rectangle((0, h - r - 1, w - 1, h - 1), fill=255)
    return mask


class Renderer:
    error_prefix = 'PLUGIN'
    brand_name = ''
    brand_color = INK
    brand_size = 27
    accent_segments = ()
    fallback_author = ''
    page_body_limit = 5000

    def __init__(self, request, root):
        self.request = request
        self.content = request['content']
        self.root = root.resolve()
        self.paths = request.get('paths', {})
        self.max_pages = min(4, max(1, int(request.get('maxPages', 3))))
        self.items = []
        self.image_count = 0
        self.truncated = False

    def local(self, ref):
        if not isinstance(ref, dict):
            return None
        path = self.paths.get(ref.get('assetKey', ''))
        if not path:
            return None
        p = Path(path).resolve()
        if p.parent != self.root or not p.is_file() or Path(path).is_symlink():
            raise ValueError(self.error_prefix + '_IMAGE_PATH_REJECTED')
        return p

    def _content_width(self, indent=0, quote=False):
        right_pad = 24 if quote else 0
        return max(120, CONTENT_WIDTH - indent - right_pad)

    def picture(self, ref, indent=0, max_height=4400, quote=False, round_top=True, round_bottom=True, pad_bottom=18, fit_size=None):
        path = self.local(ref)
        if path is None:
            return
        with Image.open(path) as image:
            width, height = display_size(image)
        if width * height > Image.MAX_IMAGE_PIXELS or width < 1 or height < 1:
            raise ValueError(self.error_prefix + '_IMAGE_LIMIT')
        box_w = self._content_width(indent, quote)
        if fit_size is not None:
            target_w = min(box_w, fit_size[0])
            target_h = fit_size[1]
        else:
            target_w = box_w
            target_h = max(1, min(max_height, round(height * target_w / width)))
            target_w = max(1, min(target_w, round(width * target_h / height)))
        self.items.append({
            'kind': 'image',
            'path': path,
            'width': target_w,
            'height': target_h + pad_bottom,
            'pad_bottom': pad_bottom,
            'indent': indent,
            'quote': quote,
            'round_top': round_top,
            'round_bottom': round_bottom,
            'fit_crop': fit_size is not None,
        })
        self.image_count += 1

    def _tokenize(self, text, spans, size, bold, max_width):
        f = font(size, bold)
        tokens = []
        raw_spans = spans if spans else [{'type': 'text', 'text': text}]
        for span in raw_spans:
            if span.get('type') == 'emoji' and self.local(span):
                tokens.append({'kind': 'asset', 'path': self.local(span), 'width': size + 6})
                continue
            span_text = re.sub(r'\n{3,}', '\n\n', (span.get('text') or '').replace('\r\n', '\n').replace('\r', '\n'))
            parts = clusters(span_text)
            idx = 0
            while idx < len(parts):
                c = parts[idx]
                if c == '\n':
                    tokens.append({'kind': 'newline', 'value': '\n', 'width': 0})
                    idx += 1
                    continue
                if is_emoji_candidate(c):
                    pic = emoji_picture(c, size + 2)
                    if pic:
                        tokens.append({'kind': 'emoji', 'value': c, 'pic': pic, 'width': size + 4})
                        idx += 1
                        continue
                # Group ASCII words/numbers so they wrap cleanly instead of breaking mid-word.
                if len(c) == 1 and ASCII_WORD_RE.match(c):
                    end = idx + 1
                    while end < len(parts) and len(parts[end]) == 1 and ASCII_WORD_RE.match(parts[end]):
                        end += 1
                    word = ''.join(parts[idx:end])
                    word_w = f.getlength(word)
                    if word_w <= max_width * 0.85:
                        tokens.append({'kind': 'text', 'value': word, 'width': word_w})
                        idx = end
                        continue
                    # Very long ASCII run (e.g. URL/hash): split char by char.
                    for ch in word:
                        tokens.append({'kind': 'text', 'value': ch, 'width': f.getlength(ch)})
                    idx = end
                    continue
                tokens.append({'kind': 'text', 'value': c, 'width': f.getlength(c)})
                idx += 1
        return tokens

    def _wrap_tokens(self, tokens, width, size, bold, max_lines=None):
        lines = []
        line = []
        used = 0.0
        for index, token in enumerate(tokens):
            if token['kind'] == 'newline':
                lines.append(line)
                line, used = [], 0.0
                continue
            next_val = tokens[index + 1].get('value') if index + 1 < len(tokens) else None
            next_w = tokens[index + 1]['width'] if next_val and len(next_val) == 1 and next_val in CLOSING_PUNCT else 0.0
            cur_val = token.get('value', '')
            # Keep opening punctuation from stranding alone at the end of a line.
            opening_lookahead = (
                tokens[index + 1]['width']
                if len(cur_val) == 1 and cur_val in OPENING_PUNCT and index + 1 < len(tokens) and tokens[index + 1]['kind'] != 'newline'
                else 0.0
            )
            if used and used + token['width'] + max(next_w, opening_lookahead) > width:
                lines.append(line)
                line, used = [], 0.0
                if cur_val == ' ':
                    continue
            line.append(token)
            used += token['width']
        if line:
            lines.append(line)
        truncated = False
        if max_lines is not None and len(lines) > max_lines:
            lines = lines[:max_lines]
            truncated = True
            f = font(size, bold)
            ellipsis = {'kind': 'text', 'value': '…', 'width': f.getlength('…')}
            last = lines[-1]
            while last and sum(t['width'] for t in last) + ellipsis['width'] > width:
                last.pop()
            last.append(ellipsis)
        return lines, truncated

    def paragraph(self, text, spans=None, size=32, indent=0, color=BODY, bold=False, max_lines=None, gap=14, quote=False):
        if not spans and not (text and text.strip()):
            return
        width = self._content_width(indent, quote)
        tokens = self._tokenize(text or '', spans, size, bold, width)
        lines, _ = self._wrap_tokens(tokens, width, size, bold, max_lines=max_lines)
        line_h = round(size * (1.44 if bold else 1.56))
        for line in lines:
            self.items.append({
                'kind': 'line',
                'tokens': line,
                'size': size,
                'bold': bold,
                'height': line_h if line else round(size * 0.55),
                'indent': indent,
                'color': color,
                'quote': quote,
            })
        if gap > 0:
            self.items.append({'kind': 'gap', 'height': gap, 'indent': indent, 'quote': quote})

    def info_box(self, entries, indent=0, gap=14):
        """Render a structured card box containing [(text, size, color, bold, max_lines), ...]."""
        box_w = self._content_width(indent, False)
        pad_x, pad_y = 24, 18
        inner_w = box_w - pad_x * 2
        rendered_rows = []
        total_h = pad_y * 2
        for entry in entries:
            text, size, color, bold, max_lines = entry
            if not text or not text.strip():
                continue
            tokens = self._tokenize(text, None, size, bold, inner_w)
            lines, _ = self._wrap_tokens(tokens, inner_w, size, bold, max_lines=max_lines)
            line_h = round(size * (1.42 if bold else 1.5))
            rendered_rows.append({'lines': lines, 'size': size, 'color': color, 'bold': bold, 'line_h': line_h})
            total_h += line_h * len(lines) + 6
        if not rendered_rows:
            return
        total_h -= 6
        self.items.append({
            'kind': 'box',
            'rows': rendered_rows,
            'pad_x': pad_x,
            'pad_y': pad_y,
            'box_w': box_w,
            'box_h': total_h,
            'height': total_h + gap,
            'indent': indent,
            'quote': False,
        })

    def draw_image(self, canvas, path, x, y, width, height=None, round_avatar=False, round_top=True, round_bottom=True, fit_crop=False):
        with Image.open(path) as original:
            original.draft('RGB', (max(width * 2, 64), max((height or width) * 2, 64)))
            p = ImageOps.exif_transpose(original)
            has_alpha = 'A' in p.getbands() or 'transparency' in p.info
            p = p.convert('RGBA' if has_alpha else 'RGB')
            if round_avatar:
                p = ImageOps.fit(p, (width, width), method=Image.Resampling.LANCZOS)
                mask = Image.new('L', (width, width), 0)
                ImageDraw.Draw(mask).ellipse((0, 0, width - 1, width - 1), fill=255)
            else:
                if fit_crop and height:
                    p = ImageOps.fit(p, (width, height), method=Image.Resampling.LANCZOS)
                elif height:
                    p = p.resize((width, height), Image.Resampling.LANCZOS)
                mask = _rounded_mask(p.size, 12, round_top=round_top, round_bottom=round_bottom)
            if p.mode == 'RGBA':
                mask = ImageChops.multiply(p.getchannel('A'), mask)
                p = p.convert('RGB')
            canvas.paste(p, (x, y), mask)
            draw = ImageDraw.Draw(canvas)
            if round_avatar:
                draw.ellipse((x, y, x + width - 1, y + width - 1), outline=BORDER, width=1)
            elif round_top and round_bottom:
                draw.rounded_rectangle((x, y, x + p.width - 1, y + p.height - 1), radius=12, outline=BORDER, width=1)

    def _draw_line_tokens(self, canvas, draw, tokens, x, y, item_h, size, color, bold):
        f = font(size, bold)
        baseline = y + (item_h - size) // 2 + f.getmetrics()[0]
        run = ''
        run_x = x
        for token in tokens:
            if token['kind'] == 'text':
                if not run:
                    run_x = x
                run += token['value']
            else:
                if run:
                    draw.text((round(run_x), baseline), run, font=f, fill=color, anchor='ls')
                    run = ''
                if token['kind'] == 'asset':
                    with Image.open(token['path']) as source:
                        p = source.convert('RGBA')
                        p.thumbnail((size + 6, size + 6), Image.Resampling.LANCZOS)
                else:
                    p = token['pic']
                canvas.paste(p, (round(x), round(baseline - size + (size - p.height) / 2)), p)
            x += token['width']
        if run:
            draw.text((round(run_x), baseline), run, font=f, fill=color, anchor='ls')

    def video_document(self, caption_only=False, cover_max_height=760):
        c = self.content
        raw_title = (c.get('title') or '').strip()
        raw_desc = (c.get('description') or '').strip()
        if raw_desc == '-':
            raw_desc = ''
        same_as_title = bool(raw_desc and raw_title and normalize_compare(raw_desc) == normalize_compare(raw_title))
        generic_title = raw_title in ('抖音视频', '小红书视频', '哔哩哔哩视频')

        if caption_only or (same_as_title and len(raw_desc) > 60):
            caption = raw_desc or raw_title or '视频'
            self.paragraph(caption, size=34, color=INK, bold=False, max_lines=8, gap=18)
        else:
            if raw_title and not generic_title:
                self.paragraph(raw_title, size=40, color=INK, bold=True, max_lines=4, gap=18)

        cover = next(
            (block['image'] for block in c.get('blocks', [])
             if block.get('type') == 'image' and block.get('image', {}).get('role') == 'cover'),
            None,
        )
        if cover:
            self.picture(cover, max_height=cover_max_height)

        metadata = []
        seconds = c.get('durationSeconds')
        if isinstance(seconds, (int, float)) and math.isfinite(seconds) and seconds > 0:
            metadata.append('时长 ' + format_duration(seconds))
        part = c.get('part')
        if not caption_only and isinstance(part, int) and part > 1:
            metadata.append(f'P{part}')
        if metadata:
            self.paragraph(' · '.join(metadata), size=24, color=MUTED, max_lines=1, gap=14)

        if not caption_only and raw_desc and not same_as_title:
            self.paragraph(raw_desc, size=30, color=BODY, max_lines=6, gap=14)

    def pages(self):
        pages = [[]]
        used = 0
        for item in self.items:
            if used + item['height'] > self.page_body_limit and pages[-1]:
                pages.append([])
                used = 0
            pages[-1].append(item)
            used += item['height']
        if len(pages) > self.max_pages:
            raise ValueError(self.error_prefix + '_RENDER_LIMIT')
        return pages

    def heading(self):
        return '视频分享'

    def footer_label(self):
        kind = self.content.get('type')
        if kind == 'video':
            return '原视频链接'
        if kind == 'live':
            return '直播间链接'
        if kind == 'game':
            return '游戏链接'
        return '原文链接'

    def footer_right(self):
        return ''

    def author_name(self):
        return ' '.join((self.content.get('author') or '').split())

    def author_subtitle(self):
        return stamp(self.content.get('publishedAt'))

    def has_author_header(self):
        if self.content.get('type') == 'game':
            return False
        return bool(self.author_name() or self.local(self.content.get('authorAvatar')) or self.author_subtitle())

    def _draw_top_stripe(self, draw):
        draw.rectangle((0, 0, CANVAS_WIDTH - 1, 7), fill=self.brand_color)
        for start, end, color in self.accent_segments:
            draw.rectangle((start, 0, min(end, CANVAS_WIDTH - 1), 7), fill=color)

    def _draw_first_page_header(self, canvas, draw):
        self._draw_top_stripe(draw)
        brand_w = label(canvas, self.brand_name, MARGIN_X, 34, self.brand_size, self.brand_color, bold=True)
        heading_x = MARGIN_X + round(brand_w) + 14
        heading_text = self.heading()
        if heading_text:
            dot_w = label(canvas, '·', heading_x, 38, 22, SUBTLE, bold=True)
            label(canvas, heading_text, heading_x + round(dot_w) + 12, 38, 22, MUTED)
        if not self.has_author_header():
            return 98
        avatar = self.local(self.content.get('authorAvatar'))
        if avatar:
            self.draw_image(canvas, avatar, MARGIN_X, 98, 72, round_avatar=True)
        x = (MARGIN_X + 88) if avatar else MARGIN_X
        name = self.author_name() or self.fallback_author
        sub = self.author_subtitle()
        if name and sub:
            label(canvas, name, x, 100, 30, INK, bold=True, max_width=CANVAS_WIDTH - MARGIN_X - x, emoji=True)
            label(canvas, sub, x, 142, 21, MUTED, max_width=CANVAS_WIDTH - MARGIN_X - x)
        elif name:
            label(canvas, name, x, 118 if avatar else 100, 30, INK, bold=True, max_width=CANVAS_WIDTH - MARGIN_X - x, emoji=True)
        elif sub:
            label(canvas, sub, x, 122 if avatar else 104, 22, MUTED, max_width=CANVAS_WIDTH - MARGIN_X - x)
        return 196 if (avatar or (name and sub)) else 156

    def _draw_continuation_header(self, canvas, draw, page_index, total_pages):
        self._draw_top_stripe(draw)
        brand_w = label(canvas, self.brand_name, MARGIN_X, 30, 22, self.brand_color, bold=True)
        page_tag = f'第 {page_index + 1} / {total_pages} 页'
        page_w = label(canvas, page_tag, 0, 31, 20, MUTED, right_x=CANVAS_WIDTH - MARGIN_X)
        parts = [part for part in (self.heading(), self.author_name()) if part]
        if parts:
            left_x = MARGIN_X + round(brand_w) + 12
            available = CANVAS_WIDTH - MARGIN_X - round(page_w) - 24 - left_x
            if available > 60:
                label(canvas, '·  ' + ' · '.join(parts), left_x, 31, 20, MUTED, max_width=available, emoji=True)
        draw.line((MARGIN_X, 74, CANVAS_WIDTH - MARGIN_X, 74), fill=BORDER, width=2)
        return 98

    def render(self):
        pages = self.plan()
        total_pages = len(pages)
        names = []
        for page_index, items in enumerate(pages):
            is_first = page_index == 0
            is_last = page_index == total_pages - 1
            # Trim trailing blank gap before footer for tight vertical balance.
            trimmed = list(items)
            while trimmed and trimmed[-1]['kind'] == 'gap':
                trimmed.pop()
            # Precompute header & footer heights accurately.
            if is_first:
                if not self.has_author_header():
                    header_h = 98
                else:
                    avatar = self.local(self.content.get('authorAvatar'))
                    has_both = bool((self.author_name() or self.fallback_author) and self.author_subtitle())
                    header_h = 196 if (avatar or has_both) else 156
            else:
                header_h = 98
            body_h = sum(item['height'] for item in trimmed)
            footer_top_pad = 20
            footer_h = 114 if is_last else 68
            canvas_h = header_h + body_h + footer_top_pad + footer_h
            canvas = Image.new('RGB', (CANVAS_WIDTH, canvas_h), '#ffffff')
            draw = ImageDraw.Draw(canvas)
            if is_first:
                y = self._draw_first_page_header(canvas, draw)
            else:
                y = self._draw_continuation_header(canvas, draw, page_index, total_pages)

            # First pass for contiguous quote backgrounds so quote boxes are unified rounded panels.
            idx = 0
            cur_y = y
            while idx < len(trimmed):
                if trimmed[idx].get('quote'):
                    start_y = cur_y
                    while idx < len(trimmed) and trimmed[idx].get('quote'):
                        cur_y += trimmed[idx]['height']
                        idx += 1
                    draw.rounded_rectangle((MARGIN_X, start_y, CANVAS_WIDTH - MARGIN_X, cur_y), radius=10, fill=SURFACE)
                    if cur_y - start_y > 36:
                        draw.rounded_rectangle((MARGIN_X + 14, start_y + 16, MARGIN_X + 18, cur_y - 16), radius=2, fill=QUOTE_BAR)
                else:
                    cur_y += trimmed[idx]['height']
                    idx += 1

            # Second pass: draw foreground items.
            for item in trimmed:
                indent = item.get('indent', 0)
                quote = item.get('quote', False)
                x = MARGIN_X + indent
                kind = item['kind']
                if kind == 'line':
                    if item['tokens']:
                        self._draw_line_tokens(
                            canvas, draw, item['tokens'], x, y,
                            item['height'], item['size'], item['color'], item.get('bold', False),
                        )
                elif kind == 'image':
                    target_h = item['height'] - item.get('pad_bottom', 18)
                    box_w = self._content_width(indent, quote)
                    img_x = round(x + (box_w - item['width']) / 2)
                    self.draw_image(
                        canvas, item['path'], img_x, y, item['width'], target_h,
                        round_top=item.get('round_top', True),
                        round_bottom=item.get('round_bottom', True),
                        fit_crop=item.get('fit_crop', False),
                    )
                elif kind == 'box':
                    box_x = x
                    draw.rounded_rectangle(
                        (box_x, y, box_x + item['box_w'], y + item['box_h']),
                        radius=12, fill=SURFACE, outline=BORDER, width=1,
                    )
                    inner_y = y + item['pad_y']
                    for row in item['rows']:
                        for line in row['lines']:
                            if line:
                                self._draw_line_tokens(
                                    canvas, draw, line, box_x + item['pad_x'], inner_y,
                                    row['line_h'], row['size'], row['color'], row['bold'],
                                )
                            inner_y += row['line_h']
                        inner_y += 6
                elif kind == 'divider':
                    draw.line((x, y + item['height'] // 2, MARGIN_X + self._content_width(indent, quote) + indent, y + item['height'] // 2), fill=BORDER, width=2)
                y += item['height']

            y += footer_top_pad
            draw.line((MARGIN_X, y, CANVAS_WIDTH - MARGIN_X, y), fill=BORDER, width=2)
            if is_last:
                label(canvas, self.footer_label(), MARGIN_X, y + 20, 20, MUTED)
                right_note = f'第 {total_pages} / {total_pages} 页' if total_pages > 1 else self.footer_right()
                if right_note:
                    label(canvas, right_note, 0, y + 20, 20, MUTED, right_x=CANVAS_WIDTH - MARGIN_X)
                label(canvas, self.content.get('url', ''), MARGIN_X, y + 54, 22, BLUE, max_width=CONTENT_WIDTH)
            else:
                label(canvas, '续下页', MARGIN_X, y + 22, 20, MUTED)
                label(canvas, f'第 {page_index + 1} / {total_pages} 页', 0, y + 22, 20, MUTED, right_x=CANVAS_WIDTH - MARGIN_X)

            name = f'card-{page_index}.png'
            canvas.save(self.root / name, compress_level=4)
            names.append(name)
        return names


def inspect_image_cli(path, max_pixels, error_prefix):
    with Image.open(path) as im:
        width, height = display_size(im)
        if im.format not in ('JPEG', 'PNG', 'GIF', 'WEBP') or width < 1 or height < 1 or width * height > max_pixels:
            raise ValueError(error_prefix + '_IMAGE_LIMIT')
    with Image.open(path) as im:
        im.verify()
    return {'width': width, 'height': height}


def run_cli(renderer, error_prefix):
    os.umask(0o077)
    if len(sys.argv) < 3:
        raise ValueError(error_prefix + '_RENDER_INVALID')
    command = sys.argv[1]
    if command == 'inspect':
        max_pixels = int(sys.argv[3]) if len(sys.argv) > 3 else Image.MAX_IMAGE_PIXELS
        print(json.dumps(inspect_image_cli(Path(sys.argv[2]), max_pixels, error_prefix)))
    elif command == 'render':
        source = Path(sys.argv[2]).resolve()
        if source.stat().st_size > 1024 * 1024:
            raise ValueError(error_prefix + '_RENDER_LIMIT')
        request = json.loads(source.read_text())
        instance = renderer(request, source.parent)
        files = instance.render()
        print(json.dumps({'files': files, 'truncated': instance.truncated}))
    else:
        raise ValueError(error_prefix + '_RENDER_INVALID')
