import { useEffect, useMemo, useRef, useState } from "react";
import type {
  ConsoleEvent,
  ConversationUpdate,
  ConversationView,
  PublicBot,
} from "../../src/console/contracts";
import { api, errorText } from "./api";
import { cancellationRequestId, replyCancellationState } from './run-control-state';
import type { RunCancellation } from '../../src/run-control-contract';
import { conversationActivity, conversationDisplay, mergeConversationUpdate, mergeLatestConversation, mergeOlderConversation } from "./conversation-state";
import { compact, date, ErrorBox, fmt, Icon } from "./ui";
import { deliveryLabels, runLabels } from "./tasks-state";
import { IncomingImageAttachment, PluginMediaAttachment, SharedContents } from "./shared-content";
import { ConversationImage } from "./image-preview";
import { reactionBadges } from "./stickers-state";
import { StickerEditor } from "./stickers";
import { nativeIncomingImages } from "./shared-content-state";
import { skillToolSummary } from "./skills-state";
import { ContextHistoryButton, ContextInspectorButton, JevBadge } from "./context-inspector";
import { decisionsByMessage, mergeDecisionRecords } from "./context-inspector-state";
import type { ReplyDecisionSnapshot } from "../../src/context-inspector-contract";
import type { TaskDeliveryStatus, TaskRunStatus } from "../../src/scheduled-contract";

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const text = (value: unknown) => (typeof value === "string" ? value : "");
const count = (value: number | null | undefined) =>
  value == null ? "—" : fmt(value) + " tok";
