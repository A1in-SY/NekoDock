import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ContextSnapshot, PromptPreview, PromptPreviewResponse, ReplyDecisionSnapshot } from '../../src/context-inspector-contract';
import { api, errorText } from './api';
import { date, ErrorBox, Icon } from './ui';
import { IncomingImageAttachment } from './shared-content';
import { addedMessageIndexes, decisionLabel, decisionStatuses, filterInspectedMessages, inspectionText, messageSources, requestToolNames, tokenComposition } from './context-inspector-state';
import './context-inspector.css';

const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const number = (value: unknown) => typeof value === 'number' ? value.toLocaleString() : '—';
const milliseconds = (value?: number) => value === undefined ? '—' : `${Math.round(value).toLocaleString()} ms`;
const percentage = (value?: number) => value === undefined ? '—' : `${(value * 100).toFixed(1)}%`;
const tabs = [['overview', '概览'], ['system', 'System Prompt / Skills'], ['memory', '长期记忆'], ['messages', '消息序列'], ['tools', '工具定义']] as const;
type Tab = typeof tabs[number][0];

const permissionLabels: Record<string, string> = {
  allowCommands: '终端命令',
  allowFileWrites: '文件读写',
  taskManagement: '定时任务管理',
  skillManagement: '技能对话管理',
  memoryRead: '长期记忆检索',
  webSearch: '网络搜索',
  reactionEnabled: '消息贴表情',
  stickerEnabled: '自定义表情包',
  stickerCollectEnabled: '聊天收藏表情包',
};

function InspectorDialog({ title, onClose, headerAction, children }: { title: string; onClose: () => void; headerAction?: React.ReactNode; children: React.ReactNode }) {
  const ref = useRef<HTMLElement>(null), titleId = useId(), close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    ref.current?.querySelector<HTMLButtonElement>('button')?.focus();
    const key = (event: KeyboardEvent) => {
      if (document.querySelector('dialog[open]')) return;
      if (event.key === 'Escape') { event.stopImmediatePropagation(); close.current(); return; }
      if (event.key !== 'Tab') return;
      const controls = [...(ref.current?.querySelectorAll<HTMLElement>('button:not(:disabled),input,select,summary,[tabindex="0"]') ?? [])];
      if (!controls.length) return;
      event.stopPropagation();
      if (event.shiftKey && document.activeElement === controls[0]) { event.preventDefault(); controls.at(-1)?.focus(); }
      else if (!event.shiftKey && document.activeElement === controls.at(-1)) { event.preventDefault(); controls[0]?.focus(); }
    };
    document.addEventListener('keydown', key, true);
    return () => { document.removeEventListener('keydown', key, true); previous?.focus(); };
  }, []);
  const dialog = <div className="modal-overlay context-inspector-overlay" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <section className="drawer context-inspector" role="dialog" aria-modal="true" aria-labelledby={titleId} ref={ref}>
      <header className="drawer-header">
        <div>
          <h2 id={titleId}>{title}</h2>
          <p>脱敏后的只读观测 · Token 分布为估算值</p>
        </div>
        <div className="inspector-header-actions">
          {headerAction}
          <button className="icon-btn" onClick={onClose} aria-label="关闭透视器"><Icon name="close" /></button>
        </div>
      </header>
      {children}
    </section>
  </div>;
  return typeof document !== 'undefined' ? createPortal(dialog, document.body) : dialog;
}

async function copyText(value: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(value); return true; } catch { /* Fall through to legacy copy. */ }
  }
  if (typeof document === 'undefined') return false;
  const textarea = document.createElement('textarea');
  textarea.value = value;
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  try { return document.execCommand('copy'); } catch { return false; } finally { textarea.remove(); }
}

function CopyButton({ value }: { value: string }) {
  const [status, setStatus] = useState('复制');
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => { setStatus('复制'); return () => window.clearTimeout(timer.current); }, [value]);
  return <button type="button" className="btn small" onClick={() => {
    void copyText(value).then(ok => {
      setStatus(ok ? '已复制' : '复制失败');
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setStatus('复制'), 2000);
    });
  }}>{status}</button>;
}

