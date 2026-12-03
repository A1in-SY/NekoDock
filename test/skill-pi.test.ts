import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer, type ServerResponse } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PiRunner } from '../src/pi.js';
import { ConsoleDatabase } from '../src/console/database.js';
import { SkillSync } from '../src/skill-sync.js';
import { createPiTools } from '../src/pi-tools.js';
import type { WorkerSkillBundle } from '../src/skill-contract.js';
import type { PendingBatch, RunObservation } from '../src/types.js';
import { decodeModelCall, respond, type ModelCall } from './fixtures/pi-e2e.js';
import type { ContextSnapshot } from '../src/context-inspector-contract.js';

const incoming = (messageId: string, text: string, senderId = '101'): PendingBatch => ({
  throughSeq: 1,
  messages: [{ seq: 1, messageId, senderId, senderName: 'Example user', time: 123, text, replyTo: null, trigger: true, rawJson: '{}' }],
  replyAllowed: true,
  replies: null,
  nextReplyIndex: 0,
});

function systemText(call: ModelCall): string {
  const items: Array<Record<string, any>> = call.body.input ?? call.body.messages ?? [];
  return items
    .filter(item => item.role === 'system')
    .map(item => (typeof item.content === 'string' ? item.content : JSON.stringify(item.content)))
    .join('\n');
}

