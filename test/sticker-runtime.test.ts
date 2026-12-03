import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ConsoleDatabase } from '../src/console/database.js';
import { BridgeStore } from '../src/store.js';
import { PiRunner } from '../src/pi.js';
import { Processor } from '../src/processor.js';
import { StickerSync } from '../src/sticker-sync.js';
import { createPiTools } from '../src/pi-tools.js';
import { validateReplyRequest } from '../src/reply-contract.js';
import { prepareReplyParts } from '../src/reply-delivery.js';
import { handleIncomingEvent } from '../src/incoming.js';
import { imageSources, incomingImageSources } from '../src/napcat.js';
import { decodeModelCall, respond, type ModelCall } from './fixtures/pi-e2e.js';
import type { MessageSender, PendingBatch, RecallResult } from '../src/types.js';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jFuoAAAAASUVORK5CYII=';
const logger = { info() {}, warn() {}, error() {} };

test('mock model uses a default global sticker through search, send, recall and hot updates', {timeout:30000}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'nekodock-sticker-runtime-'));
  const workspace = join(dir, 'workspace'); await mkdir(workspace);
  const db = new ConsoleDatabase(join(dir, 'console.sqlite3'), join(dir, 'key'));
  const bot = db.createBot({name:'Sticker fixture',targetType:'group',targetId:'1001',config:{stickerEnabled:true}});
  const sticker = db.stickers.create({name:'cat-shocked',description:'A shocked orange cat',tags:['shock'],content:png});
  const sync = new StickerSync({dataDir:join(dir,'worker'),logger,fetchManifest:async()=>db.stickers.workerManifest(bot.id),fetchBlob:async sha=>({content:db.stickers.blobForBot(bot.id,sha).toString('base64')})});
  await sync.sync();
  const store = new BridgeStore(join(dir,'bridge.sqlite3'),{type:'group',id:'1001'});
  const controller = new AbortController();
  const calls: ModelCall[] = [], failures:unknown[] = [], sent:string[] = [];
  let round = 1;
  const server = createServer((request,response)=>{void(async()=>{
    let body='';for await(const chunk of request)body+=String(chunk);
    const call=decodeModelCall(request.url??'',request.headers.authorization,JSON.parse(body));calls.push(call);
    if(round===2){
      assert.match(JSON.stringify(call.body),/A relaxed orange cat/);
      assert.doesNotMatch(JSON.stringify(call.body),/data:image\/[^;]+;base64/);
      if(!call.results.length)respond(call,response,[{name:'send_message',arguments:{messages:[{type:'sticker',stickerId:sticker.stickerId}]}}]);
      else respond(call,response,'Done.');
      return;
    }
    if(!call.results.length){
      assert.match(JSON.stringify(call.body),/A shocked orange cat/);
      assert.ok(call.body.tools.some((tool:any)=>(tool.name??tool.function?.name)==='search_stickers'));
      respond(call,response,[{name:'search_stickers',arguments:{query:'shock'}}]);
    } else if(call.results.length===1){
      assert.match(String(call.results[0]!.content??call.results[0]!.output),new RegExp(sticker.stickerId));
      respond(call,response,[{name:'send_message',arguments:{messages:[{type:'text',text:'A little surprised.'},{type:'sticker',stickerId:'cat-shocked'},{type:'sticker',stickerId:'cat-shocked'}]}}]);
    } else if(call.results.length===2){
      const result=JSON.parse(String(call.results.at(-1)!.content??call.results.at(-1)!.output));
      assert.equal(result.messages.length,2);assert.match(result.notice,/STICKER_LIMIT_REACHED/);
      assert.equal(result.messages[1].status,'sent');
      respond(call,response,[{name:'recall_message',arguments:{messageRef:result.messages[1].messageRef}}]);
    } else {
      const result=JSON.parse(String(call.results.at(-1)!.content??call.results.at(-1)!.output));
      assert.equal(result.status,'recalled');respond(call,response,'Done.');
    }
  })().catch(error=>{failures.push(error);response.writeHead(500);response.end('{}');});});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address=server.address();assert.ok(address&&typeof address!=='string');
  const agent = new PiRunner({home:join(dir,'pi'),workspace,model:'fixture',baseUrl:`http://127.0.0.1:${address.port}/v1`,api:'openai-completions',apiKey:'synthetic',
    contextWindow:200000,compactLimit:160000,maxOutputTokens:8192,supportsImages:true,supportsReasoning:false,allowCommands:false,allowFileWrites:false,
    persona:'A helpful fixture.',targetType:'group',timeoutMs:10000,logger,stickerEnabled:true,getStickers:()=>sync.stickers});
  const sender:MessageSender={
    async sendText(text){sent.push(text);return{messageId:`text-${sent.length}`};},
    async sendImage(){throw new Error('Unexpected ordinary image');},async sendMessage(){throw new Error('Unexpected segment message');},
    async sendSticker(file,summary){assert.equal(file,`base64://${png}`);assert.equal(summary,'[动画表情]');sent.push('sticker');return{messageId:`sticker-${sent.length}`};},
    async recallMessage(messageRef){const part=store.replyLedger.parts(messageRef)[0]!;return {messageRef,status:'recalled',parts:[{messageId:part.messageId!,partIndex:part.partIndex,status:'recalled'}],events:[{eventId:'fixture-recall',messageId:part.messageId!,time:10}]} satisfies RecallResult;},
  };
  const processor=new Processor({store,agent,sender,logger,batchSize:20,replyMaxChars:1500,retryMs:1,workspace,imageMaxBytes:5*1024*1024,imageTimeoutMs:1000,stickers:sync,stickerMaxPerRun:1,beforeContext:async(_batch,signal)=>sync.sync(signal)});
  const running=processor.run(controller.signal);
  t.after(async()=>{controller.abort();await running;await sync.close();store.close();db.close();await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(dir,{recursive:true,force:true});});
  const insert=(id:string)=>{store.insert({messageId:id,senderId:'101',senderName:'User',time:Number(id),text:'Respond naturally',replyTo:null,trigger:true,rawJson:'{}'});processor.notify();};
  const until=async(cursor:number)=>{const end=Date.now()+15000;while(store.getCursor()<cursor){assert.ok(Date.now()<end,`Timed out: ${JSON.stringify(failures)}`);await delay(10);}assert.deepEqual(failures,[]);};
  insert('1');await until(1);
  assert.deepEqual(sent,['A little surprised.','sticker']);
  const history=store.chatMessageForQQ('sticker-2')!;
  assert.equal(history.text,'[表情包: cat-shocked — A shocked orange cat]');
  assert.equal(history.recalled,true);assert.equal(history.assets?.length??0,0);
  const events=store.recorder.pending(200);
  const delivered=events.find(event=>event.type==='delivery.acknowledged'&&event.payload.kind==='sticker')!;
  assert.equal(delivered.payload.name,'cat-shocked');assert.match(String(delivered.payload.mediaPath),/\.png$/);
  db.stickers.update(sticker.stickerId,{description:'A relaxed orange cat'});
  round=2;insert('2');await until(2);
  assert.deepEqual(sent,['A little surprised.','sticker','sticker']);
  assert.equal(calls.length,6);
  db.stickers.bind(bot.id,sticker.stickerId,false);
  await sync.sync();
  assert.equal(sync.stickers.length,0);
  db.stickers.bind(bot.id,sticker.stickerId,true);
  await sync.sync();
  assert.equal(sync.stickers[0]!.description,'A relaxed orange cat');
});

