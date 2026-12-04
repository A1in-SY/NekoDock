import { useCallback, useEffect, useRef, useState } from 'react';
import type { PublicBot } from '../../src/console/contracts';
import type { PublicModelPreset } from '../../src/model-preset-contract';
import { api, errorText, uploadZip } from './api';
import { Empty, ErrorBox, Icon, Notice } from './ui';
import { ConversationImage } from './image-preview';
import { filterStickers, stickerContentUrl, stickerSyncLabel, stickerTags, stickerUploadName } from './stickers-state';
import type { StickerLibraryView, StickerView } from './stickers-state';
import { formatSkillBytes } from './skills-state';
import './stickers.css';

type Notify = (text: string, error?: boolean) => void;
interface StickerDraft { name: string; description: string; tags: string[]; group: string; summary: string; enabled: boolean; content?: string }
const emptyDraft = (): StickerDraft => ({ name: '', description: '', tags: [], group: '', summary: '[动画表情]', enabled: true });
export function GlobalStickers({ notify }: { notify: Notify }) { return <StickerLibrary notify={notify} />; }
export function InstanceStickers({ bot, notify }: { bot: PublicBot; notify: Notify }) { return <StickerLibrary bot={bot} notify={notify} />; }

async function fileContent(file: File): Promise<string> {
  if (file.size > 5 * 1024 * 1024) throw new Error(`${file.name} 超过单张 5 MiB 上限`);
  if (!/\.(png|jpe?g|gif|webp)$/iu.test(file.name)) throw new Error(`${file.name} 不是 PNG、JPEG、GIF 或 WebP 图片`);
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`无法读取 ${file.name}`));
    reader.onload = () => resolve(String(reader.result).split(',')[1]!);
    reader.readAsDataURL(file);
  });
}