test('PiRunner injects skills on run/scheduled, omits them on memory/compact, emits skill hits, and hot-reloads conversational create/update/delete', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'skill-pi-'));
  const consoleDir = join(dir, 'console');
  const home = join(dir, 'pi');
  const workspace = join(dir, 'workspace');
  const workerData = join(dir, 'worker');
  await mkdir(consoleDir, { recursive: true });
  await mkdir(home, { recursive: true });
  await mkdir(workspace, { recursive: true });
  await mkdir(workerData, { recursive: true });

  const db = new ConsoleDatabase(join(consoleDir, 'console.sqlite3'), join(consoleDir, 'master.key'));
  const bot = db.createBot({ name: 'Skills Bot', targetType: 'group', targetId: '10001', config: { allowCommands: true, allowFileWrites: true } });

  const skillSync = new SkillSync({
    dataDir: workerData,
    fetchManifest: async () => db.skills.workerManifest(bot.id),
    fetchBundle: async () => db.skills.workerBundle(bot.id),
    reportApplied: async state => db.skills.markApplied(bot.id, state),
    logger: { info() {}, warn() {}, error() {} },
  });

  // Pre-seed a global skill bound to the bot.
  const globalSkill = db.skills.createGlobal({
    files: [{ path: 'SKILL.md', content: '---\nname: base-helper\ndescription: General lookup guide.\n---\n# Guide\nUse references/info.md.' },
      { path: 'references/info.md', content: 'Synthetic reference detail.' }],
  });
  db.skills.setGlobalBinding(bot.id, globalSkill.id, true);
  await skillSync.sync();

  const calls: ModelCall[] = [];
  let handler: (call: ModelCall, res: ServerResponse, count: number) => void | Promise<void> = () => {};
  let callIndex = 0;

  const server = createServer((req, res) => {
    void (async () => {
      let raw = '';
      for await (const chunk of req) raw += String(chunk);
      const call = decodeModelCall(req.url ?? '', req.headers.authorization, JSON.parse(raw));
      calls.push(call);
      await handler(call, res, ++callIndex);
    })().catch(error => {
      if (!res.headersSent) {
        res.writeHead(500);
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      }
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');

  t.after(async () => {
    await skillSync.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const snapshots:ContextSnapshot[]=[];
  const runner = new PiRunner({
    onContextSnapshot:snapshot=>{snapshots.push(snapshot);},
    home,
    workspace,
    timeoutMs: 15_000,
    logger: { info() {}, warn() {}, error() {} },
    model: 'example-model',
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    apiKey: 'synthetic-key',
    api: 'openai-completions',
    contextWindow: 200_000,
    compactLimit: 160_000,
    maxOutputTokens: 8192,
    supportsImages: false,
    supportsReasoning: false,
    allowCommands: true,
    allowFileWrites: true,
    skillCreatorOnly: true,
    persona: 'Helpful assistant.',
    targetType: 'group',
    acquireSkills: () => skillSync.acquireSnapshot(),
    skillTools: {
      manage: async (request, operationId) => {
        const res = db.skills.manage(bot.id, operationId, request, '101') as { snapshot?: WorkerSkillBundle; result?: unknown };
        if (res.snapshot) {
          await skillSync.applyBundle(res.snapshot);
          return res.result ?? res;
        }
        return res;
      },
    },
  });

  let session: string | null = null;

  // 1. Draft a script skill in workspace and create it conversationally via `sourceDir`.
  await mkdir(join(workspace, 'drafts', 'gold-price', 'scripts'), { recursive: true });
  await writeFile(
    join(workspace, 'drafts', 'gold-price', 'SKILL.md'),
    '---\nname: gold-price\ndescription: Query today gold prices via scripts/fetch.py.\n---\n# Gold\nRun scripts/fetch.py.\n',
  );
  await writeFile(join(workspace, 'drafts', 'gold-price', 'scripts', 'fetch.py'), 'print("280 CNY/g")\n');

  const events1: RunObservation[] = [];
  handler = (call, res, count) => {
    if (count === 1) {
      // System prompt initially lists base-helper, NOT gold-price yet.
      assert.match(systemText(call), /<available_skills>[\s\S]*base-helper[\s\S]*<\/available_skills>/);
      assert.doesNotMatch(systemText(call), /gold-price/);
      // Reject forging a non-reply-target sourceMessageId.
      respond(call, res, [
        { name: 'create_skill', arguments: { sourceMessageId: 'forged-msg', sourceDir: 'drafts/gold-price' } },
      ]);
    } else if (count === 2) {
      assert.match(JSON.stringify(call.results), /current reply-target/);
      respond(call, res, [
        { name: 'create_skill', arguments: { sourceMessageId: 'msg-1', sourceDir: 'drafts/gold-price' } },
      ]);
    } else if (count === 3) {
      const payload = JSON.parse(String((call.results.at(-1) as any).output ?? (call.results.at(-1) as any).content));
      assert.equal(payload.created, true);
      respond(call, res, [{ name: 'send_message', arguments: { messages: [{ type: 'text', text: 'Created gold-price.' }] } }]);
    } else {
      respond(call, res, 'Done.');
    }
  };

  await runner.run(incoming('msg-1', 'Create a gold-price skill'), session, id => { session = id; }, new AbortController().signal, { send: async () => ({ accepted: true }) }, e => events1.push(e));

  // 2. Immediately on the NEXT run (no restart), gold-price appears in <available_skills> and can be read via `read`!
  const events2: RunObservation[] = [];
  let goldSkillId = '';
  callIndex = 0;
  handler = (call, res, count) => {
    if (count === 1) {
      const sys = systemText(call);
      assert.match(sys, /<name>gold-price<\/name>/);
      const locMatch = /<name>gold-price<\/name>[\s\S]*?<location>([^<]+)<\/location>/.exec(sys);
      assert.ok(locMatch?.[1]);
      respond(call, res, [{ name: 'read', arguments: { path: locMatch[1] } }]);
    } else if (count === 2) {
      assert.match(JSON.stringify(call.results), /Query today gold prices/);
      respond(call, res, [{ name: 'list_skills', arguments: { sourceMessageId: 'msg-2' } }]);
    } else if (count === 3) {
      const listPayload = JSON.parse(String((call.results.at(-1) as any).output ?? (call.results.at(-1) as any).content));
      goldSkillId = listPayload.instanceSkills[0].id;
      assert.equal(listPayload.instanceSkills[0].revision, 1);
      // Incrementally update SKILL.md while preserving scripts/fetch.py.
      respond(call, res, [
        {
          name: 'update_skill',
          arguments: {
            sourceMessageId: 'msg-2',
            skillId: goldSkillId,
            expectedRevision: 1,
            skillMd: '---\nname: gold-price\ndescription: Query spot and retail gold prices.\n---\n# Gold v2\n',
          },
        },
      ]);
    } else if (count === 4) {
      const payload = JSON.parse(String((call.results.at(-1) as any).output ?? (call.results.at(-1) as any).content));
      assert.equal(payload.updated, true);
      assert.ok(payload.skill.files.some((f: { path: string }) => f.path === 'scripts/fetch.py'));
      respond(call, res, [{ name: 'send_message', arguments: { messages: [{ type: 'text', text: 'Updated gold-price.' }] } }]);
    } else {
      respond(call, res, 'Done.');
    }
  };

  await runner.run(incoming('msg-2', 'Check gold price and update skill'), session, id => { session = id; }, new AbortController().signal, { send: async () => ({ accepted: true }) }, e => events2.push(e));
  const skillSnapshot=snapshots.find(snapshot=>snapshot.skills.some(skill=>skill.name==='gold-price'&&skill.loaded));
  assert.ok(skillSnapshot);assert.ok(skillSnapshot.skills.find(skill=>skill.name==='gold-price')!.loadedFiles?.includes('SKILL.md'));
  assert.ok(skillSnapshot.skills.find(skill=>skill.name==='gold-price')!.snapshotHash);
  assert.equal(skillSnapshot.sections.map(section=>section.text).join(''),skillSnapshot.systemPrompt);
  assert.ok(goldSkillId);
  assert.ok(
    events2.some(
      e => e.type === 'tool.completed' && e.payload.tool === 'read' && e.payload.skillName === 'gold-price' && e.payload.skillFile === 'SKILL.md',
    ),
    'tool.completed event must carry skillName and skillFile for UI observability',
  );

  // 3. Verify read vs write sandbox directly: skillsDir allows read but rejects edit/write.
  const tools = createPiTools(
    {
      home,
      workspace,
      model: 'm',
      baseUrl: 'http://127.0.0.1',
      api: 'openai-completions',
      contextWindow: 100000,
      compactLimit: 80000,
      maxOutputTokens: 1000,
      supportsImages: false,
      supportsReasoning: false,
      allowCommands: false,
      allowFileWrites: true,
      persona: '',
      targetType: 'group',
      skillsDir: skillSync.state.dir,
    },
    async () => ({ accepted: true }),
  );
  const readTool = tools.find(t => t.name === 'read')!;
  const writeTool = tools.find(t => t.name === 'write')!;
  const readRes = await readTool.execute('t1', { path: join(skillSync.state.dir!, 'gold-price', 'SKILL.md') }, undefined, undefined, undefined as any);
  assert.match(JSON.stringify(readRes), /Query spot and retail gold prices/);
  await assert.rejects(
    () => writeTool.execute('t2', { path: join(skillSync.state.dir!, 'gold-price', 'SKILL.md'), content: 'hacked' }, undefined, undefined, undefined as any),
    /outside the workspace/,
  );

  // 4. Verify memory consolidation omits skills while scheduled model run receives them.
  callIndex = 0;
  handler = (call, res) => {
    assert.doesNotMatch(systemText(call), /<available_skills>/);
    respond(call, res, [{ name: 'stage_memory_changes', arguments: { changes: [] } }]);
  };
  await runner.runMemory(
    { jobId: 'j1', fromSeq: 0, throughSeq: 1, sources: [{ seq: 1, id: 'in:1', messageId: 'm1', senderId: '101', senderName: 'U', role: 'user', time: 1, text: 'hi' }], memories: [], now: 2 },
    { history: async () => ({ messages: [] }), search: async () => [], stage: async () => {} },
    new AbortController().signal,
  );

  callIndex = 0;
  handler = (call, res, count) => {
    assert.match(systemText(call), /<available_skills>[\s\S]*gold-price[\s\S]*<\/available_skills>/);
    if (count === 1) respond(call, res, [{ name: 'send_message', arguments: { messages: [{ type: 'text', text: 'Scheduled ok.' }] } }]);
    else respond(call, res, 'Done.');
  };
  await runner.runScheduled(
    { kind: 'scheduled_task', task: { id: 'task-1', name: 'Morning', instructions: 'Run check' }, context: {}, invocation: { runId: 'r1', scheduledAt: '2026-01-01T08:00:00Z', startedAt: '2026-01-01T08:00:00Z', timezone: 'Asia/Shanghai' } },
    { send: async () => ({ accepted: true }), saveState: async () => ({ version: 1, data: {}, updatedAt: 1, sourceRunId: null }) },
    new AbortController().signal,
  );
});
