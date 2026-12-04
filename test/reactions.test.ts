import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {normalizeReactionEmoji,parseReactionNotice,reactionLabel} from '../src/reaction-contract.js';
import {BridgeStore} from '../src/store.js';
import {Processor} from '../src/processor.js';
import {createPiTools} from '../src/pi-tools.js';
import {loadConfig} from '../src/config.js';
import {defaultSettings,settingsToEnv,validateSettings} from '../src/console/settings.js';
import type {AgentRunner,IncomingMessage,MessageSender} from '../src/types.js';
const message=(id='1',trigger=true):IncomingMessage=>({messageId:id,senderId:'2001',senderName:'Example',time:1,text:'A synthetic message',replyTo:null,trigger,rawJson:'{}'});
const notice=(user='2001',action='add',count=1,emoji='128077')=>({post_type:'notice',notice_type:'group_msg_emoji_like',sub_type:action,group_id:'1001',self_id:'999',user_id:user,message_id:'1',time:10,likes:[{emoji_id:emoji,count}]});
const target={type:'group' as const,id:'1001'};
const logger={info(){},warn(){},error(){}};
async function until(check:()=>boolean){for(let i=0;i<500;i++){if(check())return;await delay(5);}assert.fail('Expected condition timed out');}

test('reaction whitelist accepts basic Unicode, aliases and native IDs while rejecting compound and invented values',()=>{
  assert.equal(normalizeReactionEmoji('👍').emojiId,'128077');assert.equal(normalizeReactionEmoji('❤️').emojiId,'10084');
  assert.equal(normalizeReactionEmoji('thumbs_up').emojiId,'128077');assert.equal(normalizeReactionEmoji('76').emojiId,'76');assert.equal(normalizeReactionEmoji('doge').emojiId,'179');
  for(const value of ['999999','👨‍👩‍👧','👍🏽','👍️️','<svg>',''])assert.throws(()=>normalizeReactionEmoji(value),/Unsupported/);
});
test('question reactions normalize to the QQ-supported ID while legacy history keeps its original label',()=>{
  for(const input of ['question','❓','❓️','❔','❔️','10068'])assert.deepEqual(normalizeReactionEmoji(input),{emojiId:'10068',emoji:'❔'});
  assert.throws(()=>normalizeReactionEmoji('10067'),/Unsupported/);
  assert.equal(reactionLabel('10068'),'❔');
  assert.equal(reactionLabel('10067'),'❓');
});
test('private settings project no reaction access and Jev threshold / action bounds validate',()=>{
  const config=validateSettings({reactionEnabled:true,reactionJevEnabled:true});
  const privateConfig=loadConfig(settingsToEnv(config,{type:'private',id:'1001'}));assert.equal(privateConfig.reactions.enabled,false);assert.equal(privateConfig.reactions.jevEnabled,false);
  assert.throws(()=>validateSettings({replyMode:'jev',replyJudgeApiKey:'synthetic-key',reactionEnabled:true,reactionJevEnabled:true,reactionThreshold:.7}),/下限/);
  assert.doesNotThrow(()=>validateSettings({replyMode:'jev',replyJudgeApiKey:'synthetic-key',reactionEnabled:false,reactionJevEnabled:true,reactionThreshold:.7,replyJudgeThreshold:.6}));
  assert.doesNotThrow(()=>validateSettings({replyMode:'random',reactionEnabled:true,reactionJevEnabled:true,reactionThreshold:.7,replyJudgeThreshold:.6}));
  assert.throws(()=>validateSettings({reactionMaxPerRun:11}),/上限/);assert.throws(()=>validateSettings({stickerMaxPerRun:6}),/上限/);
  assert.equal(defaultSettings().reactionEnabled,false);
});
test('repeated reaction notices update absolute counts and own state without inserting chat or triggering work',()=>{
  const store=new BridgeStore(':memory:',target);try{store.insert(message('1',false));
    for(const raw of [notice('2001','add',1),notice('2002','add',2),notice('999','add',3),notice('2001','remove',2)]){const event=parseReactionNotice(raw,target);assert.ok(event);store.applyReactionNotice(event);}
    assert.deepEqual(store.reactions.list('1'),[{emojiId:'128077',emoji:'👍',count:2,selfReacted:true}]);
    store.applyReactionNotice(parseReactionNotice(notice('999','remove',1),target)!);assert.equal(store.reactions.list('1')[0]!.selfReacted,false);
    assert.equal(store.getMessage('1')!.trigger,false);assert.equal(store.peekPendingBatch(),null);assert.equal(store.openOrCreateBatch(50),null);
    assert.equal(parseReactionNotice(notice(),{type:'private',id:'1001'}),null);
    assert.equal(parseReactionNotice(notice(),{type:'group',id:'1002'}),null);
    assert.equal(store.recorder.pending(100).filter(item=>item.type==='message.reactions.updated').length,5);
  }finally{store.close();}
});
test('reaction-only round persists ACKs, deduplicates add, rejects invalid targets and enforces per-run quota',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'nekodock-reaction-')),store=new BridgeStore(join(dir,'bridge.sqlite3'),target),controller=new AbortController();
  let requests=0,finished=false,failure:unknown;
  const sender:MessageSender={async sendText(){assert.fail('Reaction-only turn must not send text');},async sendImage(){assert.fail();},async sendMessage(){assert.fail();},async reactMessage(id,emoji,set){requests++;assert.equal(id,'1');assert.equal(emoji,'128077');assert.equal(set,true);}};
  const agent:AgentRunner={async run(_batch,_session,_onSession,_signal,tools){try{
    assert.ok(tools?.reactMessage);assert.equal((await tools.reactMessage({messageId:'1',emoji:'👍'})).status,'sent');
    assert.equal((await tools.reactMessage({messageId:'1',emoji:'thumbs_up'})).idempotent,true);
    await assert.rejects(tools.reactMessage({messageId:'missing',emoji:'👍'}),/existing/);
    await assert.rejects(tools.reactMessage({messageId:'1',emoji:'😂'}),/limit/);
    await assert.rejects(tools.reactMessage({messageId:'1',emoji:'999999'}),/Unsupported/);
  }catch(error){failure=error;}finished=true;return {messages:[]};}};
  store.insert(message());const processor=new Processor({store,agent,sender,logger,batchSize:50,replyMaxChars:1000,retryMs:1,workspace:dir,imageMaxBytes:1024,imageTimeoutMs:100,reactions:{enabled:true,maxPerRun:1}});
  const run=processor.run(controller.signal);try{await until(()=>finished&&store.getCursor()===1);assert.equal(failure,undefined);assert.equal(requests,1);assert.equal(store.reactions.list('1')[0]!.selfReacted,true);assert.equal(store.recorder.pending(100).filter(item=>item.type==='reaction.updated').length,2);}finally{controller.abort();await run;store.close();rmSync(dir,{recursive:true,force:true});}
});
test('unconfirmed reaction is terminal and no notice retries it',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'nekodock-reaction-failure-')),store=new BridgeStore(join(dir,'bridge.sqlite3'),target),controller=new AbortController();let requests=0,finished=false;
  store.insert(message());const processor=new Processor({store,agent:{async run(_b,_s,_o,_signal,tools){const result=await tools!.reactMessage!({messageId:'1',emoji:'👍'});assert.equal(result.status,'unconfirmed');finished=true;return {messages:[]};}},sender:{async sendText(){},async sendImage(){},async sendMessage(){},async reactMessage(){requests++;throw Object.assign(new Error('No ACK'),{deliveryStatus:'unconfirmed'});}},logger,batchSize:50,replyMaxChars:1000,retryMs:1,workspace:dir,imageMaxBytes:1024,imageTimeoutMs:100,reactions:{enabled:true,maxPerRun:3}});
  const running=processor.run(controller.signal);try{await until(()=>finished&&store.getCursor()===1);store.applyReactionNotice(parseReactionNotice(notice(),target)!);await delay(20);assert.equal(requests,1);}finally{controller.abort();await running;store.close();rmSync(dir,{recursive:true,force:true});}
});

