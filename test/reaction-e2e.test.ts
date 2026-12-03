import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {createConsole} from '../src/console/server.js';
import {DockerClient} from '../src/console/docker.js';
import {piFixture,respond,bindHost,requestHost,delay} from './fixtures/pi-e2e.js';

test('managed reaction-only model tool round and inbound state sync stay text-silent', {timeout:30000},async t=>{
  const f=await piFixture(t,(call,response)=>{
    if(call.results.length){const result=JSON.parse(String(call.results.at(-1)!.output));assert.equal(result.status,'sent');respond(call,response,'');return;}
    const names=call.body.tools.map((tool:{name:string})=>tool.name);assert.ok(names.includes('react_message'));
    respond(call,response,[{name:'react_message',arguments:{messageId:'synthetic-target',emoji:'👍'}}]);
  });
  const dir=await mkdtemp(join(tmpdir(),'nekodock-reaction-console-'));
  const app=await createConsole({dataDir:dir,timers:false,staticDir:'/nonexistent',docker:new DockerClient({socketPath:'unused',image:'unused',network:'unused',consoleUrl:'unused'})});
  t.after(async()=>{await app.app.close();await rm(dir,{recursive:true,force:true});});await app.app.listen({host:bindHost,port:0});
  const connection=app.db.createNapcatConnection({name:'Synthetic',wsUrl:f.localWsUrl});
  const bot=app.db.createBot({name:'Synthetic reaction',targetType:'group',targetId:'1001',connectionId:connection.id,config:{model:'synthetic-chat',baseUrl:f.modelUrl,memoryEnabled:false,reactionEnabled:true,voiceEnabled:false,allowCommands:false,allowFileWrites:false}});
  app.db.setDesiredState(bot.id,'running');app.db.setRuntime(bot.id,{state:'starting'});await app.gateway.reconcile();await f.waitFor(()=>app.gateway.getConnectionStatus(connection.id).online,'mock ready');
  const worker=await f.start('1001',{CONSOLE_URL:`http://${requestHost}:${(app.app.server.address() as AddressInfo).port}`,BOT_INSTANCE_ID:bot.id,WORKER_TOKEN:bot.workerToken});
  await f.waitFor(()=>app.gateway.getBotStatus(bot.id).channelConnected,'worker connected');f.send('synthetic-target');
  await f.waitFor(()=>f.complete(1),'reaction only completes');assert.equal(f.outgoing.length,1);assert.equal(f.outgoing[0]!.action,'set_msg_emoji_like');
  const params=f.outgoing[0]!.params as unknown as Record<string,unknown>;assert.deepEqual(params,{message_id:'synthetic-target',emoji_id:'128077',set:true});
  const before=f.calls.length;
  for(const [userId,subType,count] of [['501','add',2],['502','add',3],['501','remove',2]])f.broadcast({post_type:'notice',notice_type:'group_msg_emoji_like',sub_type:subType,group_id:'1001',self_id:'999',user_id:userId,message_id:'synthetic-target',time:Date.now()/1000,likes:[{emoji_id:'128077',count}]});
  await f.waitFor(()=>f.read('1001',db=>Number(db.prepare('SELECT count FROM message_reactions WHERE message_id=?').get('synthetic-target')?.count))===2,'all notices synchronize');await delay(50);assert.equal(f.calls.length,before);
  assert.equal(f.read('1001',db=>Number(db.prepare('SELECT COUNT(*) n FROM messages').get()!.n)),1);await f.stop(worker);
});

