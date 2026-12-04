import assert from 'node:assert/strict';
import test from 'node:test';
import type { ContextSnapshot, InspectedMessage, ReplyDecisionSnapshot } from '../../src/context-inspector-contract.ts';
import { addedMessageIndexes, decisionLabel, decisionsByMessage, filterInspectedMessages, mergeDecisionRecords, requestToolNames, tokenComposition } from '../src/context-inspector-state.ts';

const message = (index: number, role: string, content: unknown): InspectedMessage => ({ index, role, content, estimatedTokens: 10 });

test('inspector roles and searches preserve original request order and source metadata', () => {
  const messages = [message(1, 'user', 'Find café'), message(2, 'assistant', [{ type: 'toolCall', name: 'web_search', arguments: { query: 'café' } }]), { ...message(3, 'toolResult', 'CAFÉ result'), truncated: true, originalLength: 1000 }];
  assert.deepEqual(filterInspectedMessages(messages, 'all', ' café ').map(value => value.index), [1, 2, 3]);
  assert.deepEqual(filterInspectedMessages(messages, 'tool', 'café'), [messages[2]]);
  assert.deepEqual(filterInspectedMessages(messages, 'assistant', 'missing'), []);
  assert.equal(filterInspectedMessages(messages, 'tool', '')[0]!.originalLength, 1000);
  const withMeta: InspectedMessage[] = [
    { ...message(4, 'toolResult', 'ok'), toolName: 'react_message' },
    { ...message(5, 'user', 'hi'), replyTargetMessageIds: ['qq-target-42'] },
  ];
  assert.deepEqual(filterInspectedMessages(withMeta, 'all', 'react_message').map(m => m.index), [4]);
  assert.deepEqual(filterInspectedMessages(withMeta, 'all', 'qq-target-42').map(m => m.index), [5]);
});

test('request comparison recognizes added duplicate messages without relying on shifted indexes', () => {
  const previous = [message(1, 'user', 'hello'), message(2, 'assistant', 'same')];
  const current = [message(10, 'user', 'hello'), message(11, 'assistant', 'same'), message(12, 'assistant', 'same'), message(13, 'toolResult', 'new')];
  assert.deepEqual([...addedMessageIndexes(current, previous)], [12, 13]);
  assert.deepEqual([...addedMessageIndexes(current)], [10, 11, 12, 13]);
  const snapshot = { messages: previous } as ContextSnapshot;
  const next = { messages: [...current, message(14, 'assistant', [{ type: 'toolCall', name: 'read' }, { type: 'toolCall', name: 'read' }])] } as ContextSnapshot;
  assert.deepEqual(requestToolNames(snapshot, next), ['read']);
  assert.deepEqual(requestToolNames(snapshot), []);
});

test('token distribution separates transient memory and input, excludes cache double counting, and bounds remaining space', () => {
  const snapshot: ContextSnapshot = {
    schemaVersion: 1, operation: 'run', runId: 'synthetic-run', requestIndex: 2, configRevision: 3,
    model: 'example-model', api: 'openai-responses', thinkingLevel: 'low', supportsImages: false,
    startedAt: 1, durationMs: 12, status: 'completed', contextWindow: 100, estimatedTokens: 60, contextOccupancy: .6,
    systemPrompt: 'base', sections: [{ id: 'base_instructions', label: '基础指令', text: 'base', characters: 4, estimatedTokens: 1 }],
    skills: [], tools: [], inputTokens: 60, cachedInputTokens: 50, outputTokens: 12,
    messages: [{ ...message(1, 'user', 'history'), source: 'history' }, { ...message(2, 'user', 'memory'), source: 'temporary_memory' }, { ...message(3, 'user', 'input'), source: 'new_input' }],
  };
  const result = tokenComposition(snapshot);
  assert.equal(result.groups.find(group => group.label === '临时记忆注入')!.tokens, 10);
  assert.equal(result.groups.find(group => group.label === '本轮新输入')!.tokens, 10);
  assert.equal(result.groups.reduce((sum, group) => sum + group.tokens, 0), 100);
  assert.equal(result.used, 32);
  snapshot.contextWindow = 10;
  assert.equal(tokenComposition(snapshot).groups.at(-1)!.tokens, 0);
  assert.equal(tokenComposition(snapshot).total, 32);
  const content = [{ type: 'text', text: JSON.stringify({ messages: [{ text: 'A current question' }], recalledMemory: { data: { coreProfiles: [{ content: 'A synthetic profile' }] } }, replyTargetMessageIds: ['current'] }) }];
  const wrappedTokens = Math.ceil(JSON.stringify(content).length / 3);
  snapshot.contextWindow = 1000;
  snapshot.messages = [{ index: 1, role: 'user', source: 'temporary_memory', isNewInput: true, content, estimatedTokens: wrappedTokens }];
  const split = tokenComposition(snapshot);
  assert.ok(split.groups.find(group => group.label === '临时记忆注入')!.tokens > 0);
  assert.ok(split.groups.find(group => group.label === '本轮新输入')!.tokens > 0);
  assert.equal(split.used, wrappedTokens + 2);
});

test('Jev badges distinguish trigger, skip, timeout and queue saturation and select the newest decision', () => {
  const decision: ReplyDecisionSnapshot = {
    schemaVersion: 1, decisionId: 'example-decision', configRevision: 3, startedAt: 10, durationMs: 12,
    model: 'example-judge', threshold: .8, status: 'completed',
    candidates: [{ messageId: 'one', text: 'example question', score: .84, triggered: true }, { messageId: 'two', text: 'example note', score: .28, triggered: false }],
  };
  assert.equal(decisionLabel(decision, 'one'), 'Jev 0.84 ✓');
  assert.equal(decisionLabel(decision, 'two'), 'Jev 0.28');
  assert.equal(decisionLabel({ ...decision, status: 'timeout' }, 'one'), 'Jev 超时');
  assert.equal(decisionLabel({ ...decision, status: 'queue_full' }, 'one'), 'Jev 队列已满');
  assert.equal(decisionLabel({ ...decision, lightReactionThreshold: .5, lightReactionMessageId: 'two', candidates: [{ messageId: 'two', text: 'example note', score: .62, triggered: false }] }, 'two'), 'Jev 0.62 · 轻互动');
  const newer = { ...decision, decisionId: 'newer', startedAt: 20 };
  assert.equal(decisionsByMessage([newer, decision]).get('one')!.decisionId, 'newer');
  assert.deepEqual(mergeDecisionRecords([decision], [newer, { ...decision, status: 'timeout' }], 100).map(value => [value.decisionId, value.status]), [['newer', 'completed'], ['example-decision', 'timeout']]);
  assert.equal(mergeDecisionRecords([decision], [], 8 * 86400_000).length, 0);
});