export function Conversation({ bot }: { bot: PublicBot }) {
  const [decisions, setDecisions] = useState<ReplyDecisionSnapshot[]>([]);
  const [view, setView] = useState<ConversationView | null>(null);
  const [loading, setLoading] = useState(true);
  const [older, setOlder] = useState(false);
  const [error, setError] = useState("");
  const [streamError, setStreamError] = useState("");
  const [reload, setReload] = useState(0);
  const [cancelRequest,setCancelRequest]=useState<{runId:string;time:number}|null>(null);
  const [cancelError,setCancelError]=useState('');
  const [cancelSending,setCancelSending]=useState(false);
  const [now,setNow]=useState(Date.now());
  const cancelFlight=useRef(false);
  const cancelKey=useRef<{runId:string;requestId:string}|null>(null);
  const request = useRef(0);
  const current = useRef<ConversationView | null>(null);
  const olderRequest = useRef<AbortController | null>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const cancellation=replyCancellationState(bot,cancelRequest,now);
  useEffect(()=>{
    if(!cancellation.waiting)return;
    const timer=setInterval(()=>setNow(Date.now()),1000);
    return ()=>clearInterval(timer);
  },[cancellation.waiting]);
  useEffect(()=>{setCancelRequest(null);setCancelError('');cancelKey.current=null;},[bot.id]);
  const cancelReply=async()=>{
    const runId=cancellation.runId;
    if(!runId||cancellation.disabled||cancelFlight.current)return;
    cancelFlight.current=true;setCancelSending(true);setCancelError('');
    if(cancelKey.current?.runId!==runId)cancelKey.current={runId,requestId:cancellationRequestId()};
    try {
      const result=await api<RunCancellation>(`/api/bots/${encodeURIComponent(bot.id)}/runs/${encodeURIComponent(runId)}/cancel`,{
        method:'POST',body:JSON.stringify({requestId:cancelKey.current.requestId}),signal:AbortSignal.timeout(5000),
      });
      if(result.status==='requested'||result.status==='received')setCancelRequest({runId,time:result.createdAt});
    }catch(error){setCancelError(errorText(error));}
    finally{cancelFlight.current=false;setCancelSending(false);setNow(Date.now());}
  };
  useEffect(() => {
    const generation = ++request.current;
    const controller = new AbortController();
    let events: EventSource | null = null;
    let active = true;
    setLoading(true);
    setOlder(false);
    setError("");
    setStreamError("");
    const connect = async () => {
      try {
        const next = await api<ConversationView | null>(
          "/api/bots/" + encodeURIComponent(bot.id) + "/conversation?limit=100",
          { signal: controller.signal },
        );
        if (!active) return;
        current.current = mergeLatestConversation(current.current, next);
        setView(current.current);
        setLoading(false);
        let cursor = next?.cursor ?? 0;
        events = new EventSource(
          "/api/bots/" + encodeURIComponent(bot.id) + "/conversation/stream?after=" + cursor,
        );
        events.addEventListener("conversation", (event) => {
          if (!active) return;
          try {
            const update = JSON.parse((event as MessageEvent<string>).data) as ConversationUpdate;
            if (!Number.isSafeInteger(update.cursor) || update.cursor < 0 || (!update.reset && update.cursor < cursor)) return;
            if (update.view && current.current?.id !== update.view.id) atBottom.current = true;
            cursor = update.cursor;
            current.current = mergeConversationUpdate(current.current, update);
            setView(current.current);
            setStreamError("");
          } catch {
            setStreamError("会话更新无法读取，请重新连接。");
          }
        });
        events.onopen = () => { if (active) setStreamError(""); };
        events.onerror = () => {
          if (active) setStreamError("实时连接已断开，正在重新连接…");
        };
      } catch (error) {
        if (active) { setError(errorText(error)); setLoading(false); }
      }
    };
    void connect();
    return () => {
      active = false;
      if (request.current === generation) ++request.current;
      controller.abort();
      olderRequest.current?.abort();
      olderRequest.current = null;
      events?.close();
    };
  }, [bot.id, reload]);
  useEffect(() => {
    if (atBottom.current && scroll.current)
      scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [view]);
  const loadOlder = async () => {
    const cursor = current.current?.nextBefore;
    if (cursor == null || olderRequest.current) return;
    const generation = request.current;
    const controller = new AbortController();
    olderRequest.current = controller;
    setOlder(true);
    const container = scroll.current,
      previousHeight = container?.scrollHeight || 0;
    try {
      const next = await api<ConversationView | null>(
        "/api/bots/" + encodeURIComponent(bot.id) + "/conversation?before=" + cursor + "&limit=100",
        { signal: controller.signal },
      );
      if (generation !== request.current || controller.signal.aborted) return;
      if (next && next.id === current.current?.id) {
        current.current = mergeOlderConversation(current.current, next);
        setView(current.current);
        atBottom.current = false;
        requestAnimationFrame(() => {
          if (container && generation === request.current)
            container.scrollTop += container.scrollHeight - previousHeight;
        });
      }
    } catch (error) {
      if (generation === request.current && !controller.signal.aborted) setError(errorText(error));
    } finally {
      if (olderRequest.current === controller) olderRequest.current = null;
      if (generation === request.current) setOlder(false);
    }
  };
  useEffect(() => {
    setDecisions([]);
    if (bot.targetType !== 'group') return;
    const controller = new AbortController(); let running = false, initial = true;
    let records: ReplyDecisionSnapshot[] = [];
    const refresh = async () => {
      if (running) return; running = true;
      try {
        const incoming: ReplyDecisionSnapshot[] = []; let before: number | null = null;
        for (let page = 0; page < (initial ? 5 : 1); page++) {
          const result: { decisions: ReplyDecisionSnapshot[]; nextBefore: number | null } = await api(`/api/bots/${encodeURIComponent(bot.id)}/reply-decisions?limit=100${before === null ? '' : `&before=${before}`}`, { signal: controller.signal });
          incoming.push(...result.decisions); before = result.nextBefore;
          if (before === null) break;
        }
        initial = false;
        if (!controller.signal.aborted) { records = mergeDecisionRecords(records, incoming); setDecisions(records); }
      }
      catch { /* Observation availability never interrupts the conversation view. */ }
      finally { running = false; }
    };
    void refresh();
    if (bot.config.replyMode !== 'jev') return () => { controller.abort(); };
    const timer = setInterval(() => { if (!document.hidden) void refresh(); }, 5000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [bot.id, bot.targetType, bot.config.replyMode]);
  const decisionMap = useMemo(() => decisionsByMessage(decisions), [decisions]);
  const display = useMemo(() => conversationDisplay(view), [view]);
  const activity = conversationActivity(view, bot.processing);
  const u = view?.usage;
  const input = u?.input ?? null,
    cached = u?.cached ?? null,
    output = u?.output ?? null;
  const total =
    u?.total ?? (input != null && output != null ? input + output : null);
  const hit =
    input != null && input > 0 && cached != null
      ? Math.round((cached / input) * 100) + "%"
      : "—";
  const uncached =
    input != null && cached != null ? Math.max(input - cached, 0) : null;
  const context = view?.context,
    used = context?.used ?? null,
    window = context?.window ?? bot.config.contextWindow ?? null,
    limit = context?.compactLimit ?? bot.config.compactLimit ?? null;
  const percent =
    used != null && window != null && window > 0
      ? Math.round((used / window) * 100)
      : null;
  useEffect(() => {
    const close = (event: Event) =>
      document
        .querySelectorAll<HTMLDetailsElement>(".usage-popover[open]")
        .forEach((pop) => {
          if (!pop.contains(event.target as Node)) pop.open = false;
        });
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape")
        document
          .querySelectorAll<HTMLDetailsElement>(".usage-popover[open]")
          .forEach((pop) => (pop.open = false));
    };
    document.addEventListener("click", close);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("click", close);
      document.removeEventListener("keydown", escape);
    };
  }, []);
  return (
    <section className="conversation-view">
      <header className="conversation-toolbar">
        <span className="conversation-model">
          <Icon name="spark" />
          <span>{bot.config.model || "未配置模型"}</span>
          <span className="reasoning-label">
            {bot.config.supportsReasoning ? bot.config.reasoning || "default" : ""}
          </span>
        </span>
        <div className="conversation-actions">
          <ContextInspectorButton botId={bot.id} preview className="btn" />
          <ContextHistoryButton botId={bot.id} />
          <button className="btn" disabled={cancelSending||cancellation.disabled} title={cancellation.title} onClick={()=>void cancelReply()}>
            <Icon name="square" />{cancelSending||cancellation.waiting?'正在停止…':'停止当前回复'}
          </button>
          <details className="token-popover usage-popover">
            <summary className="usage-trigger" aria-label="Token 用量">
              <Icon name="database" />
              <span>{compact(total)} tok</span>
              <span className="token-hit-summary">· 缓存命中 {hit}</span>
            </summary>
            <div className="token-popup usage-popup">
              <div className="token-popup-title">
                <span>
                  <Icon name="database" />
                  Token 用量
                </span>
                <strong>{count(total)}</strong>
              </div>
              <dl>
                <div>
                  <dt>缓存命中</dt>
                  <dd>{hit}</dd>
                </div>
                <div>
                  <dt>未缓存输入</dt>
                  <dd>{count(uncached)}</dd>
                </div>
                <div>
                  <dt>缓存读取</dt>
                  <dd>{count(cached)}</dd>
                </div>
                <div>
                  <dt>输出</dt>
                  <dd>{count(output)}</dd>
                </div>
              </dl>
              <p>当前会话累计用量；未上报的数据以 — 显示。</p>
            </div>
          </details>
          <details className="context-popover usage-popover">
            <summary className="usage-trigger" aria-label="上下文用量">
              <svg
                viewBox="0 0 24 24"
                className="context-ring"
                aria-hidden="true"
              >
                <circle
                  cx="12"
                  cy="12"
                  r="9"
                  fill="none"
                  stroke="#e8ece9"
                  strokeWidth="2.5"
                />
                <circle
                  cx="12"
                  cy="12"
                  r="9"
                  fill="none"
                  stroke="#83a28b"
                  strokeWidth="2.5"
                  strokeDasharray={
                    Math.min(percent ?? 0, 100) * 0.5655 + " 56.55"
                  }
                  transform="rotate(-90 12 12)"
                />
              </svg>
              上下文 {percent == null ? "—" : percent + "%"}
            </summary>
            <div className="context-popup usage-popup">
              <strong>上下文用量</strong>
              <div className="context-label">
                <span>{count(used)}</span>
                <span>{percent == null ? "—" : percent + "%"}</span>
              </div>
              <div className="context-bar">
                <span style={{ width: Math.min(percent ?? 0, 100) + "%" }} />
              </div>
              <div className="context-label">
                <span>窗口</span>
                <span>{count(window)}</span>
              </div>
              <div className="context-caption">
                {limit == null
                  ? "自动压缩阈值跟随模型默认。"
                  : `达到 ${fmt(limit)} tokens 时自动压缩。`}
                {used == null && " 当前执行器未提供上下文占用。"}
                {context?.estimated && " 当前占用为估算值。"}
              </div>
            </div>
          </details>
        </div>
      </header>
      {cancellation.message&&<p className="reply-cancel-status" role="status">{cancellation.message}</p>}
      {cancelError&&<ErrorBox error={cancelError} />}
      {(error || streamError) && <ErrorBox error={error || streamError} retry={() => setReload((value) => value + 1)} />}
      <div
        className="conversation-scroll"
        ref={scroll}
        onScroll={() => {
          const el = scroll.current;
          if (el)
            atBottom.current =
              el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        <div className="conversation-stream">
          {view?.nextBefore != null && (
            <div className="history-control">
              <button
                className="btn"
                disabled={older}
                onClick={() => void loadOlder()}
              >
                {older ? "加载中…" : "加载更早消息"}
              </button>
            </div>
          )}
          {loading ? (
            <div className="conversation-empty">
              <p>正在加载当前会话…</p>
            </div>
          ) : !display.length ? (
            <div className="conversation-empty">
              <h2>对话从这里开始</h2>
              <p>等待绑定的 QQ 会话发来第一条消息。</p>
            </div>
          ) : (
            display.map((item) => (
              <EventItem key={item.type === "thinking.updated" ? "thinking:" + (item.runId ?? item.itemId ?? item.seq) : item.seq} event={item} botId={bot.id} stickerPreview={bot.config.stickerPreviewEnabled} decisions={decisionMap} />
            ))
          )}
          {activity && <ActiveExecution kind={activity.kind} startedAt={activity.startedAt} />}
        </div>
      </div>
      <footer className="conversation-footer">
        <span>
          <Icon name="eye" />
          只读会话
        </span>
        <span>
          {view ? "开始于 " + date(view.startedAt) : "等待会话"} · UTC+08:00
        </span>
      </footer>
    </section>
  );
}
function ActiveExecution({ kind, startedAt }: { kind: "run" | "compact"; startedAt: number | null }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 1000); return () => window.clearInterval(timer); }, []);
  const seconds = startedAt === null ? null : Math.max(0, Math.floor((now - startedAt) / 1000));
  return <div className="conversation-tool" role="status"><summary><Icon name="clock" />
    <span>{kind === "compact" ? "正在压缩上下文" : "正在处理"}</span>
    {seconds !== null && <time>已用时 {seconds >= 60 ? Math.floor(seconds / 60) + " 分 " : ""}{seconds % 60} 秒</time>}
  </summary></div>;
}
function EventItem({ event, botId, decisions, stickerPreview = false }: { event: ConsoleEvent; botId: string; stickerPreview?: boolean; decisions?: Map<string, ReplyDecisionSnapshot> }) {
  const p = event.payload;
  const incomingImages = nativeIncomingImages(p.images, p.contents);
  if (event.type === 'context.snapshot') {
    const runId = text(p.inspectionRunId) || event.runId;
    const skills = Array.isArray(p.loadedSkills) ? p.loadedSkills.length : 0;
    return runId ? <div className="conversation-context-entry"><ContextInspectorButton botId={botId} runId={runId} label={`上下文 · ${typeof p.requestCount === 'number' ? p.requestCount : 1} 次请求 · 记忆 ${typeof p.recalledMemoryCount === 'number' ? p.recalledMemoryCount : 0} · 技能 ${skills}`} /></div> : null;
  }
  if (event.type === "schedule.run.updated") {
    const run = object(p.run);
    const events = Array.isArray(p.events) ? p.events as ConsoleEvent[] : [];
    const nested = conversationDisplay({ id: "task", agentSessionId: null, startedAt: event.time, cursor: 0, nextBefore: null, items: events,
      usage: { input: null, cached: null, output: null, total: null }, context: { used: null, window: null, compactLimit: null } });
    return <details className="conversation-tool conversation-scheduled"><summary><Icon name="chevron" className="chevron" /><Icon name="calendar" /><span>{text(p.taskName) || "定时任务"}</span><time>{runLabels[run.status as TaskRunStatus] || "任务执行"}</time></summary><div className="scheduled-conversation-body">{(event.runId || text(run.id)) && !events.some(item => item.type === "script.output") && <ContextInspectorButton botId={botId} runId={event.runId || text(run.id)} />}<p>{deliveryLabels[run.deliveryStatus as TaskDeliveryStatus] || "未发送"}{typeof run.acknowledgedMessages === "number" && run.acknowledgedMessages > 0 ? ` ${run.acknowledgedMessages} 条` : ""}{typeof run.scheduledAt === "number" ? ` · 计划 ${date(run.scheduledAt)}` : ""}</p>{text(run.error) && <p>{text(run.error)}</p>}{nested.map(item => <EventItem key={item.seq} event={item} botId={botId} />)}{events.filter(item => item.type === "script.output").map(item => <pre key={item.seq}>{text(item.payload.text) || text(item.payload.output)}</pre>)}<a href={"#bot/" + encodeURIComponent(botId) + "/tasks"}>查看任务与完整执行记录 <Icon name="arrow" /></a></div></details>;
  }
  if (event.type === "thinking.updated")
    return (
      <details className="conversation-tool conversation-thinking">
        <summary>
          <Icon name="chevron" className="chevron" />
          <Icon name="spark" />
          <span>{p.status === "in_progress" ? "思考中" : "思考过程"}</span>
          {(p.status === "failed"||p.status==='cancelled') && <time>{p.status==='cancelled'?'已停止':'已结束'}</time>}
        </summary>
        <pre>{text(p.text)}{p.truncated === true ? "\n\n（内容已截断）" : ""}</pre>
      </details>
    );
  if (event.type === "message.received" || event.type === "incoming")
    return (
      <article className="conversation-message from-user">
        <div className="conversation-author">
          {text(p.senderName) || text(p.senderId) || "QQ 用户"}
          <time>{date(typeof p.time === "number" ? p.time : event.time)}</time>
          {p.recalled === true && <span className="conversation-recall-label">已撤回</span>}
          {decisions?.get(text(p.messageId)) && <JevBadge decision={decisions.get(text(p.messageId))!} messageId={text(p.messageId)} />}
        </div>
        <div className="conversation-text">
          <QuotePreview value={p.replyPreview} />
          <RecalledBody recalled={p.recalled === true}>
          {text(p.text) || "（非文字消息）"}
          {incomingImages.length > 0 && <div className="incoming-image-attachments">
            {incomingImages.map((image, index) => <IncomingImageAttachment key={text(object(image).attachmentId) || index} image={image} botId={botId} />)}
          </div>}
          {Array.isArray(p.contents) && p.contents.length > 0 && <SharedContents contents={p.contents} botId={botId} images={p.images} />}
          {p.hasSticker === true && <IncomingSticker botId={botId} messageId={text(p.messageId)} automatic={stickerPreview} />}
          </RecalledBody>
          <ReactionBadges value={p.reactions} />
        </div>
      </article>
    );
  if (event.type === "reply.accepted")
    return <AcceptedReply payload={p} botId={botId} />;
  if (event.type === "plugin.message.sent")
    return <article className="conversation-message from-assistant"><div className="conversation-author">{p.pluginId === 'bilibili' ? '哔哩哔哩增强' : '插件回复'}<time>{date(event.time)}</time>{p.recalled === true && <span className="conversation-recall-label">已撤回</span>}</div><div className="conversation-text"><QuotePreview value={p.replyPreview} /><RecalledBody recalled={p.recalled === true}>{text(p.text)}
      {Array.isArray(p.assets) && p.assets.map((asset, index) => { const value = object(asset); return (value.type === 'video' || value.type === 'image') && typeof value.id === 'string'
        ? <PluginMediaAttachment key={value.id} asset={value} botId={botId} />
        : <span key={index}>{text(value.title)}</span>; })}
    </RecalledBody><ReactionBadges value={p.reactions} /></div></article>;
  if (event.type === 'reaction.updated') {
    const labels: Record<string, string> = { started: '正在提交', sent: '已送达', failed: '失败', unconfirmed: '未确认', cancelled: '已取消' };
    return <div className="conversation-tool reaction-status" role="status"><summary><span>{p.action === 'remove' ? '取消贴表情' : '贴表情'} {text(p.emoji) || text(p.emojiId)}</span><span>消息 {text(p.messageId)}</span><time>{labels[text(p.status)] || text(p.status)}</time></summary>{text(p.code) && <p>{text(p.code)}</p>}</div>;
  }
  if(event.type==='run.cancelled')return <div className="conversation-tool" role="status"><summary><Icon name="square" /><span>已由管理员停止本轮回复</span><time>{date(event.time)}</time></summary></div>;
  if (event.type === "run.failed" || event.type === "compact.failed") {
    const detail = text(p.error) || (event.type === "compact.failed"
      ? p.aborted ? "上下文压缩已中止，可在实例日志查看详细信息。" : "上下文压缩未完成，可在实例日志查看详细信息。"
      : text(p.reason) || "本次执行已结束，可在实例日志查看详细信息。");
    return <details className="conversation-tool"><summary><Icon name="chevron" className="chevron" /><Icon name="info" />
      <span>{event.type === "compact.failed" ? "上下文压缩失败" : "本轮处理失败"}</span><time>{date(event.time)}</time>
    </summary><pre>{detail}</pre></details>;
  }
  const tool = text(p.tool) || text(p.toolType) || "工具调用";
  const running = event.type === "tool.started";
  const skillLabel = skillToolSummary(tool, p);
  const description = skillLabel || text(p.command) || text(p.server);
  const duration =
    typeof p.startedAt === "number"
      ? Math.max(0, event.time - p.startedAt)
      : null;
  return (
    <details className="conversation-tool">
      <summary>
        <Icon name="chevron" className="chevron" />
        <Icon
          name={running ? "clock" : p.status === "failed" ? "info" : p.status==='cancelled'?'square':"check"}
        />
        <span className="mono">{tool}</span>
        <span className="tool-description">{description}</span>
        <time>
          {running
            ? "执行中"
            : duration == null
              ? text(p.status)==='cancelled'?'已停止':text(p.status) === "failed"
                ? "失败"
                : "完成"
              : duration < 1000
                ? duration + " ms"
                : (duration / 1000).toFixed(1) + " s"}
        </time>
      </summary>
      <pre>
        {p.command !== undefined
          ? "命令\n" + stringify(p.command) + "\n\n"
          : ""}
        {p.arguments !== undefined
          ? "输入\n" + stringify(p.arguments) + "\n\n"
          : ""}
        {p.result !== undefined
          ? "结果\n" + stringify(p.result)
          : running
            ? "等待工具返回结果…"
            : "未提供详细结果。"}
        {p.exitCode !== undefined ? "\n\n退出码 " + String(p.exitCode) : ""}
      </pre>
    </details>
  );
}
function QuotePreview({ value }: { value: unknown }) {
  const p=object(value);
  if(typeof p.messageId!=='string')return null;
  return <blockquote className="conversation-quote"><span>{text(p.senderName)||'引用消息'}</span><p>{p.recalled===true?'该消息已撤回':text(p.text)||`消息 ${p.messageId}`}</p></blockquote>;
}
function RecalledBody({ recalled, children }: { recalled: boolean; children: React.ReactNode }) {
  return recalled?<details className="conversation-recalled"><summary>该消息已撤回 · 查看原内容</summary><div>{children}</div></details>:<>{children}</>;
}
function AcceptedReply({
  payload,
  botId,
}: {
  payload: Record<string, unknown>;
  botId: string;
}) {
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  const deliveries = (
    Array.isArray(payload.deliveries) ? payload.deliveries : []
  ).map(object);
  let imageIndex = 0;
  const images = deliveries.filter((d) => d.kind === "image" || d.kind === "sticker");
  const unusedVoice = deliveries.filter(
    (d) => d.kind === "voice" && typeof d.logicalMessageIndex !== "number",
  );
  return (
    <>
      {messages.map((value, index) => {
        const message = object(value);
        const attached = deliveries.filter(
          (d) => d.logicalMessageIndex === index,
        );
        const image =
          (message.type === "image" || message.type === "sticker")
            ? attached.find((d) => d.kind === "image" || d.kind === "sticker") || images[imageIndex++]
            : undefined;
        const voices = attached.filter((d) => d.kind === "voice");
        return (
          <article key={index} className="conversation-message from-assistant">
            <div className="conversation-text">
              <QuotePreview value={message.replyPreview} />
              {message.cancelled === true && <span className="conversation-recall-label">已取消发送</span>}
              {message.partiallyRecalled === true && <span className="conversation-recall-label">已撤回 {Number(message.recalledPartCount)} 段</span>}
              <RecalledBody recalled={message.recalled === true}>
              <ReplyBody
                message={
                  image
                    ? { ...message, ...(message.type === 'sticker' ? { name: image.name, description: image.description, tags: image.tags } : {}), url: mediaUrl(botId, image.mediaPath) }
                    : value
                }
                botId={botId}
              />
              {voices.map((voice, i) => (
                <audio
                  key={i}
                  controls
                  src={mediaUrl(botId, voice.mediaPath)}
                />
              ))}
              </RecalledBody>
              <ReactionBadges value={message.reactions} />
            </div>
          </article>
        );
      })}
      {unusedVoice.length > 0 && (
        <div className="reply-audio-attachments">
          {unusedVoice.map((voice, i) => (
            <audio key={i} controls src={mediaUrl(botId, voice.mediaPath)} />
          ))}
        </div>
      )}
    </>
  );
}
function mediaUrl(botId: string, path: unknown) {
  return typeof path === "string"
    ? "/api/bots/" +
        encodeURIComponent(botId) +
        "/media?path=" +
        encodeURIComponent(path)
    : undefined;
}
function stringify(value: unknown) {
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}
function safeMedia(value: unknown) {
  if (typeof value !== "string") return null;
  if (value.startsWith("/api/")) return value;
  return null;
}
function ReplyBody({ message, botId }: { message: unknown; botId: string }) {
  const m = object(message);
  if (typeof message === "string") return <>{message}</>;
  if (m.type === "text") return <>{text(m.text)}</>;
  if (m.type === "message" && Array.isArray(m.segments))
    return (
      <>
        {m.segments.map((s, i) => {
          const segment = object(s);
          return segment.type === "at" ? (
            <span className="mention" key={i}>
              @{text(segment.userId)}
            </span>
          ) : (
            <span key={i}>{text(segment.text)}</span>
          );
        })}
      </>
    );
  if (m.type === 'sticker') {
    const src = safeMedia(m.url) || safeMedia(m.mediaUrl);
    const label = text(m.name) || text(m.stickerId) || '表情包';
    return <div className="conversation-sticker">{src ? <ConversationImage src={src} alt={label} /> : <span>[表情包: {label}]</span>}<small title={text(m.description)}>{label}{Array.isArray(m.tags) && m.tags.length > 0 ? ` · ${m.tags.filter(tag => typeof tag === 'string').join(' / ')}` : ''}</small></div>;
  }
  if (m.type === "image" || m.type === "voice") {
    const src =
      safeMedia(m.url) ||
      safeMedia(m.mediaUrl) ||
      (typeof m.mediaId === "string"
        ? "/api/bots/" +
          encodeURIComponent(botId) +
          "/media/" +
          encodeURIComponent(m.mediaId)
        : null);
    if (src)
      return m.type === "image" ? (
        <ConversationImage src={src} alt="Bot 发送的图片" />
      ) : (
        <>
          <audio controls src={src} />
          {m.text && <p className="voice-transcript">{text(m.text)}</p>}
        </>
      );
    return (
      <div className="attachment-placeholder">
        <Icon name={m.type === "image" ? "document" : "mic"} />
        {m.type === "image" ? "图片" : "语音"}
        <span>
          {text(m.text) || text(m.path).split("/").pop() || "附件记录"}
        </span>
      </div>
    );
  }
  return null;
}

