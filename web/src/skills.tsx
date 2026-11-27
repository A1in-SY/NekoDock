import { useCallback, useEffect, useRef, useState } from 'react';
import type { PublicBot } from '../../src/console/contracts';
import type { BotSkillsView, SkillDetail, SkillFile, SkillSummary } from '../../src/skill-contract';
import { api, errorText, uploadZip } from './api';
import { date, Empty, ErrorBox, Icon, Notice } from './ui';
import { formatSkillBytes, hasScriptPermissionWarning, newSkillTemplate, skillOriginLabel, skillSyncSummary } from './skills-state';
import './skills.css';

interface EditableSkillFile {
  path: string;
  encoding?: 'utf8' | 'base64';
  content: string;
  size?: number;
}

export function GlobalSkills({ notify }: { notify: (text: string, error?: boolean) => void }) {
  const [skills, setSkills] = useState<SkillSummary[] | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<SkillDetail | null>(null);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [editing, setEditing] = useState<{ mode: 'new' } | { mode: 'edit'; detail: SkillDetail } | null>(null);
  const [deleting, setDeleting] = useState<SkillSummary | null>(null);
  const zipInputRef = useRef<HTMLInputElement>(null);
  const replaceZipTarget = useRef<SkillDetail | null>(null);

  const loadList = useCallback(async () => {
    try {
      const items = await api<SkillSummary[]>('/api/skills');
      setSkills(items);
      setSelectedId(prev => (prev && items.some(s => s.id === prev) ? prev : items[0]?.id ?? null));
      setError('');
    } catch (err) {
      setError(errorText(err));
    }
  }, []);

  const loadDetail = useCallback(async (id: string | null) => {
    if (!id) {
      setDetail(null);
      return;
    }
    try {
      setDetail(await api<SkillDetail>(`/api/skills/${encodeURIComponent(id)}`));
    } catch (err) {
      notify(errorText(err), true);
    }
  }, [notify]);

  useEffect(() => { void loadList(); }, [loadList]);
  useEffect(() => { void loadDetail(selectedId); }, [selectedId, loadDetail]);

  const handleZipSelect = async (file: File | undefined) => {
    if (!file) return;
    setPending(true);
    try {
      const target = replaceZipTarget.current;
      replaceZipTarget.current = null;
      const path = target
        ? `/api/skills/import-zip?skillId=${encodeURIComponent(target.id)}&expectedRevision=${target.revision}`
        : '/api/skills/import-zip';
      const saved = await uploadZip<SkillDetail>(path, file);
      await loadList();
      setSelectedId(saved.id);
      setDetail(saved);
      notify(target ? `已覆盖更新技能「${saved.name}」` : `已导入技能「${saved.name}」`);
    } catch (err) {
      notify(errorText(err), true);
    } finally {
      setPending(false);
      if (zipInputRef.current) zipInputRef.current.value = '';
    }
  };

  const handleRollback = async (targetRev: number) => {
    if (!detail) return;
    setPending(true);
    try {
      const updated = await api<SkillDetail>(`/api/skills/${encodeURIComponent(detail.id)}/rollback`, {
        method: 'POST',
        body: JSON.stringify({ expectedRevision: detail.revision, targetRevision: targetRev }),
      });
      setDetail(updated);
      await loadList();
      notify(`已回滚并发布新版本 v${updated.revision}`);
    } catch (err) {
      notify(errorText(err), true);
    } finally {
      setPending(false);
    }
  };

  const handleDelete = async () => {
    if (!deleting) return;
    setPending(true);
    try {
      await api(`/api/skills/${encodeURIComponent(deleting.id)}`, {
        method: 'DELETE',
        body: JSON.stringify({ expectedRevision: deleting.revision }),
      });
      setDeleting(null);
      await loadList();
      notify('全局技能已删除');
    } catch (err) {
      notify(errorText(err), true);
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="skills-page">
      <div className="page-heading">
        <div>
          <div className="eyebrow">SKILLS</div>
          <h1>技能库</h1>
          <p>管理全局共享的 Agent Skills（支持 SKILL.md 与 scripts / references / assets 压缩包）。</p>
        </div>
        <div className="heading-actions">
          <button className="btn" onClick={() => void loadList()} disabled={pending}><Icon name="refresh" />刷新</button>
          <button className="btn" disabled={pending} onClick={() => { replaceZipTarget.current = null; zipInputRef.current?.click(); }}>
            <Icon name="download" />上传 .zip
          </button>
          <button className="btn primary" disabled={pending} onClick={() => setEditing({ mode: 'new' })}>
            <Icon name="plus" />新建技能
          </button>
        </div>
      </div>

      <input
        ref={zipInputRef}
        className="skill-hidden-input"
        type="file"
        accept=".zip,application/zip"
        onChange={e => void handleZipSelect(e.target.files?.[0])}
      />

      {error && <ErrorBox error={error} retry={() => void loadList()} />}
      <Notice>全局技能按实例勾选启用后自动热同步，无需重启容器；对话中不允许修改或删除全局技能。</Notice>

      {skills === null ? (
        <Empty title="正在加载技能库…" />
      ) : skills.length === 0 ? (
        <Empty title="还没有全局技能">
          <p>可以在线新建 SKILL.md，或上传标准技能目录压缩包（.zip）。</p>
        </Empty>
      ) : (
        <div className="skills-layout">
          <nav className="panel skills-list" aria-label="全局技能列表">
            {skills.map(skill => (
              <button
                key={skill.id}
                type="button"
                className={'skill-list-item ' + (selectedId === skill.id ? 'selected' : '')}
                onClick={() => setSelectedId(skill.id)}
              >
                <div className="skill-list-head">
                  <strong>{skill.name}</strong>
                  <div className="skill-badges">
                    {skill.hasScripts && <span className="skill-pill warn-pill">含脚本</span>}
                    <span className="skill-pill">v{skill.revision}</span>
                  </div>
                </div>
                <span className="skill-list-desc">{skill.description}</span>
                <div className="skill-list-meta">
                  <span>{skill.fileCount} 个文件 · {formatSkillBytes(skill.totalBytes)}</span>
                  <span>{(skill.usedByBotIds?.length ?? 0)} 个实例启用</span>
                </div>
              </button>
            ))}
          </nav>

          {detail && (
            <SkillDetailPanel
              detail={detail}
              pending={pending}
              onEdit={() => setEditing({ mode: 'edit', detail })}
              onUploadReplace={() => { replaceZipTarget.current = detail; zipInputRef.current?.click(); }}
              onRollback={handleRollback}
              onDelete={() => setDeleting(detail)}
            />
          )}
        </div>
      )}

      {editing && (
        <SkillEditorDrawer
          title={editing.mode === 'new' ? '新建全局技能' : `编辑技能 · ${editing.detail.name}`}
          initialFiles={editing.mode === 'new' ? newSkillTemplate() : editing.detail.files.map(f => ({ path: f.path, encoding: f.encoding, content: f.content ?? '', size: f.size }))}
          onClose={() => setEditing(null)}
          onSave={async files => {
            if (editing.mode === 'new') {
              const created = await api<SkillDetail>('/api/skills', { method: 'POST', body: JSON.stringify({ files }) });
              await loadList();
              setSelectedId(created.id);
              setDetail(created);
              notify(`已创建技能「${created.name}」`);
            } else {
              const updated = await api<SkillDetail>(`/api/skills/${encodeURIComponent(editing.detail.id)}`, {
                method: 'PUT',
                body: JSON.stringify({ expectedRevision: editing.detail.revision, files }),
              });
              setDetail(updated);
              await loadList();
              notify(`已保存技能「${updated.name}」v${updated.revision}`);
            }
            setEditing(null);
          }}
        />
      )}

      {deleting && (
        <div className="modal-overlay">
          <section className="panel connection-delete" role="dialog" aria-modal="true">
            <h2>删除技能 {deleting.name}？</h2>
            <p>删除后，所有已绑定该技能的实例将在下次热同步后自动移除此技能。</p>
            <div>
              <button className="btn" disabled={pending} onClick={() => setDeleting(null)}>取消</button>
              <button className="btn danger" disabled={pending} onClick={() => void handleDelete()}>
                {pending ? '删除中…' : '删除技能'}
              </button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}

export function InstanceSkills({ bot, notify }: { bot: PublicBot; notify: (text: string, error?: boolean) => void }) {
  const [view, setView] = useState<BotSkillsView | null>(null);
  const [inspecting, setInspecting] = useState<SkillDetail | null>(null);
  const [editing, setEditing] = useState<{ mode: 'new' } | { mode: 'edit'; detail: SkillDetail } | null>(null);
  const [deleting, setDeleting] = useState<SkillSummary | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const zipInputRef = useRef<HTMLInputElement>(null);
  const replaceZipTarget = useRef<SkillSummary | null>(null);
  const generation = useRef(0);

  const load = useCallback(async () => {
    const ver = ++generation.current;
    try {
      const result = await api<BotSkillsView>(`/api/bots/${encodeURIComponent(bot.id)}/skills`);
      if (ver === generation.current) {
        setView(result);
        setError('');
      }
    } catch (err) {
      if (ver === generation.current) setError(errorText(err));
    }
  }, [bot.id]);

  useEffect(() => {
    void load();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stream = new EventSource('/api/stream');
    stream.addEventListener('change', event => {
      try {
        const body = JSON.parse((event as MessageEvent).data) as { botIds?: string[] };
        if (Array.isArray(body.botIds) && body.botIds.length > 0 && !body.botIds.includes(bot.id)) return;
      } catch {
        return;
      }
      clearTimeout(timer);
      timer = setTimeout(() => void load(), 200);
    });
    stream.onopen = () => void load();
    return () => {
      generation.current++;
      clearTimeout(timer);
      stream.close();
    };
  }, [bot.id, load]);

  const toggleGlobal = async (skillId: string, enabled: boolean) => {
    setPending(true);
    try {
      const updated = await api<BotSkillsView>(`/api/bots/${encodeURIComponent(bot.id)}/skills/bindings/${encodeURIComponent(skillId)}`, {
        method: 'PUT',
        body: JSON.stringify({ enabled }),
      });
      setView(updated);
      notify(enabled ? '已启用全局技能，等待热同步生效' : '已停用全局技能');
    } catch (err) {
      notify(errorText(err), true);
    } finally {
      setPending(false);
    }
  };

  const toggleInstance = async (skill: SkillSummary) => {
    setPending(true);
    try {
      await api<SkillDetail>(`/api/bots/${encodeURIComponent(bot.id)}/skills/${encodeURIComponent(skill.id)}`, {
        method: 'PUT',
        body: JSON.stringify({ expectedRevision: skill.revision, enabled: !skill.enabled }),
      });
      await load();
      notify(skill.enabled ? '已停用实例技能' : '已启用实例技能');
    } catch (err) {
      notify(errorText(err), true);
    } finally {
      setPending(false);
    }
  };

  const inspectSkill = async (skill: SkillSummary) => {
    setPending(true);
    try {
      const url = skill.scope === 'global'
        ? `/api/skills/${encodeURIComponent(skill.id)}`
        : `/api/bots/${encodeURIComponent(bot.id)}/skills/${encodeURIComponent(skill.id)}`;
      setInspecting(await api<SkillDetail>(url));
    } catch (err) {
      notify(errorText(err), true);
    } finally {
      setPending(false);
    }
  };

  const openEditInstance = async (skill: SkillSummary) => {
    setPending(true);
    try {
      const d = await api<SkillDetail>(`/api/bots/${encodeURIComponent(bot.id)}/skills/${encodeURIComponent(skill.id)}`);
      setEditing({ mode: 'edit', detail: d });
    } catch (err) {
      notify(errorText(err), true);
    } finally {
      setPending(false);
    }
  };

  const promote = async (skill: SkillSummary) => {
    setPending(true);
    try {
      const promoted = await api<SkillDetail>(`/api/bots/${encodeURIComponent(bot.id)}/skills/${encodeURIComponent(skill.id)}/promote`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      await load();
      notify(`已复制「${promoted.name}」到全局技能库`);
    } catch (err) {
      notify(errorText(err), true);
    } finally {
      setPending(false);
    }
  };

  const handleZipSelect = async (file: File | undefined) => {
    if (!file) return;
    setPending(true);
    try {
      const target = replaceZipTarget.current;
      replaceZipTarget.current = null;
      const path = target
        ? `/api/bots/${encodeURIComponent(bot.id)}/skills/import-zip?skillId=${encodeURIComponent(target.id)}&expectedRevision=${target.revision}`
        : `/api/bots/${encodeURIComponent(bot.id)}/skills/import-zip`;
      const saved = await uploadZip<SkillDetail>(path, file);
      await load();
      notify(target ? `已更新实例技能「${saved.name}」` : `已导入实例技能「${saved.name}」`);
    } catch (err) {
      notify(errorText(err), true);
    } finally {
      setPending(false);
      if (zipInputRef.current) zipInputRef.current.value = '';
    }
  };

  const removeInstance = async () => {
    if (!deleting) return;
    setPending(true);
    try {
      await api(`/api/bots/${encodeURIComponent(bot.id)}/skills/${encodeURIComponent(deleting.id)}`, {
        method: 'DELETE',
        body: JSON.stringify({ expectedRevision: deleting.revision }),
      });
      setDeleting(null);
      if (inspecting?.id === deleting.id) setInspecting(null);
      await load();
      notify('实例技能已删除');
    } catch (err) {
      notify(errorText(err), true);
    } finally {
      setPending(false);
    }
  };

  const syncInfo = view ? skillSyncSummary(view) : null;

  return (
    <div className="skills-page">
      <div className="section-heading">
        <div>
          <h2>实例技能</h2>
          <p className="muted">启用全局技能或管理当前实例专属技能；对话创建和更新的技能会自动热同步生效。</p>
        </div>
        <div className="heading-actions">
          <button className="btn" onClick={() => void load()} disabled={pending}><Icon name="refresh" />刷新</button>
          <button className="btn" disabled={pending} onClick={() => { replaceZipTarget.current = null; zipInputRef.current?.click(); }}>
            <Icon name="download" />上传 .zip
          </button>
          <button className="btn primary" disabled={pending} onClick={() => setEditing({ mode: 'new' })}>
            <Icon name="plus" />新建实例技能
          </button>
        </div>
      </div>

      <input
        ref={zipInputRef}
        className="skill-hidden-input"
        type="file"
        accept=".zip,application/zip"
        onChange={e => void handleZipSelect(e.target.files?.[0])}
      />

      {error && <ErrorBox error={error} retry={() => void load()} />}
      {view && syncInfo && (
        <div className="panel skill-sync-bar">
          <div className="skill-badges">
            <span className={'skill-pill ' + (syncInfo.healthy ? '' : 'warn-pill')}>{syncInfo.label}</span>
            <span className="skill-pill muted-pill">{view.skillCreatorOnly ? '仅创建者可在聊天中编辑' : '群内成员均可在聊天中编辑实例技能'}</span>
          </div>
          {view.sync.updatedAt && <span className="muted" style={{ fontSize: 11 }}>上次同步 {date(view.sync.updatedAt)}</span>}
        </div>
      )}

      {view && hasScriptPermissionWarning(view) && (
        <Notice>当前已启用包含脚本的技能，但实例未开启「允许终端命令」，模型只能读取文档而无法执行脚本。</Notice>
      )}

      {view && (
        <>
          <section className="panel skill-section">
            <div className="skill-section-head">
              <h3>实例专属技能 <span className="number-pill">{view.instanceSkills.length}</span></h3>
            </div>
            {view.instanceSkills.length === 0 ? (
              <p className="muted" style={{ margin: 0, fontSize: 12 }}>暂无实例技能。你可以在此新建，或直接在聊天里让助手编写并保存技能。</p>
            ) : (
              <div>
                {view.instanceSkills.map(skill => (
                  <div className="skill-row" key={skill.id}>
                    <div className="skill-row-main">
                      <div className="skill-row-title">
                        <strong>{skill.name}</strong>
                        <span className="skill-pill">v{skill.revision}</span>
                        <span className="skill-pill muted-pill">{skillOriginLabel(skill)}</span>
                        {skill.hasScripts && <span className="skill-pill warn-pill">含脚本</span>}
                        {!skill.enabled && <span className="skill-pill muted-pill">已停用</span>}
                      </div>
                      <div className="skill-row-desc">{skill.description}</div>
                      <div className="skill-list-meta">
                        <span>{skill.fileCount} 个文件 · {formatSkillBytes(skill.totalBytes)}</span>
                        <span>更新于 {date(skill.updatedAt)}</span>
                      </div>
                    </div>
                    <div className="skill-row-controls">
                      <label className="toggle" title={skill.enabled ? '停用技能' : '启用技能'}>
                        <input
                          type="checkbox"
                          aria-label={`启用${skill.name}`}
                          checked={skill.enabled}
                          disabled={pending}
                          onChange={() => void toggleInstance(skill)}
                        />
                        <span className="toggle-track" />
                      </label>
                      <button className="btn" disabled={pending} onClick={() => void inspectSkill(skill)}>查看</button>
                      <button className="btn" disabled={pending} onClick={() => void openEditInstance(skill)}>编辑</button>
                      <button className="btn" disabled={pending} onClick={() => void promote(skill)}>复制到全局</button>
                      <button className="btn danger" disabled={pending} onClick={() => setDeleting(skill)}>删除</button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="panel skill-section">
            <div className="skill-section-head">
              <h3>全局技能库 <span className="number-pill">{view.globalSkills.length}</span></h3>
              <a className="btn" href="#skills">前往全局技能库</a>
            </div>
            {view.globalSkills.length === 0 ? (
              <p className="muted" style={{ margin: 0, fontSize: 12 }}>全局技能库为空。</p>
            ) : (
              <div>
                {view.globalSkills.map(skill => (
                  <div className="skill-row" key={skill.id}>
                    <div className="skill-row-main">
                      <div className="skill-row-title">
                        <strong>{skill.name}</strong>
                        <span className="skill-pill">v{skill.revision}</span>
                        {skill.hasScripts && <span className="skill-pill warn-pill">含脚本</span>}
                        {skill.conflictWithInstanceSkillId && <span className="skill-pill warn-pill">与已启用实例技能重名</span>}
                      </div>
                      <div className="skill-row-desc">{skill.description}</div>
                      <div className="skill-list-meta">
                        <span>{skill.fileCount} 个文件 · {formatSkillBytes(skill.totalBytes)}</span>
                        <span>更新于 {date(skill.updatedAt)}</span>
                      </div>
                    </div>
                    <div className="skill-row-controls">
                      <button className="btn" disabled={pending} onClick={() => void inspectSkill(skill)}>查看</button>
                      <label className="toggle" title={skill.bound ? '停用全局技能' : '启用全局技能'}>
                        <input
                          type="checkbox"
                          aria-label={`启用全局技能${skill.name}`}
                          checked={skill.bound}
                          disabled={pending || (!skill.bound && Boolean(skill.conflictWithInstanceSkillId))}
                          onChange={e => void toggleGlobal(skill.id, e.target.checked)}
                        />
                        <span className="toggle-track" />
                      </label>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}

      {inspecting && (
        <div className="modal-overlay">
          <section className="drawer" role="dialog" aria-modal="true" style={{ width: 'min(760px, 100%)' }}>
            <header className="drawer-header">
              <h2>{inspecting.name} · v{inspecting.revision}</h2>
              <button className="icon-btn" onClick={() => setInspecting(null)}><Icon name="close" /></button>
            </header>
            <div className="drawer-body">
              <SkillDetailPanel
                detail={inspecting}
                pending={pending}
                readonly={inspecting.scope === 'global'}
                onEdit={() => {
                  const target = inspecting;
                  setInspecting(null);
                  setEditing({ mode: 'edit', detail: target });
                }}
                onUploadReplace={() => {
                  replaceZipTarget.current = inspecting;
                  zipInputRef.current?.click();
                }}
                onRollback={async rev => {
                  const updated = await api<SkillDetail>(`/api/bots/${encodeURIComponent(bot.id)}/skills/${encodeURIComponent(inspecting.id)}/rollback`, {
                    method: 'POST',
                    body: JSON.stringify({ expectedRevision: inspecting.revision, targetRevision: rev }),
                  });
                  setInspecting(updated);
                  await load();
                  notify(`已回滚并发布新版本 v${updated.revision}`);
                }}
                onDelete={() => {
                  setDeleting(inspecting);
                }}
              />
            </div>
          </section>
        </div>
      )}

      {editing && (
        <SkillEditorDrawer
          title={editing.mode === 'new' ? '新建实例技能' : `编辑实例技能 · ${editing.detail.name}`}
          initialFiles={editing.mode === 'new' ? newSkillTemplate() : editing.detail.files.map(f => ({ path: f.path, encoding: f.encoding, content: f.content ?? '', size: f.size }))}
          onClose={() => setEditing(null)}
          onSave={async files => {
            if (editing.mode === 'new') {
              const created = await api<SkillDetail>(`/api/bots/${encodeURIComponent(bot.id)}/skills`, {
                method: 'POST',
                body: JSON.stringify({ files }),
              });
              await load();
              notify(`已创建实例技能「${created.name}」`);
            } else {
              const updated = await api<SkillDetail>(`/api/bots/${encodeURIComponent(bot.id)}/skills/${encodeURIComponent(editing.detail.id)}`, {
                method: 'PUT',
                body: JSON.stringify({ expectedRevision: editing.detail.revision, files }),
              });
              await load();
              notify(`已保存实例技能「${updated.name}」v${updated.revision}`);
            }
            setEditing(null);
          }}
        />
      )}

      {deleting && (
        <div className="modal-overlay">
          <section className="panel connection-delete" role="dialog" aria-modal="true">
            <h2>删除实例技能 {deleting.name}？</h2>
            <p>删除后将立即从当前实例可用技能中移除。</p>
            <div>
              <button className="btn" disabled={pending} onClick={() => setDeleting(null)}>取消</button>
              <button className="btn danger" disabled={pending} onClick={() => void removeInstance()}>
                {pending ? '删除中…' : '删除技能'}
              </button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}

function SkillDetailPanel({
  detail,
  pending,
  readonly = false,
  onEdit,
  onUploadReplace,
  onRollback,
  onDelete,
}: {
  detail: SkillDetail;
  pending: boolean;
  readonly?: boolean;
  onEdit: () => void;
  onUploadReplace: () => void;
  onRollback: (revision: number) => Promise<void>;
  onDelete: () => void;
}) {
  return (
    <article className="panel skill-detail-card">
      <div className="skill-detail-header">
        <div>
          <h2>{detail.name}</h2>
          <div className="skill-badges">
            <span className="skill-pill">v{detail.revision}</span>
            <span className="skill-pill muted-pill">{skillOriginLabel(detail)}</span>
            {detail.hasScripts && <span className="skill-pill warn-pill">含脚本</span>}
            <span className="skill-pill muted-pill">{detail.fileCount} 个文件 · {formatSkillBytes(detail.totalBytes)}</span>
          </div>
        </div>
        {!readonly && (
          <div className="skill-detail-actions">
            <button className="btn" disabled={pending} onClick={onEdit}>编辑</button>
            <button className="btn" disabled={pending} onClick={onUploadReplace}>上传 .zip 覆盖</button>
            <button className="btn danger" disabled={pending} onClick={onDelete}>删除</button>
          </div>
        )}
      </div>

      <p style={{ margin: 0, lineHeight: 1.7 }}>{detail.description}</p>

      {detail.diagnostics.length > 0 && (
        <Notice>{detail.diagnostics.map(d => d.message).join('；')}</Notice>
      )}

      <div className="skill-files-preview">
        {detail.files.map(file => (
          <div className="skill-file-card" key={file.path}>
            <div className="skill-file-bar">
              <span className="mono">{file.path}</span>
              <span>{formatSkillBytes(file.size)}</span>
            </div>
            {file.encoding === 'utf8' ? (
              <pre className="skill-file-code">{file.content ?? ''}</pre>
            ) : (
              <p className="muted" style={{ margin: 12, fontSize: 12 }}>二进制文件（base64，{formatSkillBytes(file.size)}）</p>
            )}
          </div>
        ))}
      </div>

      {!readonly && detail.revisions.length > 1 && (
        <div className="skill-revisions">
          <h3 style={{ margin: '6px 0 2px', fontSize: 13 }}>历史版本</h3>
          {detail.revisions.map(rev => (
            <div className="skill-rev-row" key={rev.revision}>
              <div>
                <strong>v{rev.revision}</strong>
                <div className="skill-rev-meta">
                  <span>{rev.actorType === 'chat' ? `聊天修改 (${rev.actorId ?? '未知'})` : '控制台'}</span>
                  <span>{rev.fileCount} 个文件 · {formatSkillBytes(rev.totalBytes)}</span>
                  <span>{date(rev.createdAt)}</span>
                </div>
              </div>
              {rev.revision !== detail.revision && (
                <button className="btn" disabled={pending} onClick={() => void onRollback(rev.revision)}>回滚到此版</button>
              )}
            </div>
          ))}
        </div>
      )}
    </article>
  );
}

function SkillEditorDrawer({
  title,
  initialFiles,
  onClose,
  onSave,
}: {
  title: string;
  initialFiles: EditableSkillFile[];
  onClose: () => void;
  onSave: (files: SkillFile[]) => Promise<void>;
}) {
  const [files, setFiles] = useState<EditableSkillFile[]>(initialFiles);
  const [newPath, setNewPath] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  const updateContent = (index: number, content: string) => {
    setFiles(old => old.map((f, idx) => (idx === index ? { ...f, content } : f)));
    setError('');
  };

  const addFile = () => {
    const trimmed = newPath.trim();
    if (!trimmed) return;
    if (files.some(f => f.path.toLowerCase() === trimmed.toLowerCase())) {
      setError(`文件 ${trimmed} 已存在`);
      return;
    }
    setFiles(old => [...old, { path: trimmed, encoding: 'utf8', content: '' }]);
    setNewPath('');
    setError('');
  };

  const submit = async () => {
    setPending(true);
    setError('');
    try {
      await onSave(files.map(f => ({ path: f.path, encoding: f.encoding ?? 'utf8', content: f.content })));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="modal-overlay">
      <section className="drawer" role="dialog" aria-modal="true" style={{ width: 'min(760px, 100%)' }}>
        <header className="drawer-header">
          <h2>{title}</h2>
          <button className="icon-btn" disabled={pending} onClick={onClose}><Icon name="close" /></button>
        </header>
        <form style={{ display: 'contents' }} onSubmit={e => { e.preventDefault(); void submit(); }}>
          <div className="drawer-body">
            <div className="skill-editor-files">
              {files.map((file, index) => (
                <div className="skill-editor-file" key={file.path}>
                  <div className="skill-editor-file-head">
                    <span className="mono" style={{ fontSize: 12, fontWeight: 600 }}>{file.path}</span>
                    {file.path !== 'SKILL.md' && (
                      <button
                        className="btn"
                        type="button"
                        disabled={pending}
                        onClick={() => setFiles(old => old.filter((_, idx) => idx !== index))}
                      >
                        移除
                      </button>
                    )}
                  </div>
                  {(file.encoding ?? 'utf8') === 'utf8' ? (
                    <textarea
                      aria-label={file.path}
                      disabled={pending}
                      value={file.content}
                      onChange={e => updateContent(index, e.target.value)}
                    />
                  ) : (
                    <p className="muted" style={{ margin: 0, fontSize: 12 }}>
                      只读二进制文件（{formatSkillBytes(file.size ?? 0)}），保存时将保留原内容。
                    </p>
                  )}
                </div>
              ))}
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  type="text"
                  placeholder="新增附属文件路径，例如 scripts/fetch.py 或 references/guide.md"
                  value={newPath}
                  disabled={pending}
                  onChange={e => setNewPath(e.target.value)}
                />
                <button className="btn" type="button" disabled={pending || !newPath.trim()} onClick={addFile}>添加文件</button>
              </div>
            </div>
            {error && <div className="field-error" role="alert">{error}</div>}
          </div>
          <footer className="drawer-footer">
            <button className="btn" type="button" disabled={pending} onClick={onClose}>取消</button>
            <button className="btn primary" type="submit" disabled={pending}>{pending ? '保存中…' : '保存技能'}</button>
          </footer>
        </form>
      </section>
    </div>
  );
}