test('same-second ACK and notices keep exact aggregate counts in either order',()=>{
  const store=new BridgeStore(':memory:',target);try{
    const time=Math.floor(Date.now()/1000),own=parseReactionNotice({...notice('999','add',1),time},target)!;
    store.applyReactionNotice(own);store.reactions.self('1','128077',true);assert.equal(store.reactions.list('1')[0]!.count,1,'own notice before ACK must not double count');
    store.applyReactionNotice({...own,userId:'2001',likes:[{emojiId:'128077',count:2}]});assert.equal(store.reactions.list('1')[0]!.count,2,'another user in the ACK second updates absolute count');
    store.reactions.self('1','128514',true);store.applyReactionNotice({...own,userId:'2002',likes:[{emojiId:'128514',count:2}]});assert.equal(store.reactions.list('1').find(item=>item.emojiId==='128514')!.count,2);
  }finally{store.close();}
});

test('reaction tools require a group opt-in and cannot reach a prior conversation',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'nekodock-reaction-owner-')),store=new BridgeStore(join(dir,'bridge.sqlite3'),target),controller=new AbortController();let finished=false,failure:unknown;
  const config={home:dir,workspace:dir,model:'synthetic',baseUrl:'https://example.test',api:'openai-responses' as const,contextWindow:200000,compactLimit:160000,maxOutputTokens:8192,supportsImages:false,supportsReasoning:false,allowCommands:false,allowFileWrites:false,persona:'',targetType:'group' as const,reactionEnabled:true};
  const callbacks={reactMessage:async()=>({status:'sent'})};
  assert.ok(createPiTools(config,async()=>{},undefined,undefined,callbacks).some(tool=>tool.name==='react_message'));
  assert.equal(createPiTools({...config,targetType:'private'},async()=>{},undefined,undefined,callbacks).some(tool=>tool.name==='react_message'),false);
  assert.equal(createPiTools({...config,reactionEnabled:false},async()=>{},undefined,undefined,callbacks).some(tool=>tool.name==='react_message'),false);
  store.insert(message('old',false));store.recorder.reset(1,'synthetic-reset');store.insert(message('current'));
  const processor=new Processor({store,agent:{async run(_b,_s,_o,_signal,tools){try{await assert.rejects(tools!.reactMessage!({messageId:'old',emoji:'👍'}),/existing/);}catch(error){failure=error;}finished=true;return {messages:[]};}},sender:{async sendText(){},async sendImage(){},async sendMessage(){},async reactMessage(){assert.fail('Old conversation target must not reach sender');}},logger,batchSize:50,replyMaxChars:1000,retryMs:1,workspace:dir,imageMaxBytes:1024,imageTimeoutMs:100,reactions:{enabled:true,maxPerRun:3}});
  const running=processor.run(controller.signal);try{await until(()=>finished&&store.getCursor()===2);assert.equal(failure,undefined);}finally{controller.abort();await running;store.close();rmSync(dir,{recursive:true,force:true});}
});