function ReactionBadges({ value }: { value: unknown }) {
  const badges = reactionBadges(value);
  return badges.length ? <div className="reaction-badges" aria-label="消息表情回应">{badges.map(badge => <span key={badge.emojiId} className={'reaction-badge' + (badge.selfReacted ? ' self-reacted' : '')} title={badge.selfReacted ? '包含机器人自己的表情' : '群聊表情回应'}>{badge.emoji} <span>{badge.count}</span></span>)}</div> : null;
}

function IncomingSticker({ botId, messageId, automatic }: { botId: string; messageId: string; automatic: boolean }) {
  const base = `/api/bots/${encodeURIComponent(botId)}/stickers`;
  const preview = `${base}/incoming/${encodeURIComponent(messageId)}/content`;
  const [show, setShow] = useState(automatic), [failed, setFailed] = useState(false), [editing, setEditing] = useState(false);
  const [scope, setScope] = useState<'instance' | 'global'>('instance'), [saved, setSaved] = useState(false);
  return <div className="conversation-sticker">
    {show && !failed ? <ConversationImage src={preview} alt="收到的表情包" onError={() => setFailed(true)} /> : <span>{failed ? '表情包预览不可用' : '[收到表情包]'}</span>}
    <div className="conversation-sticker-actions">{!show && <button className="btn" onClick={() => setShow(true)}>预览表情包</button>}<button className="btn" disabled={failed || saved} onClick={() => setEditing(true)}>{saved ? '已收藏' : '收藏到表情包库'}</button><select aria-label="收藏到哪个图库" value={scope} disabled={saved} onChange={e => setScope(e.target.value as 'instance' | 'global')}><option value="instance">本实例专属</option><option value="global">全局库</option></select></div>
    {editing && <StickerEditor title="收藏入站表情包" initial={{ name: '', description: '', tags: [], group: '', summary: '[动画表情]', enabled: true }} preview={preview} base={base} targetMessageId={messageId} onClose={() => setEditing(false)} onSave={async draft => { await api(`${base}/collect`, { method: 'POST', body: JSON.stringify({ ...draft, targetScope: scope, targetMessageId: messageId }) }); setSaved(true); setEditing(false); }} />}
  </div>;
}