export function ContextInspectorButton({ botId, runId, preview = false, label, className = 'btn small' }: { botId: string; runId?: string; preview?: boolean; label?: string; className?: string }) {
  const [open, setOpen] = useState(false);
  return <><button type="button" className={className} onClick={() => setOpen(true)}><Icon name="eye" />{label ?? (preview ? '预览当前 Prompt' : '查看上下文')}</button>
    {open && <ContextInspector key={`${botId}:${runId ?? 'preview'}`} botId={botId} runId={runId} preview={preview} onClose={() => setOpen(false)} />}</>;
}

export function ContextHistoryButton({ botId }: { botId: string }) {
  const [open, setOpen] = useState(false), [selected, setSelected] = useState<string | null>(null);
  const [runs, setRuns] = useState<Array<{ runId: string; operation: string; startedAt: number; requestCount: number; model: string; configRevision: number }>>([]);
  const [loading, setLoading] = useState(false), [error, setError] = useState(''), [retry, setRetry] = useState(0);
  useEffect(() => { setSelected(null); setOpen(false); }, [botId]);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController(); setLoading(true); setError('');
    void api<{ runs: typeof runs }>(`/api/bots/${encodeURIComponent(botId)}/context-runs`, { signal: controller.signal }).then(response => { if (!controller.signal.aborted) setRuns(response.runs); }, failure => { if (!controller.signal.aborted) setError(errorText(failure)); }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [botId, open, retry]);
  const close = () => { setOpen(false); setSelected(null); };
  const labels: Record<string, string> = { run: '聊天回复', scheduled: '定时任务', memory: '记忆整理', compact: '上下文压缩' };
  return <><button type="button" className="btn" onClick={() => setOpen(true)}><Icon name="database" />历史上下文</button>{open && (selected
    ? <ContextInspector botId={botId} runId={selected} preview={false} onBack={() => setSelected(null)} onClose={close} />
    : <InspectorDialog title="历史上下文快照" onClose={close}><div className="context-inspector-body"><p className="inspector-notice">包含会话重置前的保留轮次；按时间、轮次和容量自动淘汰。</p>{error && <ErrorBox error={error} retry={() => setRetry(value => value + 1)} />}{loading ? <p role="status">正在读取历史索引…</p> : !runs.length ? <div className="inspector-empty"><h3>还没有保留的上下文快照</h3><p>Worker 上报模型请求快照后将在这里显示。</p></div> : runs.map(run => <button type="button" className="inspector-history-run" key={run.runId} onClick={() => setSelected(run.runId)}><strong>{labels[run.operation] ?? run.operation} · {date(run.startedAt)}</strong><span>{run.requestCount} 次请求 · {run.model} · 配置 v{run.configRevision}</span><small className="mono">{run.runId}</small></button>)}</div></InspectorDialog>)}</>;
}

