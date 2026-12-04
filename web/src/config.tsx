import { ContextInspectorButton } from "./context-inspector";
import { useEffect, useState } from "react";
import type {
  BotSettings,
  PublicBot,
  SecretField,
} from "../../src/console/contracts";
import { api, errorText } from "./api";
import type { ModelPresetSelection, PublicModelPreset } from "../../src/model-preset-contract";
import { modelSettings } from "../../src/model-preset-contract";
import { ModelFields } from "./model-fields";
import { SecretInput } from "./secret-input";
import { presetConfigPatch, presetStatus } from "./model-preset-state";
import { Icon, Notice } from "./ui";
import { canSelectConnection, canSwitchConnection, instanceSettings } from "./connections-state";
import type { ConnectionView } from "./connections-state";
import { canRunNetworkProbe, describeNetworkProbe, type NetworkProbe } from "./network-probe-state";

type Settings = PublicBot["config"];
type Section =
  | "general"
  | "model"
  | "persona"
  | "search"
  | "voice"
  | "interactions"
  | "network"
  | "memory"
  | "advanced";
const sections: [Section, string, string][] = [
  ["general", "bots", "基本设置"],
  ["model", "spark", "模型与上下文"],
  ["persona", "document", "人格设定"],
  ["search", "globe", "网络搜索"],
  ["voice", "mic", "语音回复"],
  ["interactions", "cat", "互动与表情"],
  ["network", "network", "网络代理"],
  ["memory", "database", "长期记忆"],
  ["advanced", "sliders", "高级设置"],
];
export function Configuration({
  bot,
  connections,
  connectionsError,
  onSaved,
  notify,
}: {
  bot: PublicBot;
  connections: ConnectionView[];
  connectionsError: string;
  onSaved: (bot: PublicBot) => Promise<void>;
  notify: (text: string, error?: boolean) => void;
}) {
  const [section, setSection] = useState<Section>("general");
  const [draft, setDraft] = useState<Settings>({ ...bot.config });
  const [name, setName] = useState(bot.name);
  const [connectionId, setConnectionId] = useState(bot.connectionId);
  const [description, setDescription] = useState(bot.description);
  const [secrets, setSecrets] = useState<
    Partial<Record<SecretField, string | null>>
  >({});
  const [revision, setRevision] = useState(bot.desiredRevision);
  const [saved, setSaved] = useState({
    name: bot.name,
    description: bot.description,
    config: bot.config,
    connectionId: bot.connectionId,
  });
  const [presets, setPresets] = useState<PublicModelPreset[]>([]);
  const [presetsError, setPresetsError] = useState("");
  const [selection, setSelection] = useState<ModelPresetSelection | null | undefined>();
  const [presetName, setPresetName] = useState("");
  const [savingPreset, setSavingPreset] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [probe, setProbe] = useState<NetworkProbe | null>(null);
  const [probeStarting, setProbeStarting] = useState(false);
  const [probeError, setProbeError] = useState("");
  const selectedConnection = connections.find(connection => connection.id === connectionId);
  const connectionAllowed = connectionId === bot.connectionId || Boolean(selectedConnection && canSelectConnection(bot, selectedConnection, connections));
  const presetSource = selection === undefined ? bot.modelPreset : selection;
  const latestPreset = presets.find(item => item.id === presetSource?.id);
  const dirty =
    selection !== undefined ||
    name !== saved.name ||
    connectionId !== saved.connectionId ||
    description !== saved.description ||
    JSON.stringify(draft) !== JSON.stringify(saved.config) ||
    Object.keys(secrets).length > 0;
  const reset = () => {
    setSelection(undefined);
    setDraft({ ...bot.config });
    setName(bot.name);
    setConnectionId(bot.connectionId);
    setDescription(bot.description);
    setSecrets({});
    setRevision(bot.desiredRevision);
    setSaved({
      name: bot.name,
      description: bot.description,
      config: bot.config,
      connectionId: bot.connectionId,
    });
    setError("");
  };
  useEffect(() => {
    if (!dirty) {
      setDraft({ ...bot.config });
      setName(bot.name);
      setConnectionId(bot.connectionId);
      setDescription(bot.description);
      setRevision(bot.desiredRevision);
      setSaved({
        name: bot.name,
        description: bot.description,
        config: bot.config,
        connectionId: bot.connectionId,
      });
    }
  }, [bot.desiredRevision]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  useEffect(() => {
    if (section !== "model") return;
    let active = true;
    const load = () => void api<PublicModelPreset[]>("/api/model-presets").then(items => { if (active) {setPresets(items); setPresetsError("");} }).catch(error => {if (active) setPresetsError(errorText(error));});
    load(); window.addEventListener("focus", load);
    return () => {active = false; window.removeEventListener("focus", load);};
  }, [section]);
  const selectPreset = (id: string) => {
    setSecrets(old => {const next = {...old}; delete next.modelApiKey; return next;});
    if (!id) {setSelection(null); setDraft(old => ({...old, ...modelSettings(bot.config)})); return;}
    const preset = presets.find(item => item.id === id);
    if (preset) {setSelection({id: preset.id, revision: preset.revision}); setDraft(old => ({...old, ...preset.config})); setError("");}
  };
  const saveAsPreset = async () => {
    setSavingPreset(true); setError("");
    try {
      const preset = await api<PublicModelPreset>(`/api/bots/${encodeURIComponent(bot.id)}/model-presets`, {method:"POST", body:JSON.stringify({name:presetName, expectedRevision:revision})});
      setPresets(old => [...old, preset]); setPresetName(""); notify("当前模型配置已保存为预设");
    } catch (error) {setError(errorText(error));} finally {setSavingPreset(false);}
  };
  useEffect(() => {
    if (!probe || probe.status !== "pending") return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const value = await api<NetworkProbe>(
          `/api/bots/${encodeURIComponent(bot.id)}/network-probe?probeId=${encodeURIComponent(probe.id)}`,
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        setProbe(value);
        if (value.status === "pending") timer = setTimeout(() => void poll(), 1000);
      } catch (error) {
        if (!controller.signal.aborted) {
          setProbeError(errorText(error));
          setProbe(null);
        }
      }
    };
    timer = setTimeout(() => void poll(), 500);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [bot.id, probe?.id, probe?.status]);
  const runProbe = async () => {
    if (!canRunNetworkProbe(bot) || probeStarting || probe?.status === "pending") return;
    setProbeStarting(true); setProbeError(""); setProbe(null);
    try {
      setProbe(await api<NetworkProbe>(`/api/bots/${encodeURIComponent(bot.id)}/network-probe`, { method: "POST", body: "{}" }));
    } catch (error) { setProbeError(errorText(error)); }
    finally { setProbeStarting(false); }
  };
  const patch = <K extends keyof Settings>(key: K, value: Settings[K]) => {
    setDraft((old) => ({ ...old, [key]: value }));
    setError("");
  };
  const field = (
    label: string,
    key: keyof Settings,
    hint = "",
    type = "text",
    full = false,
    opts: {
      min?: number;
      max?: number;
      step?: number | 'any';
      readOnly?: boolean;
    } = {},
  ) => (
    <div className={"form-field " + (full ? "full" : "")} key={key}>
      <label htmlFor={"f-" + key}>{label}</label>
      <input
        id={"f-" + key}
        name={key}
        type={type}
        value={draft[key] === undefined ? "" : String(draft[key])}
        {...opts}
        onChange={(e) => {
          const value =
            type === "number" ? Number(e.target.value) : e.target.value;
          patch(key, value as never);
        }}
      />
      {hint && <small className="field-hint">{hint}</small>}
    </div>
  );
  const select = (
    label: string,
    key: keyof Settings,
    options: readonly (string | readonly [string, string])[],
    hint = "",
    full = false,
  ) => (
    <div className={"form-field " + (full ? "full" : "")} key={key}>
      <label htmlFor={"f-" + key}>{label}</label>
      <select
        id={"f-" + key}
        value={String(draft[key])}
        onChange={(e) => patch(key, e.target.value as never)}
      >
        {options.map((o) => {
          const [value, text] = typeof o === "string" ? [o, o] : o;
          return (
            <option value={value} key={value}>
              {text}
            </option>
          );
        })}
      </select>
      {hint && <small className="field-hint">{hint}</small>}
    </div>
  );
  const secret = (label: string, key: SecretField) => (
    <SecretInput
      key={key}
      label={label}
      field={key}
      configured={bot.configuredSecrets[key]}
      value={secrets[key]}
      onChange={(value) =>
        setSecrets((old) => {
          const next = { ...old };
          if (value === undefined) delete next[key];
          else next[key] = value;
          return next;
        })
      }
    />
  );
  const providers = (
    key: "searchProvider" | "ttsProvider",
    options: [string, string, string, string][],
  ) => (
    <div className="provider-options">
      {options.map(([value, title, description, icon]) => (
        <button
          type="button"
          key={value}
          className={
            "provider-option " + (draft[key] === value ? "active" : "")
          }
          onClick={() => patch(key, value as never)}
          aria-pressed={draft[key] === value}
        >
          <span className="provider-title">
            <Icon name={icon} />
            {title}
          </span>
          <small>{description}</small>
          <i className="provider-radio" />
        </button>
      ))}
    </div>
  );
  const toggle = (
    label: string,
    key: "supportsImages" | "supportsReasoning" | "allowCommands" | "allowFileWrites" | "taskCreatorOnly" | "skillCreatorOnly" | "proxyEnabled" | "proxyForTools" | "memoryEnabled" | "memoryDailyEnabled" | "memoryAfterCompaction",
    hint: string,
  ) => (
    <div className="switch-row" key={key}>
      <div className="switch-copy"><strong>{label}</strong><p>{hint}</p></div>
      <label className="toggle">
        <input aria-label={label} type="checkbox" checked={draft[key]} onChange={(e) => patch(key, e.target.checked)} />
        <span className="toggle-track" />
      </label>
    </div>
  );
  const range = (
    label: string,
    key: "replyProbability" | "voiceProbability",
    hint: string,
  ) => (
    <div className="form-field full">
      <label htmlFor={"f-" + key}>{label}</label>
      <div className="range-wrap">
        <input
          type="range"
          id={"f-" + key}
          min={0}
          max={100}
          step={1}
          value={draft[key]}
          onChange={(e) => patch(key, Number(e.target.value))}
        />
        <output className="range-value" htmlFor={"f-" + key}>
          {draft[key]}%
        </output>
      </div>
      <small className="field-hint">{hint}</small>
    </div>
  );
  const save = async () => {
    setPending(true);
    setError("");
    try {
      const config = presetConfigPatch(instanceSettings({ ...draft, ...secrets }), selection);
      const updated = await api<PublicBot>(
        "/api/bots/" + encodeURIComponent(bot.id),
        {
          method: "PUT",
          body: JSON.stringify({
            name: name.trim(),
            description: description.trim(),
            connectionId,
            config,
            expectedRevision: revision,
            ...(selection === undefined ? {} : {modelPreset: selection}),
          }),
        },
      );
      setSelection(undefined);
      setDraft({ ...updated.config });
      setName(updated.name);
      setConnectionId(updated.connectionId);
      setDescription(updated.description);
      setSecrets({});
      setRevision(updated.desiredRevision);
      setSaved({
        name: updated.name,
        description: updated.description,
        config: updated.config,
        connectionId: updated.connectionId,
      });
      await onSaved(updated);
    } catch (error) {
      setError(errorText(error));
      notify(errorText(error), true);
    } finally {
      setPending(false);
    }
  };
  let body;
  switch (section) {
    case "general":
      body = (
        <>
          <h2>基本设置</h2>
          <p className="config-intro">
            设置实例名称和消息策略，查看绑定的固定会话。
          </p>
          <div className="form-grid">
            <div className="form-field">
              <label htmlFor="f-name">实例名称</label>
              <input
                id="f-name"
                value={name}
                maxLength={40}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
            <div className="form-field">
              <label htmlFor="f-description">备注</label>
              <input
                id="f-description"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            </div>
            <div className="form-field">
              <label htmlFor="f-target-type">绑定会话类型</label>
              <input
                id="f-target-type"
                value={bot.targetType === "group" ? "QQ 群聊" : "QQ 私聊"}
                readOnly
                aria-readonly="true"
              />
              <small className="field-hint">
                创建后不可更改；绑定其他会话请新建实例。
              </small>
            </div>
            <div className="form-field">
              <label htmlFor="f-target-id">
                {bot.targetType === "group" ? "QQ 群号" : "对方 QQ 号"}
              </label>
              <input
                id="f-target-id"
                value={bot.targetId}
                readOnly
                aria-readonly="true"
              />
            </div>
            {bot.targetType === "group" && <>
              {select("普通群聊回复策略", "replyMode", [["random", "概率回复"], ["jev", "Jev 判断"]], "被 @ 时正常回复；此策略仅用于空闲时的普通群聊消息。", true)}
              {draft.replyMode === "jev" ? <>
                {field("Jev Base URL", "replyJudgeBaseUrl", "填写 API 根路径，例如 https://api.typesafe.ai/v1；程序追加 /systemone。", "url", true)}
                {field("Jev Model", "replyJudgeModel", "与主聊天模型独立，填写该服务支持的准确模型 ID。")}
                {secret("Jev API Key", "replyJudgeApiKey")}
                {field("回复判断阈值", "replyJudgeThreshold", "模型分值达到阈值即触发；越高越安静。这不是随机回复概率。", "number", false, { min: 0, max: 1, step: "any" })}
                {field("判断超时（秒）", "replyJudgeTimeout", "超时或请求失败时不主动回复；私聊和 @ 不受影响。", "number", false, { min: 0.001, max: 60, step: 0.001 })}
                <div className="form-field full">
                  <label htmlFor="f-replyJudgeInstructions">补充判断说明</label>
                  <textarea id="f-replyJudgeInstructions" value={draft.replyJudgeInstructions} maxLength={16000} rows={4} onChange={event => patch("replyJudgeInstructions", event.target.value)} />
                  <small className="field-hint">可填写机器人称呼、感兴趣的话题和参与聊天的偏好；独立于主会话人格，仅供 Jev 判断是否参与。</small>
                </div>
              </> : range(
                "普通消息回复概率",
                "replyProbability",
                "被 @ 时正常回复；普通非表情包消息按此概率参与。",
              )}
            </>}
          </div>
          <hr className="form-divider" />
          <h3 className="form-subtitle">NapCat 连接</h3>
          <div className="form-grid">
            <div className="form-field full">
              <label htmlFor="f-connection">共享连接</label>
              <select id="f-connection" value={connectionId} disabled={!canSwitchConnection(bot)} onChange={event => setConnectionId(event.target.value)} required>
                <option value="">请选择 NapCat 连接</option>
                {connections.map(connection => <option key={connection.id} value={connection.id} disabled={!canSelectConnection(bot, connection, connections)}>{connection.name}{connection.enabled ? "" : " · 已停用"}{connection.id !== bot.connectionId && !canSelectConnection(bot, connection, connections) ? " · 不可切换" : ""}</option>)}
              </select>
              <small className="field-hint">地址、Token 和连接参数在 <a href="#connections">NapCat 连接</a> 中统一管理。{canSwitchConnection(bot) ? "只能切换到已验证为同一 QQ 账号的启用连接；使用其他 QQ 账号请新建实例。" : "完全停止实例后，才能切换到已验证为同一 QQ 账号的启用连接。"}</small>
              {connectionsError && <span className="field-error">{connectionsError}</span>}
            </div>
          </div>
          <Notice>
            {bot.targetType === "group"
              ? "处理消息期间，普通消息不会触发主动回复；被 @ 时先发送等待提示，再继续排队处理。"
              : "私聊消息正常回复；正在处理时，新消息会排队进入下一轮。"}
          </Notice>
        </>
      );
      break;
    case "model":
      body = (
        <>
          <h2>模型与上下文</h2>
          <p className="config-intro">
            选择模型服务，调整思考深度和会话的上下文容量。
          </p>
          <div className="preset-picker">
            <div className="form-field full"><label htmlFor="model-preset">模型预设</label>
              <select id="model-preset" disabled={pending || !!presetsError} value={selection === undefined ? bot.modelPreset?.id ?? "" : selection?.id ?? ""} onChange={event => selectPreset(event.target.value)}>
                <option value="">自定义配置</option>
                {bot.modelPreset && !presets.some(item => item.id === bot.modelPreset!.id) && <option value={bot.modelPreset.id} disabled>{bot.modelPreset.name} · 已删除</option>}
                {presets.map(preset => <option key={preset.id} value={preset.id}>{preset.name} · v{preset.revision}</option>)}
              </select>
              <small className="field-hint">当前：{presetStatus(bot.modelPreset, presets)}。选择后保存，整套替换模型参数。</small>
              {presetsError && <span className="field-error">{presetsError}</span>}
            </div>
            <a className="btn" href="#model-presets">管理预设</a>
            {latestPreset && latestPreset.revision !== presetSource?.revision && <button className="btn" disabled={pending} onClick={() => selectPreset(latestPreset.id)}>应用新版 v{latestPreset.revision}</button>}
          </div>
          {selection ? <>
            <dl className="connection-facts preset-preview"><div><dt>模型</dt><dd>{draft.model}</dd></div><div><dt>服务地址</dt><dd className="preset-url">{draft.baseUrl}</dd></div><div><dt>API 协议</dt><dd>{draft.modelApi === 'openai-responses' ? 'Responses' : 'Chat Completions'}</dd></div><div><dt>API Key</dt><dd>{presets.find(item => item.id === selection.id)?.keyConfigured ? '使用预设中保存的密钥' : '预设未配置密钥，将清除原密钥'}</dd></div><div><dt>上下文窗口</dt><dd>{draft.contextWindow.toLocaleString()} tokens</dd></div><div><dt>思考等级</dt><dd>{draft.supportsReasoning ? draft.reasoning || 'default' : '不发送'}</dd></div></dl>
            <Notice>保存后使用所选预设的完整配置。需要修改参数时，可先编辑预设，或应用后调整此实例。</Notice>
          </> : <ModelFields value={draft} onChange={(key, value) => {setSelection(null); setDraft(old => ({...old, [key]:value})); setError("");}} secret={secret("API Key", "modelApiKey")} />}
          <hr className="form-divider" />
          <div className="form-field full"><label htmlFor="save-preset-name">将当前配置保存为预设</label><div className="preset-save-row"><input id="save-preset-name" maxLength={80} value={presetName} onChange={event => setPresetName(event.target.value)} placeholder="预设名称" disabled={savingPreset || pending} /><button className="btn" disabled={dirty || savingPreset || pending || !presetName.trim()} onClick={() => void saveAsPreset()}>{savingPreset ? '保存中…' : '保存为预设'}</button></div><small className="field-hint">{dirty ? '先保存实例更改，再将完整配置保存为预设。' : '包含当前已保存的 API Key，保存后所有实例均可选用。'}</small></div>
          <Notice>
            每个实例维护独立会话。模型与人格配置在当前轮结束后应用；需要空会话时使用 /new。
          </Notice>
        </>
      );
      break;
    case "memory":
      body = <>
        <h2>长期记忆</h2><p className="config-intro">独立的后台整理器保存事实、偏好和经历，主会话按需读取。</p>
        {toggle("启用长期记忆", "memoryEnabled", "关闭后停止整理和召回，已有记忆继续保留。")}
        {draft.memoryEnabled && <>
          {toggle("每日定时整理", "memoryDailyEnabled", "每天按选定时区整理新增聊天；停机错过后合并补跑。")}
          {draft.memoryDailyEnabled && <div className="form-grid">{field("每日时间", "memoryDailyTime", "24 小时制。", "time")}{field("调度时区", "memoryTimezone", "IANA 时区，例如 Asia/Shanghai。")}</div>}
          {toggle("会话压缩后整理", "memoryAfterCompaction", "主会话成功压缩后异步整理，不增加主会话忙碌时间。")}
          <div className="form-grid">{field("召回预算 · tokens", "memoryRecallTokens", "自动注入核心画像与最多 8 条相关细节记忆的估算 Token 上限，空间不足时自动缩减。", "number", false, {min:1,max:16000,step:1})}</div>
          <hr className="form-divider"/><h3 className="form-subtitle">整理模型</h3><div className="form-grid">
            {field("模型 ID", "memoryModel", "留空复用当前对话模型；整理使用独立提示词、工具和运行上下文。", "text", true)}
            {field("API Base URL", "memoryBaseUrl", "留空复用当前对话服务地址，协议沿用实例选择。", "url", true)}
            {select("整理思考等级", "memoryReasoning", [["", "默认（复用对话模型时沿用其设置）"], ["none", "none · 关闭"], ["minimal", "minimal"], ["low", "low"], ["medium", "medium"], ["high", "high"], ["xhigh", "xhigh"], ["max", "max"]], "适度思考有助于筛选高价值记忆并避免重复建条。")}
            {secret("整理 API Key", "memoryApiKey")}
          </div><Notice>未单独填写密钥时复用对话模型密钥。后台整理不发送 QQ 消息，也不占用主会话的处理状态。</Notice>
          <hr className="form-divider"/><h3 className="form-subtitle">语义检索</h3><div className="form-grid">
            {select("Embedding 服务商", "memoryEmbeddingProvider", [["none","关闭 · 使用中文关键词检索"],["openai-compatible","OpenAI-compatible"]], "只启用一种语义检索服务。", true)}
            {draft.memoryEmbeddingProvider !== "none" && <>{field("Embedding Base URL", "memoryEmbeddingBaseUrl", "服务需提供 embeddings 接口。", "url", true)}{field("Embedding 模型", "memoryEmbeddingModel", "选择支持聊天语言的模型。", "text", true)}{secret("Embedding API Key", "memoryEmbeddingApiKey")}</>}
          </div>
        </>}
        <Notice>普通聊天中的“记住”“更正”“忘记”会在下一次整理时更新长期记忆。管理与查看来源请进入实例的“记忆”页面。</Notice>
      </>;
      break;
    case "persona":
      body = (
        <>
          <h2>人格设定</h2>
          <p className="config-intro">
            写下它是谁、怎么说话，以及你希望它记住的相处方式。
          </p>
          <div className="persona-toolbar">
            <span>
              <Icon name="document" /> 自定义人格
            </span>
            <ContextInspectorButton botId={bot.id} preview />
          </div>
          <div className="form-field">
            <label className="hidden" htmlFor="f-persona">
              人格内容
            </label>
            <textarea
              id="f-persona"
              className="persona-editor"
              spellCheck={false}
              value={draft.persona}
              onChange={(e) => patch("persona", e.target.value)}
            />
            <small className="field-hint">
              人格作用于当前实例。无需指定文件名或挂载路径。
            </small>
          </div>
          <Notice>
            人格与基础运行指令一起构成会话的行为约束。保持自然聊天，优先回应眼前的话题。
          </Notice>
        </>
      );
      break;
    case "search":
      body = (
        <>
          <h2>网络搜索</h2>
          <p className="config-intro">
            需要查资料时，让它使用你选择的搜索服务。
          </p>
          {providers("searchProvider", [
            ["none", "关闭", "不启用网络搜索", "globe"],
            ["tavily", "Tavily", "为模型提供搜索与网页读取", "search"],
            ["deepseek", "DeepSeek", "使用 DeepSeek 搜索与网页读取 API", "search"],
          ])}
          {draft.searchProvider !== "none" ? (
            <div className="form-grid">
              {draft.searchProvider === "tavily" ? (
                <>
                  {secret("Tavily API Key", "tavilyApiKey")}
                  {field(
                    "服务地址",
                    "searchBaseUrl",
                    "默认 https://api.tavily.com，也可填写自定义代理地址。",
                    "url",
                    true,
                  )}
                  {select("搜索深度", "searchDepth", [
                    ["basic", "Basic · 标准"],
                    ["advanced", "Advanced · 深入"],
                  ])}
                </>
              ) : (
                <>
                  {secret("DeepSeek 搜索 API Key", "deepseekSearchApiKey")}
                  {field(
                    "服务地址",
                    "deepseekSearchBaseUrl",
                    "默认 https://api.deepseek.com，自动追加 /v1/tools/search 或 /v1/tools/fetch。",
                    "url",
                    true,
                  )}
                </>
              )}
              {field(
                "最多返回来源数",
                "searchResults",
                "范围 1–20。",
                "number",
                false,
                { min: 1, max: 20 },
              )}
              {field(
                "请求超时 · 秒",
                "searchTimeout",
                "超时后返回问题，不持续重复尝试。",
                "number",
                false,
                { min: 1, max: 300 },
              )}
            </div>
          ) : (
            <Notice>搜索已关闭。Bot 会根据已有知识和当前对话回答。</Notice>
          )}
        </>
      );
      break;
    case "interactions":
      body = <>
        <h2>互动与表情</h2>
        <p className="config-intro">用消息贴表情和表情包表达自然的情绪。</p>
        {bot.targetType === 'group' && <>
          <div className="switch-row"><div className="switch-copy"><strong>允许消息贴表情</strong><p>模型可对当前群聊的有效消息添加或取消自己的表情。</p></div><label className="toggle"><input aria-label="允许消息贴表情" type="checkbox" checked={draft.reactionEnabled} onChange={e => patch('reactionEnabled', e.target.checked)} /><span className="toggle-track" /></label></div>
          {draft.reactionEnabled && <>
            <div className="form-grid">{field('单轮贴表情上限', 'reactionMaxPerRun', '范围 1–10，默认 3。', 'number', false, { min: 1, max: 10 })}</div>
            {draft.replyMode === 'jev' && <><div className="switch-row"><div className="switch-copy"><strong>启用 Jev 轻互动贴表情</strong><p>分值未达到回复阈值时，可只贴一个表情。</p></div><label className="toggle"><input aria-label="启用 Jev 轻互动贴表情" type="checkbox" checked={draft.reactionJevEnabled} onChange={e => patch('reactionJevEnabled', e.target.checked)} /><span className="toggle-track" /></label></div>
              {draft.reactionJevEnabled && <div className="form-grid">{field('轻互动触发下限', 'reactionThreshold', `须小于主回复阈值 ${draft.replyJudgeThreshold}。`, 'number', false, { min: 0, max: Math.max(0, draft.replyJudgeThreshold - .001), step: .01 })}{field('轻互动冷却 · 秒', 'reactionCooldownSeconds', '默认 60 秒。', 'number', false, { min: 1 })}</div>}</>}
          </>}
        </>}
        <div className="switch-row"><div className="switch-copy"><strong>启用自定义表情包</strong><p>模型可检索并发送已绑定的全局表情包和本实例专属表情包。</p></div><label className="toggle"><input aria-label="启用自定义表情包" type="checkbox" checked={draft.stickerEnabled} onChange={e => patch('stickerEnabled', e.target.checked)} /><span className="toggle-track" /></label></div>
        {draft.stickerEnabled && <>
          <div className="form-grid">{field('单轮最多发送表情包数', 'stickerMaxPerRun', '范围 1–5，默认 1。', 'number', false, { min: 1, max: 5 })}</div>
          <div className="switch-row"><div className="switch-copy"><strong>允许在聊天中收藏表情包</strong><p>收到明确请求后，将引用的表情包收藏到本实例专属库。</p></div><label className="toggle"><input aria-label="允许在聊天中收藏表情包" type="checkbox" checked={draft.stickerCollectEnabled} onChange={e => patch('stickerCollectEnabled', e.target.checked)} /><span className="toggle-track" /></label></div>
          {draft.stickerCollectEnabled && bot.targetType === 'group' && <div className="switch-row"><div className="switch-copy"><strong>仅群主或管理员可在聊天中收藏</strong><p>开启后，群聊中仅群主或管理员可通过引用消息收藏表情包；关闭后所有群成员均可收藏。</p></div><label className="toggle"><input aria-label="仅群主或管理员可在聊天中收藏" type="checkbox" checked={draft.stickerCreatorOnly} onChange={e => patch('stickerCreatorOnly', e.target.checked)} /><span className="toggle-track" /></label></div>}
        </>}
        <div className="switch-row"><div className="switch-copy"><strong>会话展示入站表情包预览</strong><p>在会话页查看群聊或私聊收到的表情包，并可一键收藏。</p></div><label className="toggle"><input aria-label="会话展示入站表情包预览" type="checkbox" checked={draft.stickerPreviewEnabled} onChange={e => patch('stickerPreviewEnabled', e.target.checked)} /><span className="toggle-track" /></label></div>
        <a className="btn" href={`#bot/${encodeURIComponent(bot.id)}/stickers`}>管理实例表情包<Icon name="arrow" /></a>
      </>;
      break;
    case "voice":
      body = (
        <>
          <h2>语音回复</h2>
          <p className="config-intro">
            选择一个声音，让文字偶尔变成一句自然的语音。
          </p>
          <div
            className="switch-row"
            style={{ paddingTop: 0, marginBottom: 10 }}
          >
            <div className="switch-copy">
              <strong>开启语音回复</strong>
              <p>关闭时只发送文字；供应商设置会保留。</p>
            </div>
            <label className="toggle">
              <input
                aria-label="开启语音回复"
                type="checkbox"
                checked={draft.voiceEnabled}
                onChange={(e) => patch("voiceEnabled", e.target.checked)}
              />
              <span className="toggle-track" />
            </label>
          </div>
          {draft.voiceEnabled && (
            <div className="form-grid" style={{ marginBottom: 23 }}>
              {range(
                "语音回复概率",
                "voiceProbability",
                "仅开启语音回复时生效；没有选中语音的回复仍发送文字。",
              )}
            </div>
          )}
          <span className="field-label">语音供应商</span>
          {providers("ttsProvider", [
            ["none", "不使用", "暂不选择语音服务", "mute"],
            ["edge-tts", "Edge TTS", "免费云端 · 无需 API Key", "mic"],
            ["mimo", "小米 MiMo", "预制音色 · 支持朗读风格", "spark"],
          ])}
          {draft.ttsProvider === "mimo" ? (
            <div className="form-grid">
              {secret("MiMo API Key", "mimoApiKey")}
              {field(
                "服务地址",
                "ttsBaseUrl",
                "默认 https://api.xiaomimimo.com/v1",
                "url",
                true,
              )}
              {select("音色", "ttsVoice", [
                "mimo_default",
                "冰糖",
                "茉莉",
                "苏打",
                "白桦",
                "Mia",
                "Chloe",
                "Milo",
                "Dean",
              ])}
              {field("语音模型", "ttsModel", "当前支持 mimo-v2.5-tts。")}
              <div className="form-field full">
                <label htmlFor="f-ttsStyle">朗读风格</label>
                <textarea
                  id="f-ttsStyle"
                  rows={4}
                  maxLength={4000}
                  value={draft.ttsStyle}
                  onChange={(e) => patch("ttsStyle", e.target.value)}
                  placeholder="描述语气、节奏和情绪…"
                />
                <small className="field-hint">
                  只影响朗读，不修改人格。留空则使用音色默认风格。
                </small>
              </div>
            </div>
          ) : draft.ttsProvider === "edge-tts" ? (
            <div className="form-grid">
              {field(
                "音色",
                "edgeVoice",
                "例如 zh-CN-XiaoxiaoNeural；支持 Edge TTS 音色名称。",
                "text",
                true,
              )}
              {field("语速", "edgeRate", "例如 +10% 或 -5%。")}
              {field("音调", "edgePitch", "例如 +5Hz。")}
              {field("音量", "edgeVolume", "例如 +0%。")}
            </div>
          ) : (
            <Notice>选中 Edge TTS 或小米 MiMo 后，即可配置声音。</Notice>
          )}
          {draft.ttsProvider !== "none" && (
            <>
              <div className="form-grid voice-limits">
                {field(
                  "语音合成超时 · 秒",
                  "ttsTimeout",
                  "超过此时间后回退文字。",
                  "number",
                  false,
                  { min: 1 },
                )}
                {field(
                  "语音文本上限 · 字",
                  "ttsMaxChars",
                  "更长的回复使用文字。",
                  "number",
                  false,
                  { min: 1 },
                )}
                {field(
                  "音频大小上限 · MiB",
                  "ttsMaxMiB",
                  "限制合成音频大小，单条语音最多 16 MiB。",
                  "number",
                  false,
                  { min: 1, max: 16 },
                )}
              </div>
              <Notice>
                {draft.voiceEnabled
                  ? "语音以 QQ 原生语音消息发送；合成失败时自动回退到文字。"
                  : "当前语音回复已关闭。这里的设置会保留，开启后才会生效。"}
              </Notice>
            </>
          )}
        </>
      );
      break;
    case "network":
      body = (
        <>
          <h2>网络代理</h2>
          <p className="config-intro">为当前实例的模型、搜索、语音和图片下载设置 HTTP(S) 代理。</p>
          {toggle("启用网络代理", "proxyEnabled", "关闭后使用直连；已填写的代理设置会保留。")}
          {draft.proxyEnabled && <>
            <div className="form-grid">
              {field("代理地址", "proxyUrl", "例如 http://host.docker.internal:7890。地址从 Worker 容器内解析，宿主机端口须允许容器访问。", "url", true)}
              {secret("代理用户名", "proxyUsername")}
              {secret("代理密码", "proxyPassword")}
              <div className="form-field full">
                <label htmlFor="f-proxyNoProxy">绕过代理</label>
                <textarea id="f-proxyNoProxy" rows={5} value={draft.proxyNoProxy.replace(/,/g, "\n")} onChange={event => patch("proxyNoProxy", event.target.value)} spellCheck={false} />
                <small className="field-hint">每行填写一个主机、域名或 IP，可附端口。例如 localhost、.example.com、192.0.2.1:8080；命中时直接连接。</small>
              </div>
            </div>
            {toggle("命令与脚本继承代理", "proxyForTools", "为终端命令和定时脚本提供代理环境变量。第三方库需支持环境变量；Playwright 浏览器须显式设置代理。")}
            <Notice>支持 HTTP 和 HTTPS 代理，HTTPS 网站可经 HTTP 代理的 CONNECT 通道访问。代理失败时不自动改为直连。Console 与 NapCat 的连接独立运行。</Notice>
          </>}
          <hr className="form-divider" />
          <h3 className="form-subtitle">连通性检测</h3>
          <p className="config-intro">由当前 Worker 检测已生效的配置版本 {bot.appliedRevision}。检测不使用未保存的更改，也不生成模型回复或发送 QQ 消息。</p>
          <button type="button" className="btn" disabled={!canRunNetworkProbe(bot) || probeStarting || probe?.status === "pending"} onClick={() => void runProbe()}>
            <Icon name="activity" />{probeStarting || probe?.status === "pending" ? "正在检测…" : "检测当前生效配置"}
          </button>
          {!canRunNetworkProbe(bot) && <p className="field-hint">启动实例后可检测。</p>}
          {probe && <p className={probe.result?.ok ? "field-hint" : probe.status === "pending" ? "field-hint" : "field-error"} role="status">{describeNetworkProbe(probe, bot.appliedRevision)}</p>}
          {probeError && <p className="field-error" role="alert">{probeError}</p>}
          <p className="field-hint">连通性正常仅表示已收到目标的 HTTP 响应，不代表模型鉴权、生成效果或大请求传输正常。</p>
        </>
      );
      break;
    case "advanced":
      body = (
        <>
          <h2>高级设置</h2>
          <p className="config-intro">
            调整消息批次、超时与资源边界。大部分场景保留默认即可。
          </p>
          <h3 className="form-subtitle">工具权限</h3>
          {toggle("允许写入文件", "allowFileWrites", "允许模型通过文件工具修改当前实例的工作目录。")}
          {toggle("允许终端命令", "allowCommands", "允许以 node 用户权限运行容器内命令；命令可访问该用户有权限的文件。")}
          {toggle("仅定时任务创建者可编辑", "taskCreatorOnly", "开启后，仅创建者可通过聊天修改、暂停、恢复或删除任务；控制台管理不受影响。")}
          {toggle("仅技能创建者可编辑", "skillCreatorOnly", "开启后，仅创建者可通过聊天修改、启停或删除自己创建的实例技能；控制台及全局技能不受聊天修改影响。")}
          <hr className="form-divider" />
          <div className="form-grid">
            {field(
              "每批最多消息条数",
              "batchSize",
              "一轮交给模型的新增消息上限，不会等待攒够，也不是上下文长度。",
              "number",
              false,
              { min: 1, max: 1000 },
            )}
            {field(
              "文字回复每段最多字数",
              "replyMaxChars",
              "较长回复会拆分发送，范围 1–10000。",
              "number",
              false,
              { min: 1, max: 10000 },
            )}
            {field(
              "模型执行超时 · 秒",
              "modelTimeout",
              "一轮任务允许的最长执行时间。",
              "number",
              false,
              { min: 1 },
            )}
            {field(
              "控制队列退避间隔 · 秒",
              "retrySeconds",
              "指令确认或存储清理错误后的等待时间；不重试模型或普通回复。",
              "number",
              false,
              { min: 1 },
            )}
            {field(
              "图片大小上限 · MiB",
              "imageMaxMiB",
              "限制接收和发送的图片大小，单张图片最多 16 MiB。",
              "number",
              false,
              { min: 1, max: 16 },
            )}
            {field(
              "图片下载超时 · 秒",
              "imageTimeout",
              "单次图片下载及当前批次等待图片准备的时间上限。",
              "number",
              false,
              { min: 1 },
            )}
            {field(
              "图片缓存保留 · 天",
              "imageCacheDays",
              "Worker 本地图片的保留期限；压缩上下文和 /new 不会立即删除图片。",
              "number",
              false,
              { min: 1, step: 1 },
            )}
            {field(
              "图片缓存容量 · MiB",
              "imageCacheMaxMiB",
              "当前实例的 Worker 图片缓存上限；清理时保护尚未消费及正在使用的图片。",
              "number",
              false,
              { min: 1, step: 1 },
            )}
            {field(
              "图片中转保留 · 小时",
              "imageTransitHours",
              "Console 等待 Worker 保存图片的最长时间，Worker 离线时仍及时下载原图。",
              "number",
              false,
              { min: 1, step: 1 },
            )}
            {field(
              "图片中转容量 · MiB",
              "imageTransitMaxMiB",
              "当前实例在 Console 的中转缓存上限；Worker 确认落盘后释放快照。",
              "number",
              false,
              { min: 1, step: 1 },
            )}
          </div>
        </>
      );
      break;
  }
  return (
    <div className="config-layout">
      <aside className="panel config-nav">
        {sections.map(([id, icon, title]) => (
          <button
            key={id}
            className={section === id ? "active" : ""}
            onClick={() => setSection(id)}
          >
            <Icon name={icon} />
            {title}
          </button>
        ))}
        <div className="config-nav-hint">
          配置集中在这里管理，
          <br />
          无需编辑环境文件。
        </div>
      </aside>
      <div>
        <div
          className={
            "revision-state " +
            (bot.appliedRevision === bot.desiredRevision ? "applied" : "")
          }
        >
          <Icon
            name={
              bot.appliedRevision === bot.desiredRevision ? "check" : "clock"
            }
          />
          <span>
            {bot.appliedRevision === bot.desiredRevision
              ? `版本 ${bot.desiredRevision} 已生效`
              : `版本 ${bot.desiredRevision} 已保存，等待生效 · 当前版本 ${bot.appliedRevision}`}
          </span>
          {revision !== bot.desiredRevision && dirty && (
            <strong>配置已在其他位置更新，保存前请放弃更改后重新编辑。</strong>
          )}
        </div>
        <section className="panel config-panel">{body}</section>
        {error && (
          <div className="field-error config-error" role="alert">
            {error}
          </div>
        )}
        <div className="config-savebar">
          <div className={"save-state " + (dirty ? "dirty" : "")}>
            <Icon name={dirty ? "info" : "check"} />
            {pending
              ? "正在保存…"
              : dirty
                ? "有未保存的更改"
                : "所有更改已保存"}
          </div>
          <div>
            <button
              className="btn"
              disabled={!dirty || pending}
              onClick={reset}
            >
              放弃更改
            </button>
            <button
              className="btn primary"
              disabled={!dirty || pending || !connectionId || !connectionAllowed || revision !== bot.desiredRevision}
              onClick={() => void save()}
            >
              <Icon name="check" />
              {selection ? "保存并切换" : "保存配置"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