function StickerLibrary({ bot, notify }: { bot?: PublicBot; notify: Notify }) {
  const base = bot ? `/api/bots/${encodeURIComponent(bot.id)}/stickers` : '/api/stickers';
  const [all, setAll] = useState<StickerView[] | null>(null);
  const [view, setView] = useState<StickerLibraryView | null>(null);
  const [tab, setTab] = useState<'global' | 'instance'>('global');
  const [query, setQuery] = useState(''), [group, setGroup] = useState(''), [tag, setTag] = useState('');
  const [pending, setPending] = useState(false), [error, setError] = useState('');
  const [editing, setEditing] = useState<{ item?: StickerView; draft: StickerDraft; preview: string } | null>(null);
  const [deleting, setDeleting] = useState<StickerView | null>(null);
  const upload = useRef<HTMLInputElement>(null), zip = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const load = useCallback(async () => {
    try {
      if (bot) { const next = await api<StickerLibraryView>(base); setView(next); }
      else setAll(await api<StickerView[]>(base));
      setError('');
    } catch (err) { setError(errorText(err)); }
  }, [base, bot?.id]);
  useEffect(() => {
    void load();
    const timer = setInterval(() => { if (!document.hidden) void load(); }, 5000);
    return () => clearInterval(timer);
  }, [load]);
  const items = bot ? view?.[tab] ?? [] : all ?? [];
  const shown = filterStickers(items, query, group, tag);
  const groups = [...new Set(items.map(item => item.group).filter((value): value is string => !!value))].sort();
  const tags = [...new Set(items.flatMap(item => item.tags))].sort();
  const binding = !!bot && tab === 'global';
  const act = async (action: () => Promise<unknown>, message: string) => {
    setPending(true);
    try { await action(); await load(); notify(message); } catch (err) { await load(); notify(errorText(err), true); }
    finally { setPending(false); }
  };
  const selectFiles = async (files: FileList | File[] | null) => {
    if (!files?.length || pending) return;
    if (files.length > 100) { notify('一次最多上传 100 张表情包', true); return; }
    setPending(true);
    try {
      if (files.length === 1) {
        const file = files[0]!;
        const content = await fileContent(file);
        setEditing({ draft: { ...emptyDraft(), name: stickerUploadName(file.name), content }, preview: `data:${file.type || 'image/png'};base64,${content}` });
      } else {
        const drafts = await Promise.all(Array.from(files, async file => ({ ...emptyDraft(), name: stickerUploadName(file.name), content: await fileContent(file) })));
        let saved = 0;
        for (const draft of drafts) {
          try { await api(base, { method: 'POST', body: JSON.stringify(draft) }); saved++; }
          catch (err) { throw new Error(`已保存 ${saved} / ${drafts.length} 张；${errorText(err)}`); }
        }
        await load(); notify(`已上传 ${saved} 张表情包，可逐张编辑描述与标签`);
      }
    } catch (err) { await load(); notify(errorText(err), true); }
    finally { setPending(false); if (upload.current) upload.current.value = ''; }
  };
  const bind = (item: StickerView, enabled: boolean) => api(`${base}/bindings/${encodeURIComponent(item.stickerId)}`, { method: 'PUT', body: JSON.stringify({ enabled }) });
  return <div className="stickers-page">
    <div className="page-heading"><div>{!bot && <div className="eyebrow">STICKERS</div>}<h1>{bot ? '实例表情包' : '表情包库'}</h1><p>{bot ? '默认使用已启用的全局表情包，可单独禁用并维护本实例专属图库。' : '管理默认对所有实例可用的表情包、分组和语义标签。'}</p></div>
      <div className="heading-actions"><button className="btn" disabled={pending} onClick={() => void load()}><Icon name="refresh" />刷新</button>
        {!binding && <><a className="btn" href={`${base}/export-zip?ids=${encodeURIComponent(shown.map(item => item.stickerId).join(','))}`} onClick={event => { if (!shown.length || shown.length > 100) { event.preventDefault(); notify('请先筛选 1–100 张表情包再导出', true); } }}><Icon name="download" />导出筛选 .zip</a><button className="btn" disabled={pending} onClick={() => zip.current?.click()}>导入 .zip</button><button className="btn primary" disabled={pending} onClick={() => upload.current?.click()}><Icon name="plus" />上传图片</button></>}
      </div></div>
    {bot && <><div className="detail-tabs" role="tablist" aria-label="表情包来源"><button className={tab === 'global' ? 'active' : ''} role="tab" aria-selected={tab === 'global'} onClick={() => { setTab('global'); setGroup(''); setTag(''); }}>全局表情包</button><button className={tab === 'instance' ? 'active' : ''} role="tab" aria-selected={tab === 'instance'} onClick={() => { setTab('instance'); setGroup(''); setTag(''); }}>本实例专属</button></div>
      {view && <div className="sticker-sync" role="status"><strong>{stickerSyncLabel(view)}</strong><details><summary>快照版本</summary><div>已保存：<code>{view.sync.snapshotHash}</code></div><div>Worker 已应用：<code>{view.sync.appliedHash || '尚未同步'}</code></div></details></div>}
      {!bot.config.stickerEnabled && <Notice>当前实例尚未启用表情包发送，可在「实例配置 → 互动与表情」开启。</Notice>}</>}
    {error && <ErrorBox error={error} retry={() => void load()} />}
    <div className="sticker-filters"><label><span className="sr-only">搜索表情包</span><input value={query} placeholder="搜索名称、描述或标签…" onChange={e => setQuery(e.target.value)} /></label><select aria-label="按分组筛选" value={group} onChange={e => setGroup(e.target.value)}><option value="">全部分组</option>{groups.map(value => <option key={value}>{value}</option>)}</select><select aria-label="按标签筛选" value={tag} onChange={e => setTag(e.target.value)}><option value="">全部标签</option>{tags.map(value => <option key={value}>{value}</option>)}</select>
      {binding && group && <><button className="btn" disabled={pending || !shown.length} onClick={() => void act(() => api(`${base}/bindings`, { method: 'PUT', body: JSON.stringify({ stickerIds: shown.map(item => item.stickerId), enabled: true }) }), `已为此实例启用分组「${group}」`)}>启用此分组</button><button className="btn" disabled={pending || !shown.length} onClick={() => void act(() => api(`${base}/bindings`, { method: 'PUT', body: JSON.stringify({ stickerIds: shown.map(item => item.stickerId), enabled: false }) }), `已为此实例禁用分组「${group}」`)}>禁用此分组</button></>}
    </div>
    <input ref={upload} type="file" className="sticker-hidden" accept=".png,.jpg,.jpeg,.gif,.webp" multiple onChange={e => void selectFiles(e.target.files)} />
    <input ref={zip} type="file" className="sticker-hidden" accept=".zip,application/zip" onChange={e => { const file = e.target.files?.[0]; if (file) void act(async () => { if (file.size > 50 * 1024 * 1024) throw new Error('ZIP 不能超过 50 MiB'); await uploadZip(`${base}/import-zip`, file); }, '表情包已导入'); e.target.value = ''; }} />
    <div className={'sticker-drop-area' + (dragging ? ' dragging' : '')} onDragOver={e => { if (!binding && !pending) { e.preventDefault(); setDragging(true); } }} onDragLeave={() => setDragging(false)} onDrop={e => { e.preventDefault(); setDragging(false); if (!binding) void selectFiles(e.dataTransfer.files); }}>
      {!binding && <p className="sticker-upload-hint">可拖入多张 PNG / JPEG / GIF / WebP，单张上限 5 MiB；支持保留动图。</p>}
      {(bot ? !view : !all) ? <Empty title="正在加载表情包…" /> : !shown.length ? <Empty title={items.length ? '没有匹配的表情包' : '还没有表情包'}><p>{binding ? '到顶层「表情包」上传后，已启用的图片会自动对本实例可用。' : '上传图片后补充描述和标签，帮助模型在合适的语境选用。'}</p></Empty> : <div className="stickers-grid">{shown.map(item => <article className={'panel sticker-card' + (!item.enabled ? ' disabled' : '')} key={item.stickerId}>
        <div className="sticker-card-image"><ConversationImage src={stickerContentUrl(item, bot?.id)} alt={item.name} /></div><div className="sticker-card-body"><div className="sticker-card-title"><strong>{item.name}</strong>{item.isAnimated && <span className="skill-pill">动图</span>}{!item.enabled && <span className="skill-pill">已停用</span>}</div><p>{item.description || '暂无描述'}</p><div className="sticker-tags">{item.group && <span className="sticker-group">{item.group}</span>}{item.tags.map(value => <span key={value}>{value}</span>)}</div><small>{item.width} × {item.height} · {formatSkillBytes(item.sizeBytes)}{!bot && ` · ${item.usedByBots?.length ?? 0} 个实例启用`}</small>
        <div className="sticker-card-actions">{binding ? <label className="sticker-binding" title={!item.enabled ? '已在全局库停用，重新启用全局项后生效' : undefined}><input type="checkbox" disabled={pending || !item.enabled} checked={item.enabled && item.bound === true} onChange={e => void act(() => bind(item, e.target.checked), e.target.checked ? '已为此实例启用表情包' : '已为此实例禁用表情包')} />{item.enabled ? '此实例启用' : '全局已停用'}</label> : <><button className="btn" disabled={pending} onClick={() => setEditing({ item, draft: { name: item.name, description: item.description, tags: item.tags, group: item.group || '', summary: item.summary || '[动画表情]', enabled: item.enabled }, preview: stickerContentUrl(item, bot?.id) })}>编辑</button><button className="btn" disabled={pending} onClick={() => void act(() => api(`${base}/${encodeURIComponent(item.stickerId)}`, { method: 'PUT', body: JSON.stringify({ enabled: !item.enabled, expectedRevision: item.revision }) }), item.enabled ? '已停用' : '已启用')}>{item.enabled ? '停用' : '启用'}</button>{bot && <button className="btn" disabled={pending} onClick={() => void act(() => api(`${base}/${encodeURIComponent(item.stickerId)}/promote`, { method: 'POST', body: '{}' }), '已复制到全局库')}>复制到全局</button>}<button className="btn danger" disabled={pending} onClick={() => setDeleting(item)}>删除</button></>}</div>
        </div></article>)}</div>}
    </div>
    {editing && <StickerEditor title={editing.item ? '编辑表情包' : '上传表情包'} initial={editing.draft} preview={editing.preview} stickerId={editing.item?.stickerId} base={base} onClose={() => setEditing(null)} onSave={async draft => { await api(editing.item ? `${base}/${encodeURIComponent(editing.item.stickerId)}` : base, { method: editing.item ? 'PUT' : 'POST', body: JSON.stringify({ ...draft, ...(editing.item ? { expectedRevision: editing.item.revision } : {}) }) }); setEditing(null); await load(); notify('表情包已保存，等待 Worker 热同步'); }} />}
    {deleting && <div className="modal-overlay"><section className="panel sticker-dialog" role="dialog" aria-modal="true" aria-labelledby="delete-sticker-title"><h2 id="delete-sticker-title">删除表情包「{deleting.name}」？</h2><p>{deleting.usedByBots?.length ? `影响 ${deleting.usedByBots.length} 个已启用实例；这些实例下次热同步后将移除此表情包。` : '删除后，Worker 会在下次热同步时移除该表情包。'}</p><div className="heading-actions"><button className="btn" disabled={pending} onClick={() => setDeleting(null)}>取消</button><button className="btn danger" disabled={pending} onClick={() => void act(async () => { await api(`${base}/${encodeURIComponent(deleting.stickerId)}`, { method: 'DELETE', body: JSON.stringify({ expectedRevision: deleting.revision }) }); setDeleting(null); }, '表情包已删除')}>确认删除</button></div></section></div>}
  </div>;
}

