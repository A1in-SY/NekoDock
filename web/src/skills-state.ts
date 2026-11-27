import type { BotSkillsView, SkillFile, SkillSummary } from '../../src/skill-contract';

export function formatSkillBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace(/\.0$/, '')} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2).replace(/\.?0+$/, '')} MiB`;
}

export function newSkillTemplate(name = 'my-skill'): SkillFile[] {
  return [
    {
      path: 'SKILL.md',
      encoding: 'utf8',
      content: [
        '---',
        `name: ${name}`,
        'description: 简明说明此技能做什么，以及在什么场景下使用它。',
        '---',
        '',
        `# ${name}`,
        '',
        '请按以下步骤执行：',
        '1. 说明触发条件与输入准备',
        '2. 执行具体流程或脚本（相对路径基于本技能目录）',
        '3. 整理并核实输出结果',
        '',
      ].join('\n'),
    },
  ];
}

export function skillOriginLabel(skill: Pick<SkillSummary, 'scope' | 'creatorId'>): string {
  if (skill.scope === 'global') return '全局库';
  return skill.creatorId ? `聊天创建 · ${skill.creatorId}` : '控制台创建';
}

export function skillSyncSummary(view: BotSkillsView): { label: string; healthy: boolean } {
  const { enabledCount, maxEnabled, sync } = view;
  if (sync.synced) {
    return { label: `已启用 ${enabledCount} / ${maxEnabled} 个技能 · Worker 已同步`, healthy: true };
  }
  return { label: `已启用 ${enabledCount} / ${maxEnabled} 个技能 · 等待 Worker 热同步…`, healthy: false };
}

export function hasScriptPermissionWarning(view: BotSkillsView): boolean {
  if (view.allowCommands) return false;
  return (
    view.instanceSkills.some(skill => skill.enabled && skill.hasScripts) ||
    view.globalSkills.some(skill => skill.bound && skill.hasScripts)
  );
}

export function skillToolSummary(tool: string, payload: Record<string, unknown>): string | null {
  if (typeof payload.skillName === 'string' && payload.skillName) {
    const file = typeof payload.skillFile === 'string' && payload.skillFile ? ` · ${payload.skillFile}` : '';
    return `技能 · ${payload.skillName}${file}`;
  }
  const result = payload.result && typeof payload.result === 'object' ? (payload.result as Record<string, unknown>) : null;
  const contentText = (() => {
    if (!result || !Array.isArray(result.content)) return null;
    const first = result.content[0] as { text?: unknown } | undefined;
    if (typeof first?.text !== 'string') return null;
    try {
      return JSON.parse(first.text) as Record<string, unknown>;
    } catch {
      return null;
    }
  })();
  const skillObj = contentText?.skill && typeof contentText.skill === 'object' ? (contentText.skill as Record<string, unknown>) : null;
  if (tool === 'create_skill' || tool === 'update_skill') {
    if (skillObj && typeof skillObj.name === 'string') {
      const rev = typeof skillObj.revision === 'number' ? ` v${skillObj.revision}` : '';
      return `${tool === 'create_skill' ? '创建技能' : '更新技能'} · ${skillObj.name}${rev}`;
    }
    return tool === 'create_skill' ? '创建实例技能' : '更新实例技能';
  }
  if (tool === 'delete_skill') {
    if (contentText && typeof contentText.name === 'string') return `删除技能 · ${contentText.name}`;
    return '删除实例技能';
  }
  if (tool === 'list_skills') return '查看实例技能列表';
  return null;
}
