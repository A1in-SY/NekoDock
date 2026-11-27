import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatSkillBytes,
  hasScriptPermissionWarning,
  newSkillTemplate,
  skillOriginLabel,
  skillSyncSummary,
  skillToolSummary,
} from '../src/skills-state.ts';
import type { BotSkillsView } from '../../src/skill-contract.ts';

const baseView = (overrides: Partial<BotSkillsView> = {}): BotSkillsView => ({
  botId: 'bot-1',
  allowCommands: false,
  skillCreatorOnly: true,
  maxEnabled: 30,
  enabledCount: 1,
  sync: { desiredHash: 'aaa', appliedHash: 'aaa', appliedCount: 1, synced: true, updatedAt: 1000 },
  instanceSkills: [],
  globalSkills: [],
  ...overrides,
});

test('skill state helpers format bytes, origins, warnings, and sync status', () => {
  assert.equal(formatSkillBytes(0), '0 B');
  assert.equal(formatSkillBytes(1536), '1.5 KiB');
  assert.match(newSkillTemplate('gold-price')[0]!.content, /name: gold-price/);

  assert.equal(skillOriginLabel({ scope: 'global', creatorId: null }), '全局库');
  assert.equal(skillOriginLabel({ scope: 'instance', creatorId: null }), '控制台创建');
  assert.equal(skillOriginLabel({ scope: 'instance', creatorId: '10001' }), '聊天创建 · 10001');

  assert.equal(skillSyncSummary(baseView()).healthy, true);
  assert.equal(skillSyncSummary(baseView({ sync: { desiredHash: 'b', appliedHash: 'a', appliedCount: 1, synced: false, updatedAt: 1 } })).healthy, false);

  const scriptWarning = hasScriptPermissionWarning(
    baseView({
      allowCommands: false,
      instanceSkills: [
        {
          id: 's1',
          scope: 'instance',
          botId: 'bot-1',
          name: 'gold',
          description: 'gold',
          enabled: true,
          revision: 1,
          creatorId: '10001',
          hasScripts: true,
          fileCount: 2,
          totalBytes: 100,
          contentHash: 'h',
          diagnostics: [],
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    }),
  );
  assert.equal(scriptWarning, true);

  assert.equal(skillToolSummary('read', { skillName: 'gold-price', skillFile: 'SKILL.md' }), '技能 · gold-price · SKILL.md');
  assert.equal(
    skillToolSummary('create_skill', { result: { content: [{ text: JSON.stringify({ skill: { name: 'gold-price', revision: 1 } }) }] } }),
    '创建技能 · gold-price v1',
  );
});