export function StickerEditor({ title, initial, preview, base, stickerId, targetMessageId, onClose, onSave }: { title: string; initial: StickerDraft; preview: string; base: string; stickerId?: string; targetMessageId?: string; onClose: () => void; onSave: (draft: StickerDraft) => Promise<void> }) {
  const [draft, setDraft] = useState(initial), [tagsText, setTagsText] = useState(initial.tags.join('，'));
  const [presets, setPresets] = useState<PublicModelPreset[]>([]), [preset, setPreset] = useState('');
  const [pending, setPending] = useState(false), [error, setError] = useState(''), [tagging, setTagging] = useState(false);
  useEffect(() => { void api<PublicModelPreset[]>('/api/model-presets').then(items => { const available = items.filter(item => item.config.supportsImages); setPresets(available); setPreset(available[0]?.id ?? ''); }).catch(() => {}); }, []);
  const patch = <K extends keyof StickerDraft>(key: K, value: StickerDraft[K]) => setDraft(old => ({ ...old, [key]: value }));
  return <div className="modal-overlay"><section className="panel sticker-dialog sticker-editor" role="dialog" aria-modal="true" aria-labelledby="sticker-editor-title"><header><h2 id="sticker-editor-title">{title}</h2><button className="btn" aria-label="关闭表情包编辑" disabled={pending || tagging} onClick={onClose}><Icon name="close" /></button></header>
    <form onSubmit={event => { event.preventDefault(); setPending(true); setError(''); const tags = stickerTags(tagsText); if (tags.length > 12) { setError('最多填写 12 个标签'); setPending(false); return; } if (tags.some(tag => tag.length > 32)) { setError('单个标签不能超过 32 字符'); setPending(false); return; } void onSave({ ...draft, tags }).catch(err => setError(errorText(err))).finally(() => setPending(false)); }}>
      <div className="sticker-editor-preview"><img src={preview} alt={draft.name || '待保存的表情包'} /></div><div className="form-grid"><label className="form-field full">名称<input required maxLength={64} value={draft.name} onChange={e => patch('name', e.target.value)} /></label><label className="form-field full">描述<textarea maxLength={500} rows={3} value={draft.description} onChange={e => patch('description', e.target.value)} placeholder="画面、文字、情绪及适用语境" /></label><label className="form-field full">标签<input value={tagsText} onChange={e => setTagsText(e.target.value)} placeholder="用逗号分隔，最多 12 个" /></label><label className="form-field">分组<input value={draft.group} maxLength={64} onChange={e => patch('group', e.target.value)} /></label><label className="form-field">QQ 预览摘要<input maxLength={32} value={draft.summary} onChange={e => patch('summary', e.target.value)} /></label></div>
      <div className="sticker-ai"><select aria-label="视觉模型预设" value={preset} disabled={!presets.length || tagging || pending} onChange={e => setPreset(e.target.value)}><option value="">选择视觉模型预设</option>{presets.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select><button className="btn" type="button" disabled={!preset || tagging || pending} title={!presets.length ? '尚未配置支持视觉输入的模型预设' : '手动请求模型生成建议，保存前可编辑'} onClick={() => { setTagging(true); setError(''); void api<{ name: string; description: string; tags: string[] }>(`${base}/ai-tag`, { method: 'POST', body: JSON.stringify({ modelPresetId: preset, ...(stickerId ? { stickerId } : targetMessageId ? { targetMessageId } : { content: draft.content }) }) }).then(suggestion => { setDraft(old => ({ ...old, name: suggestion.name, description: suggestion.description })); setTagsText(suggestion.tags.join('，')); }).catch(err => setError(errorText(err))).finally(() => setTagging(false)); }}><Icon name="spark" />{tagging ? '正在生成建议…' : 'AI 自动生成描述与标签'}</button></div>
      {!presets.length && <small className="field-hint">尚未配置支持视觉输入的模型预设，可直接手工填写。</small>}
      <label className="sticker-binding"><input type="checkbox" checked={draft.enabled} onChange={e => patch('enabled', e.target.checked)} />启用表情包</label>{error && <ErrorBox error={error} />}<footer className="heading-actions"><button className="btn" type="button" disabled={pending || tagging} onClick={onClose}>取消</button><button className="btn primary" disabled={pending || tagging}>{pending ? '保存中…' : '保存表情包'}</button></footer>
    </form></section></div>;
}