function ContextInspector({ botId, runId, preview, onBack, onClose }: { botId: string; runId?: string; preview: boolean; onBack?: () => void; onClose: () => void }) {
  const [snapshots, setSnapshots] = useState<ContextSnapshot[]>([]), [previewResponse, setPreviewResponse] = useState<PromptPreviewResponse | null>(null);
  const [loading, setLoading] = useState(true), [error, setError] = useState(''), [retry, setRetry] = useState(0);
  const [requestIndex, setRequestIndex] = useState(0), [tab, setTab] = useState<Tab>('overview');
  useEffect(() => {
    const controller = new AbortController(); setLoading(true); setError('');
    const path = `/api/bots/${encodeURIComponent(botId)}/${preview ? 'prompt-preview' : `runs/${encodeURIComponent(runId ?? '')}/context`}`;
    void (async () => {
      try {
        if (preview) setPreviewResponse(await api<PromptPreviewResponse>(path, { signal: controller.signal }));
        else { const response = await api<{ snapshots: ContextSnapshot[] }>(path, { signal: controller.signal }); setSnapshots([...response.snapshots].sort((a, b) => a.requestIndex - b.requestIndex)); setRequestIndex(0); }
      } catch (failure) { if (!controller.signal.aborted) setError(errorText(failure)); }
      finally { if (!controller.signal.aborted) setLoading(false); }
    })();
    return () => controller.abort();
  }, [botId, runId, preview, retry]);
  const selected = preview ? previewResponse?.preview : snapshots[requestIndex];
  const request = selected && 'messages' in selected ? selected : null;
  return <InspectorDialog
    title={preview ? '当前生效 Prompt' : '模型请求上下文'}
    headerAction={onBack ? <button type="button" className="btn small" onClick={onBack}>返回列表</button> : undefined}
    onClose={onClose}
  >
    <div className="context-inspector-body">
      {error && <ErrorBox error={error} retry={() => setRetry(value => value + 1)} />}
      {loading ? <p role="status">正在读取透视数据…</p> : !selected ? <div className="inspector-empty"><h3>{preview ? '当前没有完整 Prompt 预览' : '当前轮次无上下文快照'}</h3><p>{preview ? previewResponse?.status === 'stopped' ? '实例已停止，启动后可预览 Worker 的完整生效 Prompt。' : '当前 Worker 尚未提供完整预览，请确认 Worker 已更新并等待配置与快照同步。' : '快照可能已自然过期，或此轮使用的 Worker 尚未支持上下文采集。'}</p>{previewResponse && <p>已生效 v{previewResponse.appliedRevision} / 已保存 v{previewResponse.desiredRevision}</p>}<button type="button" className="btn" onClick={() => setRetry(value => value + 1)}>重新读取</button></div> : <>
        {previewResponse && <div className="inspector-notice" role="status">{previewResponse.status === 'current' ? '当前 Worker 生效版本' : previewResponse.status === 'pending' ? '存在已保存但尚未生效的配置或资源变更，预览以已生效版本为准' : 'Worker 尚未提供当前预览'} · 预览 v{selected.configRevision} / 已生效 v{previewResponse.appliedRevision} / 已保存 v{previewResponse.desiredRevision}{preview && <span> · 静态预览不调用模型、不发送 QQ 消息</span>}</div>}
        {!preview && <label className="inspector-request-select">请求<select aria-label="选择模型请求" value={requestIndex} onChange={event => setRequestIndex(Number(event.target.value))}>{snapshots.map((snapshot, index) => <option value={index} key={snapshot.requestIndex}>Request #{snapshot.requestIndex} · {snapshot.status} · {milliseconds(snapshot.durationMs)}{requestToolNames(snapshot, snapshots[index + 1]).length ? ` · 调用 ${requestToolNames(snapshot, snapshots[index + 1]).join('、')}` : ''}</option>)}</select><span>配置 v{selected.configRevision} · {request?.operation}</span></label>}
        <dl className="inspector-metrics"><div><dt>模型 / API</dt><dd>{selected.model || '未配置'}<small>{selected.api}</small></dd></div><div><dt>思考 / 图片</dt><dd>{selected.thinkingLevel || '默认'} · {selected.supportsImages ? '支持图片' : '纯文本'}</dd></div>{request && <><div><dt>首事件 / 总耗时</dt><dd>{milliseconds(request.firstEventMs)} / {milliseconds(request.durationMs)}</dd></div><div><dt>输入 / 缓存 / 输出</dt><dd>{number(request.inputTokens)} / {number(request.cachedInputTokens)} / {number(request.outputTokens)}<small>缓存命中 {percentage(request.cacheHitRate)} · 总计 {number(request.totalTokens)}</small></dd></div></>}<div><dt>估算占用 / 窗口</dt><dd>{number(selected.estimatedTokens)} / {number(selected.contextWindow)}<small>{percentage(selected.estimatedTokens / Math.max(1, selected.contextWindow))}</small></dd></div></dl>
        {request?.truncated && <p className="inspector-notice">快照超出容量限制，部分较早历史或工具结果已截断；条目保留截断标记。</p>}
        <nav className="inspector-tabs" aria-label="透视器分区">{tabs.filter(([id]) => !preview || id !== 'messages' && id !== 'memory').map(([id, label]) => <button type="button" className={tab === id ? 'active' : ''} aria-pressed={tab === id} key={id} onClick={() => setTab(id)}>{label}</button>)}</nav>
        {tab === 'overview' && <Overview snapshot={selected} />}
        {tab === 'system' && <SystemPrompt snapshot={selected} />}
        {tab === 'memory' && request && <MemoryRecall memory={request.memory} />}
        {tab === 'messages' && request && <Messages botId={botId} snapshot={request} previous={snapshots[requestIndex - 1]} />}
        {tab === 'tools' && <Tools tools={selected.tools} />}
      </>}
    </div>
  </InspectorDialog>;
}

function Overview({ snapshot }: { snapshot: ContextSnapshot | PromptPreview }) {
  const { groups, total } = tokenComposition(snapshot);
  const palette = ['#537c91', '#aa82ac', '#70a69b', '#ccab6b', '#9494bb', '#b7c980', '#99c1d0'];
  const colorFor = (group: { remaining?: boolean }, index: number) => group.remaining ? '#e7ecef' : palette[index % palette.length];
  const memory = 'memory' in snapshot ? snapshot.memory : undefined;
  const loaded = snapshot.skills.filter(skill => skill.loaded);
  return <section className="inspector-panel">
    <h3>Token 构成</h3>
    <div className="inspector-token-bar" aria-label="估算 Token 构成">
      {groups.map((group, index) => <span key={`${group.label}:${index}`} style={{ width: `${group.tokens / total * 100}%`, background: colorFor(group, index) }} title={`${group.label}：${number(group.tokens)} tok`} />)}
    </div>
    <div className="inspector-token-legend">
      {groups.map((group, index) => <span key={`${group.label}:${index}`}><i style={{ background: colorFor(group, index) }} />{group.label}<strong>{number(group.tokens)}</strong></span>)}
    </div>
    <p className="muted">字符估算便于比较分区；实际上游输入 Token 包含模型协议开销。</p>
    <div className="inspector-diagnostics">
      <p>已加载技能：{loaded.length ? loaded.map(skill => skill.name).join('、') : '本次请求前尚未读取技能'}</p>
      {'messages' in snapshot && <p>记忆注入：{Array.isArray(memory?.core) ? memory.core.length : 0} 条核心画像 / {Array.isArray(memory?.detail) ? memory.detail.length : 0} 条按需细节</p>}
      {'permissions' in snapshot && <p>权限：{Object.entries(snapshot.permissions).map(([name, enabled]) => `${permissionLabels[name] ?? name} ${enabled ? '开启' : '关闭'}`).join(' · ')}</p>}
      {'currentSnapshotHash' in snapshot && snapshot.currentSnapshotHash && <p className="mono">技能快照：{snapshot.currentSnapshotHash}</p>}
      {'stickerSnapshotHash' in snapshot && snapshot.stickerSnapshotHash && <p className="mono">表情包快照：{snapshot.stickerSnapshotHash}</p>}
      {'messages' in snapshot && snapshot.contextOccupancy >= .8 && <p className="inspector-notice">上下文已占窗口 {percentage(snapshot.contextOccupancy)}，可结合实例的自动压缩阈值检查。</p>}
    </div>
    {'providerPayload' in snapshot && snapshot.providerPayload !== undefined && <details className="inspector-block"><summary>实际请求体（脱敏后）</summary><CopyButton value={inspectionText(snapshot.providerPayload)} /><pre>{inspectionText(snapshot.providerPayload)}</pre></details>}
  </section>;
}

function SystemPrompt({ snapshot }: { snapshot: ContextSnapshot | PromptPreview }) {
  const [raw, setRaw] = useState(false), [query, setQuery] = useState('');
  const sections = snapshot.sections.filter(section => !query || `${section.label}\n${section.text}`.toLocaleLowerCase().includes(query.toLocaleLowerCase()));
  return <section className="inspector-panel">
    <div className="inspector-controls">
      <label><input type="checkbox" checked={raw} onChange={event => setRaw(event.target.checked)} />完整原文</label>
      <input type="search" aria-label="搜索 System Prompt" placeholder="搜索 Prompt 分区内容" value={query} onChange={event => setQuery(event.target.value)} />
      <CopyButton value={snapshot.systemPrompt} />
    </div>
    {raw ? <pre>{highlight(snapshot.systemPrompt, query)}</pre> : <>
      {!sections.length && <p className="muted">没有匹配的 Prompt 分区。</p>}
      {sections.map((section, index) => <details className="inspector-block" open={query ? true : undefined} key={`${section.id}:${index}`}>
        <summary>{section.label}<small>{number(section.characters)} 字符 · ≈ {number(section.estimatedTokens)} tok</small></summary>
        <pre>{highlight(section.text, query)}</pre>
      </details>)}
    </>}
    <h3>Skills · {snapshot.skills.length}</h3>
    {!snapshot.skills.length && <p className="muted">本次装配未注入技能目录。</p>}
    {snapshot.skills.map(skill => <details className={`inspector-block ${skill.loaded ? 'inspector-loaded' : ''}`} key={skill.name}>
      <summary>{skill.name}<span className="inspector-tag">{skill.loaded ? '本轮已读取' : '目录可用'}</span></summary>
      <p>{skill.description}</p>
      <p className="mono">{skill.filePath}</p>
      {skill.snapshotHash && <p className="mono">快照 {skill.snapshotHash}</p>}
      {skill.loadedFiles?.length ? <pre>{skill.loadedFiles.join('\n')}</pre> : null}
    </details>)}
  </section>;
}

function highlight(text: string, query: string): React.ReactNode {
  if (!query) return text;
  const source = text.toLocaleLowerCase(), search = query.toLocaleLowerCase(), output: React.ReactNode[] = [];
  let from = 0, position = source.indexOf(search), hits = 0;
  while (position >= 0 && hits < 200) {
    output.push(text.slice(from, position), <mark key={position}>{text.slice(position, position + query.length)}</mark>);
    from = position + query.length;
    position = source.indexOf(search, from);
    hits++;
  }
  output.push(text.slice(from));
  return output;
}

function MemoryRecall({ memory }: { memory?: Record<string, unknown> }) {
  if (!memory || memory.enabled === false) return <div className="inspector-empty"><h3>未启用长期记忆召回</h3><p>此类请求未注入长期记忆，或当前 Worker 未提供召回诊断。</p></div>;
  const injectedObj = object(memory.injected);
  const core = Array.isArray(memory.core) ? memory.core : Array.isArray(injectedObj.coreProfiles) ? injectedObj.coreProfiles : [];
  const detail = Array.isArray(memory.detail) ? memory.detail : Array.isArray(injectedObj.items) ? injectedObj.items : [];
  return <section className="inspector-panel">
    <h3>检索与预算</h3>
    <pre>{inspectionText(memory.query) || '无有效召回查询'}</pre>
    <p>预算 {number(memory.estimatedTokens)} / {number(memory.recallTokens)} tok</p>
    <progress aria-label="记忆召回预算占用" max={typeof memory.recallTokens === 'number' ? memory.recallTokens : 1} value={typeof memory.estimatedTokens === 'number' ? memory.estimatedTokens : 0} />
    <p>关键词候选 {number(memory.keywordCandidates)} · 向量候选 {number(memory.semanticCandidates)}{memory.vectorFallback === true ? ' · 向量检索已回退关键词' : ''}</p>
    <p className="muted">近期未压缩上下文已覆盖：跳过 {number(memory.skippedRecentEvents)} 条一次性事件；预算不足未注入 {number(memory.omittedByBudget)} 条。</p>
    <details className="inspector-block"><summary>发言者与被提及参与者</summary><pre>{inspectionText({ speakers: memory.speakers, mentionedParticipants: memory.mentionedParticipants })}</pre></details>
    {[['core', '核心画像', core], ['detail', '按需细节', detail]].map(([key, label, entries]) => <div key={key as string}>
      <h3>{label as string} · {(entries as unknown[]).length}</h3>
      {!(entries as unknown[]).length && <p className="muted">本次未注入此类记忆。</p>}
      {(entries as unknown[]).map((value, index) => {
        const entry = object(value);
        return <article className="inspector-memory-card" key={index}>
          <strong>{inspectionText(entry.subjectName) || inspectionText(entry.subjectUserId) || '会话公共背景'} · {inspectionText(entry.topic)}</strong>
          <p>{inspectionText(entry.content)}</p>
          <small>{inspectionText(entry.scope)} · {inspectionText(entry.kind)}{entry.occurredDate ? ` · ${inspectionText(entry.occurredDate)}` : ''}{entry.validUntil ? ` · 有效至 ${inspectionText(entry.validUntil)}` : ''}{entry.memoryId ? ` · ${inspectionText(entry.memoryId)}` : ''}</small>
        </article>;
      })}
    </div>)}
  </section>;
}

function Messages({ botId, snapshot, previous }: { botId: string; snapshot: ContextSnapshot; previous?: ContextSnapshot }) {
  const [role, setRole] = useState('all'), [query, setQuery] = useState(''), [expanded, setExpanded] = useState(false);
  const messages = filterInspectedMessages(snapshot.messages, role, query), added = useMemo(() => addedMessageIndexes(snapshot.messages, previous?.messages), [snapshot, previous]);
  return <section className="inspector-panel">
    <div className="inspector-controls">
      <select aria-label="筛选消息角色" value={role} onChange={event => setRole(event.target.value)}><option value="all">全部角色</option><option value="user">User</option><option value="assistant">Assistant</option><option value="tool">Tool</option></select>
      <input type="search" aria-label="搜索请求消息" placeholder="搜索消息文本 / 工具名 / 结果" value={query} onChange={event => setQuery(event.target.value)} />
      <button type="button" className="btn small" onClick={() => setExpanded(value => !value)}>{expanded ? '全部折叠' : '全部展开'}</button>
    </div>
    {!messages.length && <p className="muted">没有匹配的消息。</p>}
    {messages.map(message => <details className={`inspector-block inspector-message source-${message.source ?? 'history'} ${previous && added.has(message.index) ? 'inspector-added' : ''}`} key={`${snapshot.requestIndex}:${message.index}`} open={expanded || undefined}>
      <summary>
        <strong>#{message.index} · {message.role}{message.toolName ? ` · ${message.toolName}` : ''}</strong>
        {message.isError && <span className="inspector-tag">工具错误</span>}
        <span>{messageSources[message.source ?? 'history']}</span>
        {message.isNewInput && message.source !== 'new_input' && <span className="inspector-tag">本轮新输入</span>}
        {previous && added.has(message.index) && <span className="inspector-tag">较上次新增</span>}
        <small>≈ {number(message.estimatedTokens)} tok{message.timestamp ? ` · ${date(message.timestamp)}` : ''}</small>
      </summary>
      {message.source === 'temporary_memory' && <p className="inspector-notice">仅本次请求临时注入，不持久化到 Pi 会话。</p>}
      {message.toolCallId && <p className="mono">工具调用 ID：{message.toolCallId}</p>}
      {!!message.replyTargetMessageIds?.length && <p>应答目标：{message.replyTargetMessageIds.join('、')}</p>}
      {message.truncated && <p className="inspector-notice">内容已截断{message.originalLength ? `，原始长度 ${number(message.originalLength)} 字符` : ''}。</p>}
      <MessageImages content={message.content} botId={botId} />
      <CopyButton value={inspectionText(message.content)} />
      <pre>{highlight(inspectionText(message.content), query)}</pre>
    </details>)}
  </section>;
}

function MessageImages({ content, botId }: { content: unknown; botId: string }) {
  const images = Array.isArray(content) ? content.map(object).filter(part => part.type === 'image' || part.type === 'input_image' || part.type === 'image_url') : [];
  if (!images.length) return null;
  return <div className="incoming-image-attachments">{images.map((image, index) => {
    const caption = `${inspectionText(image.mimeType)} · ${number(image.byteLength)} 字节${typeof image.width === 'number' && typeof image.height === 'number' ? ` · ${image.width} × ${image.height}` : ''}`;
    const hasPreview = typeof image.path === 'string' && image.path.startsWith('/');
    return <figure key={index}>
      {hasPreview ? <IncomingImageAttachment botId={botId} image={{ ...image, status: 'ready' }} /> : <div className="inspector-image-placeholder">图片内容已脱敏（无本地预览路径）</div>}
      <figcaption>{caption}</figcaption>
    </figure>;
  })}</div>;
}

function Tools({ tools }: { tools: PromptPreview['tools'] }) {
  return <section className="inspector-panel"><h3>本次实际注册工具 · {tools.length}</h3>{!tools.length && <p className="muted">本次请求未注册工具。</p>}{tools.map(tool => <details className="inspector-block" key={tool.name}><summary><strong className="mono">{tool.name}</strong><span>{tool.description}</span></summary><CopyButton value={inspectionText(tool.parameters)} /><pre>{inspectionText(tool.parameters)}</pre></details>)}</section>;
}

export function JevBadge({ decision, messageId }: { decision: ReplyDecisionSnapshot; messageId: string }) {
  const [open, setOpen] = useState(false);
  const triggered = decision.candidates.some(candidate => candidate.messageId === messageId && candidate.triggered);
  const light = decision.lightReactionMessageId === messageId && !triggered;
  return <><button type="button" className={`inspector-jev-badge ${triggered || light ? 'triggered' : ''}`} onClick={() => setOpen(true)}>{decisionLabel(decision, messageId)}</button>{open && <InspectorDialog title="Jev 群聊回复判定" onClose={() => setOpen(false)}><div className="context-inspector-body"><dl className="inspector-metrics"><div><dt>判定模型</dt><dd>{decision.model}</dd></div><div><dt>阈值</dt><dd>{decision.threshold}{decision.lightReactionThreshold !== undefined ? <small>轻互动下限 {decision.lightReactionThreshold}</small> : null}</dd></div><div><dt>状态 / 耗时</dt><dd>{decisionStatuses[decision.status]} · {milliseconds(decision.durationMs)}</dd></div><div><dt>判定时间 / 配置</dt><dd>{date(decision.startedAt)} · v{decision.configRevision}</dd></div></dl>{decision.errorCode && <p className="inspector-notice">错误码：{decision.errorCode}</p>}<section className="inspector-panel"><h3>候选消息</h3>{decision.candidates.map(candidate => <article className="inspector-memory-card" key={candidate.messageId}><strong>{candidate.messageId} · 分数 {number(candidate.score)} / 阈值 {decision.threshold} · {candidate.triggered ? '触发回复' : decision.lightReactionMessageId === candidate.messageId ? '触发轻互动贴表情' : '未触发'}</strong><p>{candidate.text}</p></article>)}<details className="inspector-block"><summary>脱敏判定输入</summary><CopyButton value={inspectionText(decision.input)} /><pre>{inspectionText(decision.input) || '此判定未发出上游请求。'}</pre></details><p className="muted">判定观测独立保存，不进入 Pi 主会话与长期记忆。</p></section></div></InspectorDialog>}</>;
}