test('sticker tools are conditional and sticker preparation bypasses TTS', async t=>{
  const dir=await mkdtemp(join(tmpdir(),'nekodock-sticker-tools-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const config={home:dir,workspace:dir,model:'fixture',baseUrl:'http://example.invalid',api:'openai-completions' as const,contextWindow:200000,compactLimit:160000,maxOutputTokens:8192,supportsImages:false,supportsReasoning:false,allowCommands:false,allowFileWrites:false,persona:'',targetType:'private' as const};
  assert.equal(createPiTools(config,async()=>{}).some(tool=>tool.name==='search_stickers'),false);
  assert.equal(createPiTools({...config,stickerEnabled:true},async()=>{}).some(tool=>tool.name==='search_stickers'),true);
  assert.equal(createPiTools({...config,stickerEnabled:true},async()=>{},undefined,undefined,undefined,undefined,{collect:async()=>{}}).some(tool=>tool.name==='collect_sticker'),false);
  assert.throws(()=>validateReplyRequest({messages:[{type:'sticker',stickerId:'cat',replyTo:'1'}]}));
  assert.throws(()=>prepareReplyParts([{type:'sticker',stickerId:'unknown'}],{replyMaxChars:100,sender:{} as MessageSender,logger},1),/disabled/);
  const db=new ConsoleDatabase(join(dir,'console.sqlite3'),join(dir,'key'));
  const bot=db.createBot({name:'Fixture',targetType:'group',targetId:'1001',config:{stickerEnabled:true}});
  const sticker=db.stickers.create({name:'cat',content:png},bot.id);
  const sync=new StickerSync({dataDir:join(dir,'worker'),logger,fetchManifest:async()=>db.stickers.workerManifest(bot.id),fetchBlob:async sha=>({content:db.stickers.blobForBot(bot.id,sha).toString('base64')})});
  t.after(async()=>{await sync.close();db.close();});await sync.sync();
  const parts=prepareReplyParts([{type:'sticker',stickerId:sticker.stickerId}],{replyMaxChars:100,logger,stickers:sync,voiceReplyEnabled:true,voiceReplyProbability:1,
    speech:{async synthesize(){throw new Error('Sticker must bypass TTS');}} as unknown as import('../src/tts.js').SpeechProvider,
    sender:{sendSticker:async()=>{},sendVoice:async()=>{}} as unknown as MessageSender},1);
  assert.equal(typeof parts[0]==='object'&&parts[0].type,'sticker');
  assert.throws(()=>sync.resolve('does-not-exist'),/unavailable/);
});

test('stopping a sticker reply waits for its ACK and cancels queued parts; unconfirmed attempts never replay', {timeout:10000}, async t=>{
  const dir=await mkdtemp(join(tmpdir(),'nekodock-sticker-cancel-'));
  const db=new ConsoleDatabase(join(dir,'console.sqlite3'),join(dir,'key'));
  const bot=db.createBot({name:'Fixture',targetType:'group',targetId:'1001',config:{stickerEnabled:true}});
  const sticker=db.stickers.create({name:'cat',content:png},bot.id);
  const sync=new StickerSync({dataDir:join(dir,'worker'),logger,fetchManifest:async()=>db.stickers.workerManifest(bot.id),fetchBlob:async sha=>({content:db.stickers.blobForBot(bot.id,sha).toString('base64')})});await sync.sync();
  const store=new BridgeStore(join(dir,'bridge.sqlite3'),{type:'group',id:'1001'}),controller=new AbortController();
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});let sends=0;
  const unexpected=async()=>{throw new Error('Unexpected sender');};
  const processor=new Processor({store,agent:{async run(batch,_session,_onSession,_signal,replies){
    await replies!.send({messages:Array.from({length:batch.throughSeq===1?2:1},()=>({type:'sticker' as const,stickerId:sticker.stickerId}))});return{messages:[]};
  }},sender:{sendText:unexpected,sendImage:unexpected,sendMessage:unexpected,async sendSticker(_file,_summary,signal){sends++;if(sends===1){await gate;assert.equal(signal.aborted,false);return{messageId:'confirmed-sticker'};}throw Object.assign(new Error('ACK timeout'),{deliveryStatus:'unconfirmed'});}},
    logger,batchSize:20,replyMaxChars:1500,retryMs:1,workspace:dir,imageMaxBytes:5*1024*1024,imageTimeoutMs:1000,stickers:sync,stickerMaxPerRun:2});
  const running=processor.run(controller.signal);
  t.after(async()=>{release();controller.abort();await running;await sync.close();store.close();db.close();await rm(dir,{recursive:true,force:true});});
  const until=async(check:()=>boolean)=>{const end=Date.now()+5000;while(!check()){assert.ok(Date.now()<end);await delay(5);}};
  const insert=(id:number)=>{store.insert({messageId:String(id),senderId:'101',senderName:'User',time:id,text:'test',replyTo:null,trigger:true,rawJson:'{}'});processor.notify();};
  insert(1);await until(()=>sends===1);
  const stopped=processor.cancelRun(processor.activeRun!.runId);let done=false;void stopped.then(()=>{done=true;});
  await delay(10);assert.equal(done,false);release();assert.equal(await stopped,'cancelled');
  assert.equal(sends,1);assert.equal(store.getCursor(),1);
  insert(2);await until(()=>store.getCursor()===2);
  assert.equal(sends,2);
  assert.ok(store.recorder.pending(200).some(event=>event.type==='delivery.failed'&&event.payload.status==='unconfirmed'));
  await delay(20);assert.equal(sends,2);
});

