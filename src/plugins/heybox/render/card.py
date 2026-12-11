"""Render a bounded Heybox game card using the shared card renderer."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'plugin-system' / 'render'))
import nekodock_cards as shared


def _format_money(amount, currency=''):
    text = str(amount).strip()
    if not text:
        return ''
    cur = (currency or '').strip()
    if not cur:
        return text
    if cur in ('¥', '￥', '$', '€', '£'):
        return f'{cur}{text}'
    return f'{cur} {text}'


class Renderer(shared.Renderer):
    error_prefix = 'HEYBOX'
    brand_name = '小黑盒'
    brand_color = '#20242b'
    accent_segments = ((0, 260, '#f3c544'),)

    def __init__(self, request, root):
        super().__init__(request, root)
        self.max_pages = 1

    def heading(self):
        return '游戏分享'

    def footer_right(self):
        observed = shared.stamp(self.content.get('observedAt'))
        return ('更新于 ' + observed) if observed else ''

    def plan(self):
        content = self.content
        if content.get('type') != 'game' or not isinstance(content.get('game'), dict):
            raise ValueError('HEYBOX_RENDER_INVALID')
        game = content['game']

        cover = next(
            (block['image'] for block in content.get('blocks', [])
             if block.get('type') == 'image' and block.get('image', {}).get('role') == 'cover'),
            None,
        )
        if cover and self.local(cover):
            self.picture(cover, fit_size=(shared.CONTENT_WIDTH, 450), pad_bottom=22)

        title = (content.get('title') or '').strip()[:500]
        self.paragraph(title, size=42, color=shared.INK, bold=True, max_lines=3, gap=8)

        name_en = (game.get('nameEnglish') or '').strip()
        if name_en and name_en.casefold() != title.casefold():
            self.paragraph(name_en, size=24, color=shared.MUTED, max_lines=2, gap=14)
        else:
            self.items.append({'kind': 'gap', 'height': 8, 'indent': 0, 'quote': False})

        highlights = []
        platform = (game.get('platformName') or {'pc': 'PC', 'console': '主机', 'mobile': '手机'}.get(game.get('gameType'), '') or '').strip()
        if platform:
            highlights.append(platform)
        score = game.get('score')
        if isinstance(score, dict) and score.get('value') is not None and score.get('scale'):
            score_text = f"{score.get('source') or '小黑盒'}评分 {score['value']:g} / {score['scale']:g}"
            if score.get('count') is not None:
                score_text += f"（{int(score['count']):,} 人评价）"
            highlights.append(score_text)
        if game.get('isFree'):
            highlights.append('免费游玩')
        if highlights:
            self.paragraph('  ·  '.join(highlights), size=27, color=shared.GREEN, bold=True, max_lines=2, gap=18)

        if self.request.get('showPrices', True):
            for price in (game.get('prices') or [])[:4]:
                currency = price.get('currency') or ''
                title_parts = [price.get('label') or '价格']
                if price.get('region'):
                    title_parts.append(price['region'])
                value_parts = [_format_money(price['current'], currency)]
                original = price.get('original')
                if original and str(original).strip() != str(price['current']).strip():
                    value_parts.append('原价 ' + _format_money(original, currency))
                discount = price.get('discountPercent')
                if isinstance(discount, (int, float)) and discount > 0:
                    value_parts.append(f'-{discount:g}%')
                rows = [
                    (' · '.join(title_parts), 23, shared.MUTED, False, 1),
                    ('   '.join(value_parts), 30, shared.INK, True, 2),
                ]
                if price.get('recordedLowest') is not None:
                    rows.append(('史低：' + _format_money(price['recordedLowest'], currency), 23, shared.MUTED, False, 1))
                if price.get('condition'):
                    rows.append((price['condition'], 23, shared.MUTED, False, 3))
                self.info_box(rows, gap=14)

        facts = []
        if game.get('releaseDate'):
            facts.append(f"发行时间：{game['releaseDate']}")
        if game.get('developers'):
            facts.append('开发商：' + '、'.join(game['developers']))
        if game.get('publishers'):
            facts.append('发行商：' + '、'.join(game['publishers']))
        all_platforms = list(dict.fromkeys(p.get('name', '').strip() for p in (game.get('platforms') or []) if p.get('name', '').strip()))
        # Only list all platforms when it adds information beyond the primary platform badge.
        if all_platforms and (len(all_platforms) > 1 or all_platforms[0].casefold() != platform.casefold()):
            facts.append('支持平台：' + ' / '.join(all_platforms))
        if facts:
            self.paragraph('\n'.join(facts), size=24, color=shared.MUTED, max_lines=6, gap=14)

        tags = [str(tag).strip() for tag in (game.get('tags') or []) if isinstance(tag, str) and tag.strip()]
        if tags:
            self.paragraph(' · '.join(tags), size=24, color=shared.GREEN, max_lines=3, gap=16)

        if content.get('description'):
            self.paragraph('简介', size=27, color=shared.INK, bold=True, max_lines=1, gap=8)
            self.paragraph(content['description'], size=26, color=shared.BODY, max_lines=8, gap=12)

        return self.pages()


def main():
    shared.run_cli(Renderer, 'HEYBOX')


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print(type(error).__name__, file=sys.stderr)
        raise SystemExit(1)
