const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|[\p{L}\p{N}_]+/gu;
const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const STOP = new Set(['我','你','他','她','它','的','了','是','在','和','也','有','吗','呢','啊','呀','这','那','就','都','还','要','会','去','来','说','看','到','上','下','很','吧','嘛','哦','嗯','哈','the','a','an','is','are','to','and','of','in','on','for','it','be','at','by']);
const LOW_SIGNAL_TERMS = new Set([
  '一个','一下','一点','一起','一直','一样','一般','什么','怎么','这么','那么','为什么','可以','没有','不是','还是','就是','觉得','知道','感觉','其实','真的','确实','好像','应该','可能','因为','所以','但是','不过','然后','如果','虽然','时候','东西','地方','问题','事情','今天','昨天','明天','现在','刚才','之前','之后','以前','以后','最近','已经','正在','直接','开始','继续','出来','进去','过来','过去','起来','下来','自己','大家','我们','你们','他们','她们','这里','那里','这个','那个','这些','那些','有点','有些','很多','非常','特别','比较','大概','应该','估计','算了','好了','行吧','图片','聊天','记录','转发','分享','链接','消息','群聊','群友','助理','回复','引用',
]);

/** Remove chat protocol wrappers (mentions, quotes, media placeholders, JSON cards, URLs) before recall matching. */
export function cleanRecallQuery(text: string): string {
  return text
    .replace(/\[JSON\s+\{[\s\S]*$/gu, ' ')
    .replace(/\[@[^\]]+\]/gu, ' ')
    .replace(/\[引用\s+[^\]]+\]/gu, ' ')
    .replace(/\[(?:图片|表情|动画表情|语音|视频|文件|聊天记录|转发消息|合并转发|(?:哔哩哔哩|小黑盒|抖音|小红书)(?:视频|动态|直播|游戏|帖子|图文)?分享)\]/gu, ' ')
    .replace(/https?:\/\/\S+/giu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

/** Lightweight token estimate for CJK + Latin/JSON payloads (avoids treating UTF-8 bytes as tokens). */
export function estimateMemoryTokens(text: string): number {
  let cjk = 0, other = 0;
  for (const ch of text) {
    if (CJK_CHAR.test(ch)) cjk++;
    else other++;
  }
  return Math.ceil(cjk * 1.5 + other * 0.35);
}

/** FTS receives spaced CJK unigrams/bigrams instead of treating a whole sentence as one word. */
export function memoryTerms(text: string): string[] {
  const terms = new Set<string>();
  for (const run of text.slice(0, 32768).normalize('NFKC').toLowerCase().match(CJK) ?? []) {
    if (!CJK_CHAR.test(run)) { if (!STOP.has(run)) terms.add(run); continue; }
    const chars = [...run];
    for (let i = 0; i < chars.length; i++) {
      if (!STOP.has(chars[i]!)) terms.add(chars[i]!);
      if (i + 1 < chars.length) terms.add(chars[i]! + chars[i + 1]!);
    }
  }
  return [...terms].slice(0, 4000);
}

export function memoryIndexText(text: string): string { return memoryTerms(text).join(' '); }
export function memoryFtsQuery(text: string): string {
  const terms = memoryTerms(text).slice(0, 100);
  // A two-character CJK query should prefer the complete bigram over either character.
  const longer = terms.filter(term => [...term].length > 1);
  const meaningful = longer.filter(term => !LOW_SIGNAL_TERMS.has(term));
  const selected = meaningful.length ? meaningful : longer.length ? longer : terms;
  return selected.map(term => `"${term.replaceAll('"', '""')}"`).join(' OR ');
}

export function memoryRelevance(query: string, content: string): number {
  const normalized = query.normalize('NFKC').toLowerCase().trim();
  if (!normalized) return 0;
  const haystack = content.normalize('NFKC').toLowerCase();
  const docTerms = memoryTerms(haystack);
  const tokens = new Set(docTerms);
  let score = normalized.length >= 2 && haystack.includes(normalized) ? 20 : 0;
  for (const term of memoryTerms(normalized)) {
    if (!tokens.has(term)) continue;
    const len = [...term].length;
    if (len > 1) score += LOW_SIGNAL_TERMS.has(term) ? 0.35 : 3;
    else score += 0.2;
  }
  if (score <= 0) return 0;
  // Length normalization keeps focused facts ahead of long multi-topic narratives.
  const norm = 1 / (1 + Math.max(0, haystack.length - 140) / 360);
  return score * norm;
}