test('pure incoming stickers remain background context without random sampling or Jev', t=>{
  const store=new BridgeStore(':memory:',{type:'group',id:'1001'});t.after(()=>store.close());let judged=0,sampled=0;
  const event={post_type:'message',message_type:'group',group_id:'1001',self_id:'999',user_id:'101',message_id:'sticker-in',time:1,message:[{type:'image',data:{sub_type:1,url:'https://gchat.qpic.cn/synthetic.gif'}}]};
  handleIncomingEvent(event,{target:{type:'group',id:'1001'},randomReplyProbability:1,random:()=>{sampled++;return 0;},store,processor:{notify(){}},sender:{async sendText(){}},logger,signal:new AbortController().signal,replyDecision:{enqueue(){judged++;}}});
  assert.equal(judged,0);assert.equal(sampled,0);assert.equal(store.peekPendingBatch(),null);
  assert.equal(store.recorder.pending().find(item=>item.type==='message.received')!.payload.hasSticker,true);
  assert.deepEqual(imageSources(JSON.stringify(event)),[]);
  assert.deepEqual(incomingImageSources(JSON.stringify(event)),[{index:64,source:'https://gchat.qpic.cn/synthetic.gif',sourceKey:'sticker:s0'}]);
});

test('chat collection rejects historical and non-trigger request messages before contacting Console', { timeout: 20000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'nekodock-sticker-collection-sources-'));
  const workspace = join(dir, 'workspace'); await mkdir(workspace);
  const failures: unknown[] = [], collected: string[] = [];
  const server = createServer((request, response) => { void (async () => {
    let body = ''; for await (const chunk of request) body += String(chunk);
    const call = decodeModelCall(request.url ?? '', request.headers.authorization, JSON.parse(body));
    const requestArgs = { targetMessageId: 'quoted-sticker', name: 'synthetic-cat', description: 'A surprised cat', tags: ['cat'] };
    if (!call.results.length) respond(call, response, [{ name: 'collect_sticker', arguments: { ...requestArgs, sourceMessageId: 'historical-request' } }]);
    else if (call.results.length === 1) {
      assert.match(JSON.stringify(call.results.at(-1)), /current reply-target human/);
      respond(call, response, [{ name: 'collect_sticker', arguments: { ...requestArgs, sourceMessageId: 'passive-message' } }]);
    } else if (call.results.length === 2) {
      assert.match(JSON.stringify(call.results.at(-1)), /current reply-target human/);
      respond(call, response, [{ name: 'collect_sticker', arguments: { ...requestArgs, sourceMessageId: 'current-request' } }]);
    } else if (call.results.length === 3) {
      assert.match(JSON.stringify(call.results.at(-1)), /saved/);
      respond(call, response, [{ name: 'send_message', arguments: { messages: [{ type: 'text', text: 'Saved the sticker.' }] } }]);
    } else respond(call, response, 'Done.');
  })().catch(error => { failures.push(error); response.writeHead(500); response.end('{}'); }); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(dir, { recursive: true, force: true }); });
  const runner = new PiRunner({ home: join(dir, 'pi'), workspace, model: 'fixture', baseUrl: `http://127.0.0.1:${address.port}/v1`, api: 'openai-completions', apiKey: 'synthetic',
    contextWindow: 200000, compactLimit: 160000, maxOutputTokens: 8192, supportsImages: false, supportsReasoning: false, allowCommands: false, allowFileWrites: false,
    persona: '', targetType: 'group', timeoutMs: 15000, logger, stickerEnabled: true, stickerCollectEnabled: true,
    collectSticker: async request => { collected.push(request.sourceMessageId); return { saved: true }; } });
  const batch: PendingBatch = { throughSeq: 2, replyAllowed: true, replies: null, nextReplyIndex: 0,
    messages: ['passive-message', 'current-request'].map((messageId, index) => ({ seq: index + 1, messageId, senderId: '101', senderName: 'User', time: index + 1,
      text: index ? 'Collect the quoted sticker' : 'Earlier group conversation', replyTo: 'quoted-sticker', trigger: index === 1, rawJson: '{}' })) };
  await runner.run(batch, null, () => {}, new AbortController().signal, { send: async () => ({ accepted: true }) });
  assert.deepEqual(failures, []);
  assert.deepEqual(collected, ['current-request']);
});