test('stop current reply waits for an in-flight reaction ACK and cancels later actions',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'nekodock-reaction-cancel-')),store=new BridgeStore(join(dir,'bridge.sqlite3'),target),controller=new AbortController();let started=false,release!:()=>void;const ack=new Promise<void>(resolve=>{release=resolve;});
  store.insert(message());const processor=new Processor({store,agent:{async run(_b,_s,_o,_signal,tools){await tools!.reactMessage!({messageId:'1',emoji:'👍'});return {messages:[]};}},sender:{async sendText(){},async sendImage(){},async sendMessage(){},async reactMessage(_id,_emoji,_set,signal){started=true;await ack;assert.equal(signal.aborted,false,'in-flight ACK uses the delivery lifetime');}},logger,batchSize:50,replyMaxChars:1000,retryMs:1,workspace:dir,imageMaxBytes:1024,imageTimeoutMs:100,reactions:{enabled:true,maxPerRun:3}});
  const running=processor.run(controller.signal);try{await until(()=>started);let done=false;const stopping=processor.cancelRun(processor.activeRun!.runId);void stopping.then(()=>{done=true;});await delay(10);assert.equal(done,false);release();assert.equal(await stopping,'cancelled');assert.equal(store.reactions.list('1')[0]!.selfReacted,true);assert.equal(store.recorder.pending(100).filter(event=>event.type==='reaction.updated'&&event.payload.status==='sent').length,1);}finally{release();controller.abort();await running;store.close();rmSync(dir,{recursive:true,force:true});}
});