test('managed question reactions normalize aliases and both glyphs for add and remove while rejecting the old ID', {timeout:30000},async t=>{
  const cases=[{emoji:'question'},{emoji:'❓'},{emoji:'❔'},{emoji:'10067',invalid:true}];
  const f=await piFixture(t,(call,response)=>{
    const messageId=call.replyTargetMessageIds[0]!;
    const current=cases[Number(messageId.slice('question-'.length))]!;
    assert.ok(current);
    if(current.invalid){
      if(!call.results.length)respond(call,response,[{name:'react_message',arguments:{messageId,emoji:current.emoji}}]);
      else {assert.match(String(call.results.at(-1)!.output),/Unsupported reaction emoji/);respond(call,response,'');}
      return;
    }
    if(call.results.length){
      const result=JSON.parse(String(call.results.at(-1)!.output));
      assert.equal(result.status,'sent');
      assert.equal(result.emojiId,'10068');
      assert.equal(result.action,call.results.length===1?'add':'remove');
    }
    if(call.results.length===2){respond(call,response,'');return;}
    respond(call,response,[{name:'react_message',arguments:{messageId,emoji:current.emoji,action:call.results.length?'remove':'add'}}]);
  });
  const dir=await mkdtemp(join(tmpdir(),'nekodock-question-reaction-console-'));
  const app=await createConsole({dataDir:dir,timers:false,staticDir:'/nonexistent',docker:new DockerClient({socketPath:'unused',image:'unused',network:'unused',consoleUrl:'unused'})});
  t.after(async()=>{await app.app.close();await rm(dir,{recursive:true,force:true});});await app.app.listen({host:bindHost,port:0});
  const connection=app.db.createNapcatConnection({name:'Synthetic',wsUrl:f.localWsUrl});
  const bot=app.db.createBot({name:'Synthetic question reaction',targetType:'group',targetId:'1001',connectionId:connection.id,config:{model:'synthetic-chat',baseUrl:f.modelUrl,memoryEnabled:false,reactionEnabled:true,voiceEnabled:false,allowCommands:false,allowFileWrites:false}});
  app.db.setDesiredState(bot.id,'running');app.db.setRuntime(bot.id,{state:'starting'});await app.gateway.reconcile();await f.waitFor(()=>app.gateway.getConnectionStatus(connection.id).online,'mock ready');
  const worker=await f.start('1001',{CONSOLE_URL:`http://${requestHost}:${(app.app.server.address() as AddressInfo).port}`,BOT_INSTANCE_ID:bot.id,WORKER_TOKEN:bot.workerToken});
  await f.waitFor(()=>app.gateway.getBotStatus(bot.id).channelConnected,'worker connected');
  for(const [index,current] of cases.entries()){
    f.send(`question-${index}`,`Synthetic ${current.emoji} reaction request`);
    await f.waitFor(()=>f.complete(index+1),`question reaction ${current.emoji} completes`);
  }
  assert.deepEqual(f.outgoing.map(message=>({action:message.action,params:message.params})),cases.slice(0,3).flatMap((_current,index)=>[true,false].map(set=>({
    action:'set_msg_emoji_like',params:{message_id:`question-${index}`,emoji_id:'10068',set},
  }))));
  await f.stop(worker);
});

test('Jev middle interval exposes only one reaction tool and cooldown suppresses a second lightweight turn',{timeout:30000},async t=>{
  const f=await piFixture(t,(call,response)=>{
    assert.deepEqual(call.body.tools.map((tool:{name:string})=>tool.name),['react_message']);
    if(call.results.length){respond(call,response,'');return;}
    respond(call,response,[{name:'react_message',arguments:{messageId:'middle-score',emoji:'laugh'}}]);
  });
  let judged=0;
  const judge=createServer((request,response)=>{void(async()=>{let raw='';for await(const chunk of request)raw+=String(chunk);const input=JSON.parse(raw);judged++;response.writeHead(200,{'content-type':'application/json'});response.end(JSON.stringify({answers:Object.fromEntries(Object.keys(input.questions).map(key=>[key,{type:'noul',noul:.6}]))}));})();});
  await new Promise<void>(resolve=>judge.listen(0,bindHost,resolve));judge.unref();t.after(async()=>{judge.closeAllConnections();await new Promise<void>(resolve=>judge.close(()=>resolve()));});
  const worker=await f.start('1001',{REACTION_ENABLED:'true',REACTION_JEV_ENABLED:'true',REACTION_THRESHOLD:'0.45',REACTION_COOLDOWN_MS:'60000',REPLY_MODE:'jev',REPLY_JUDGE_BASE_URL:`http://${requestHost}:${(judge.address() as AddressInfo).port}`,REPLY_JUDGE_MODEL:'synthetic-judge',REPLY_JUDGE_API_KEY:'synthetic-key',REPLY_JUDGE_THRESHOLD:'0.7'});
  await f.waitFor(()=>f.connections>0,'worker connected');f.send('middle-score','A synthetic remark',false);await f.waitFor(()=>f.outgoing.length===1,'lightweight reaction');
  assert.equal(f.outgoing[0]!.action,'set_msg_emoji_like');await f.waitFor(()=>worker.logs.some(line=>line.includes('agent.run.completed')),'lightweight round finishes');
  f.send('cooldown-score','Another synthetic remark',false);await f.waitFor(()=>judged===2,'second judged');await delay(450);assert.equal(f.outgoing.length,1);assert.equal(f.calls.length,2);await f.stop(worker);
});
