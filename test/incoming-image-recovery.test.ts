import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { recoverIncomingImages } from '../src/incoming-image-recovery.js';
import { contextMessage } from '../src/pi-context.js';
import { BridgeStore } from '../src/store.js';

test('legacy recovery restores explicit image indexes and ignores tool messages and incomplete records', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'image-recovery-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = '/data/workspace/.qq-images/' + 'a'.repeat(64) + '.png';
  const text = JSON.stringify({ messages: [{ messageId: 'message-example', images: [{ error: 'unavailable' }, { path }] }] });
  const file = join(dir, 'session.jsonl');
  await writeFile(file, [
    { type: 'message', message: { role: 'toolResult', content: [{ type: 'text', text }] } },
    { type: 'message', message: { role: 'user', content: [{ type: 'text', text }] } },
    { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text }] } },
  ].map(value => JSON.stringify(value)).join('\n') + '\n{"type":"message",');
  const calls: unknown[] = [];
  assert.equal(await recoverIncomingImages(file, new AbortController().signal, async (...args) => {
    calls.push(args.slice(0, 3)); return true;
  }), 1);
  assert.deepEqual(calls, [['message-example', 1, path]]);
});

test('legacy recovery leaves plugin pictures in their separate durable attachment namespace',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'image-recovery-plugin-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const path='/data/workspace/.qq-images/'+'b'.repeat(64)+'.png';
  const file=join(dir,'session.jsonl');
  await writeFile(file,JSON.stringify({type:'message',message:{role:'user',content:[{type:'text',text:JSON.stringify({messages:[{messageId:'source',images:[
    {attachmentId:'plugin:example',origin:'plugin',path},{attachmentId:'native',path},
  ]}]})}]}}));
  const calls:unknown[]=[];
  assert.equal(await recoverIncomingImages(file,new AbortController().signal,async(...args)=>{calls.push(args.slice(0,3));return true;}),1);
  assert.deepEqual(calls,[['source',1,path]]);
});

test('session recovery preserves sparse sticker and forwarded attachment indexes through chat projection', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'image-recovery-index-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new BridgeStore(':memory:', {type: 'group', id: '1001'});
  t.after(() => store.close());
  store.insert({messageId: 'source', senderId: '2001', senderName: 'User', time: 1, text: '[表情包]', replyTo: null, trigger: false, rawJson: '{}'});
  const stickerPath = '/data/workspace/.qq-images/' + 'c'.repeat(64) + '.gif';
  const forwardPath = '/data/workspace/.qq-images/' + 'd'.repeat(64) + '.png';
  store.recordIncomingImages('source', [
    {attachmentId: 'sticker', imageIndex: 64, status: 'ready', path: stickerPath},
    {attachmentId: 'forward', imageIndex: 128, status: 'ready', path: forwardPath},
  ]);
  const message = store.chatMessageForQQ('source')!;
  assert.deepEqual(message.assets!.map(asset => asset.imageIndex), [64, 128]);
  const file = join(dir, 'session.jsonl');
  await writeFile(file, JSON.stringify({type: 'message', message: {role: 'user', content: [{type: 'text', text: JSON.stringify({messages: [contextMessage(message)]})}]}}));
  const calls: unknown[] = [];
  assert.equal(await recoverIncomingImages(file, new AbortController().signal, async (...args) => {calls.push(args.slice(0, 3)); return true;}), 2);
  assert.deepEqual(calls, [['source', 64, stickerPath], ['source', 128, forwardPath]]);
});

test('session recovery skips malformed explicit indexes instead of adopting them at array positions', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'image-recovery-invalid-index-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = '/data/workspace/.qq-images/' + 'e'.repeat(64) + '.png';
  const images = [-1, 1.5, '64', null, 1001].map(imageIndex => ({path, imageIndex}));
  const file = join(dir, 'session.jsonl');
  await writeFile(file, JSON.stringify({type: 'message', message: {role: 'user', content: [{type: 'text', text: JSON.stringify({messages: [{messageId: 'source', images}]})}]}}));
  assert.equal(await recoverIncomingImages(file, new AbortController().signal, async () => {assert.fail('Invalid positions must never be adopted.');}), 0);
});