test('reaction notices support NapCat is_add booleans, handle clock skew, clear self state on zero count, and ignore unknown messages',()=>{
  assert.equal(normalizeReactionEmoji('THUMBS_UP').emojiId,'128077');
  const addByBool=parseReactionNotice({post_type:'notice',notice_type:'group_msg_emoji_like',is_add:true,group_id:'1001',self_id:'999',user_id:'2001',message_id:'1',time:100,likes:[{emoji_id:'128077',count:1}]},target);
  const removeByBool=parseReactionNotice({post_type:'notice',notice_type:'group_msg_emoji_like',is_add:false,group_id:'1001',self_id:'999',user_id:'999',message_id:'1',time:101,likes:[{emoji_id:'128077',count:0}]},target);
  assert.equal(addByBool?.action,'add');assert.equal(removeByBool?.action,'remove');
  const store=new BridgeStore(':memory:',target);try{
    store.insert(message('1',false));
    store.reactions.self('1','128077',true);
    // Notice timestamp from NapCat is earlier than Worker local clock, but should still apply because notice_time starts at 0.
    store.applyReactionNotice({...addByBool!,time:1,likes:[{emojiId:'128077',count:3}]});
    assert.deepEqual(store.reactions.list('1'),[{emojiId:'128077',emoji:'👍',count:3,selfReacted:true}]);
    // Count reaching 0 clears selfReacted even if userId differs.
    store.applyReactionNotice({...addByBool!,time:2,userId:'2002',action:'remove',likes:[{emojiId:'128077',count:0}]});
    assert.deepEqual(store.reactions.list('1'),[]);
    // Unknown message IDs do not emit orphaned message.reactions.updated timeline events.
    const before=store.recorder.pending(100).length;
    store.applyReactionNotice({...addByBool!,messageId:'unknown-msg',time:3});
    assert.equal(store.recorder.pending(100).length,before);
  }finally{store.close();}
});

test('lightweight reaction turn enforces target message, add-only constraint, itemId correlation and cross-run idempotency',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'nekodock-reaction-light-')),store=new BridgeStore(join(dir,'bridge.sqlite3'),target),controller=new AbortController();
  let sends=0,runs=0,failure:unknown;
  const sender:MessageSender={async sendText(){assert.fail();},async sendImage(){assert.fail();},async sendMessage(){assert.fail();},async reactMessage(){sends++;}};
  store.insert(message('1',false));store.insert(message('2',false));
  const processor=new Processor({store,agent:{async run(){return {messages:[]};},async runReaction(_message,_signal,replies,observer){
    try{
      runs++;
      observer?.({type:'tool.started',itemId:'react-item-1',payload:{tool:'react_message',arguments:{messageId:'1',emoji:'👍'}}});
      await assert.rejects(replies.reactMessage!({messageId:'2',emoji:'👍'}),/only react to the selected target/);
      await assert.rejects(replies.reactMessage!({messageId:'1',emoji:'👍',action:'remove'}),/only permit action add/);
      const first=await replies.reactMessage!({messageId:'1',emoji:'👍'});
      assert.equal(first.status,'sent');
      if(runs===2)assert.equal(first.idempotent,true);
      observer?.({type:'tool.completed',itemId:'react-item-1',payload:{tool:'react_message',status:'completed',result:first}});
    }catch(error){failure=error;}
  }},sender,logger,batchSize:50,replyMaxChars:1000,retryMs:1,workspace:dir,imageMaxBytes:1024,imageTimeoutMs:100,reactions:{enabled:true,maxPerRun:3,cooldownMs:0}});
  const running=processor.run(controller.signal);
  try{
    assert.equal(processor.queueLightReaction('1'),true);
    await until(()=>runs===1&&store.recorder.pending(100).some(event=>event.type==='run.completed'));
    assert.equal(failure,undefined);
    assert.equal(sends,1);
    const events=store.recorder.pending(100);
    assert.ok(events.some(event=>event.type==='tool.started'&&event.itemId==='react-item-1'));
    assert.ok(events.some(event=>event.type==='tool.completed'&&event.itemId==='react-item-1'));
    // Second run attempting the same add on '1' hits cross-run idempotency via ReactionStore.
    assert.equal(processor.queueLightReaction('1'),true);
    await until(()=>runs===2&&store.recorder.pending(100).filter(event=>event.type==='run.completed').length===2);
    assert.equal(failure,undefined);
    assert.equal(sends,1);
  }finally{controller.abort();await running;store.close();rmSync(dir,{recursive:true,force:true});}
});
