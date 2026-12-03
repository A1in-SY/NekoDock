import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { sanitizeInspection, boundContextSnapshot } from '../src/context-inspector.js';
import { ContextInspectorUpload } from '../src/context-inspector-upload.js';
import type { ContextSnapshot } from '../src/context-inspector-contract.js';
import type { PiStart } from '../src/pi-protocol.js';
import { PiInspection } from '../src/pi-inspection.js';
import { normalizeContext } from '@earendil-works/pi-ai';

const fixture=():ContextSnapshot=>({schemaVersion:1,operation:'run',runId:'synthetic-run',requestIndex:1,configRevision:3,
  model:'synthetic-model',api:'openai-responses',thinkingLevel:'off',supportsImages:true,startedAt:1,durationMs:10,status:'completed',
  contextWindow:32000,estimatedTokens:400,contextOccupancy:0.0125,systemPrompt:'system instruction',sections:[],skills:[],tools:[],
  messages:[{index:1,role:'user',content:'old'.repeat(80_000),estimatedTokens:100,source:'history'},
    {index:2,role:'user',content:'temporary memory',estimatedTokens:10,source:'temporary_memory'},
    {index:3,role:'user',content:'current input',estimatedTokens:10,source:'new_input'}],memory:{core:[{content:'profile'}]}});

test('inspection scrubs credentials, media, cookies and signatures recursively without mutating real input',()=>{
  const image=Buffer.from([137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82,0,0,0,2,0,0,0,3]).toString('base64');
  const original={system:'Bearer opaque-token sk-synthetic th-synthetic proxy-pass search-secret embedding-secret',
    messages:[{type:'image',data:image,mimeType:'image/png'},
      {type:'thinking',thinking:'reasoning',signature:'opaque-signature',encrypted_content:'encrypted-reasoning'},
      {text:'Cookie: session=private-cookie; another=private-cookie-two\nremaining'},
      {text:JSON.stringify({signature:'nested-signature',authorization:'Bearer second-token',text:'retained'})},
      {text:`image data:image/png;base64,${image}`}],
    apiKey:'private-key',password:'private-password',url:'https://user:proxy-password@example.test/x'};
  const before=JSON.stringify(original),safe=sanitizeInspection(original,['proxy-pass','search-secret','embedding-secret']);
  const output=JSON.stringify(safe);
  for(const forbidden of ['opaque-token','sk-synthetic','th-synthetic','proxy-pass','search-secret','embedding-secret',image,
    'opaque-signature','encrypted-reasoning','private-cookie','nested-signature','second-token','private-key','private-password','proxy-password']) {
    assert.ok(!output.includes(forbidden),forbidden);
  }
  assert.match(output,/retained/);assert.match(output,/remaining/);
  assert.deepEqual(safe.messages[0],{type:'image',mimeType:'image/png',byteLength:24,width:2,height:3,omitted:true});
  assert.equal(JSON.stringify(original),before);
  assert.equal(sanitizeInspection(' { "messageId" : "synthetic" } '),' { "messageId" : "synthetic" } ');
  assert.ok(!JSON.stringify(sanitizeInspection({type:'image',data:image,mimeType:'image/configured-secret'},['configured-secret'])).includes('configured-secret'));
});

test('size bound trims historical bodies while preserving system, recall and new input',()=>{
  const input=fixture(),safe=boundContextSnapshot(input,4096);
  assert.ok(Buffer.byteLength(JSON.stringify(safe))<=4096);
  assert.equal(safe.truncated,true);assert.equal(safe.messages[0]!.truncated,true);
  assert.equal(safe.messages[0]!.originalLength,240000);
  assert.equal(safe.systemPrompt,input.systemPrompt);assert.deepEqual(safe.memory,input.memory);
  assert.deepEqual(safe.messages.slice(1),input.messages.slice(1));
  assert.equal(input.messages[0]!.truncated,undefined);
  input.systemPrompt='protected'.repeat(1000);
  assert.throws(()=>boundContextSnapshot(input,4096),/PROTECTED_CONTENT/);
});

test('inspection scrubs quoted sensitive assignments in tool text and nested escaped JSON fragments',()=>{
  const secrets=['synthetic signature with "quoted" detail\\','synthetic encrypted "payload"\\'];
  const value={signature:secrets[0],encrypted_content:secrets[1],retained:'visible neighboring field'};
  let encoded=JSON.stringify(value);
  for(let depth=0;depth<4;depth++) {
    const input=`Synthetic tool output: ${encoded}`;
    const safe=sanitizeInspection(input);
    assert.ok(!safe.includes('synthetic signature'),`signature at depth ${depth}`);
    assert.ok(!safe.includes('synthetic encrypted'),`encrypted content at depth ${depth}`);
    assert.ok(safe.includes('visible neighboring field'),`neighbor at depth ${depth}`);
    encoded=JSON.stringify(encoded);
  }
  const text="signature='synthetic-single-quoted' encrypted_content=synthetic-unquoted retained=visible";
  assert.ok(!sanitizeInspection(text).includes('synthetic-'));
  assert.ok(sanitizeInspection(text).includes('retained=visible'));
});

test('oversized JSON tool results cannot retain signatures after head and tail truncation',()=>{
  const content=JSON.stringify({padding:'x'.repeat(8*1024*1024),signature:'synthetic-large-signature',encrypted_content:'synthetic-large-encrypted',retained:'visible tail'});
  const input=fixture();
  input.messages[0]!.role='toolResult';input.messages[0]!.content=[{type:'text',text:content}];
  const sanitized=sanitizeInspection(input),serialized=JSON.stringify(sanitized);
  assert.ok(!serialized.includes('synthetic-large-signature'));
  assert.ok(!serialized.includes('synthetic-large-encrypted'));
  const bounded=boundContextSnapshot(sanitized,4096),stored=JSON.stringify(bounded);
  assert.equal(bounded.truncated,true);assert.equal(bounded.messages[0]!.truncated,true);
  assert.ok(Buffer.byteLength(stored)<=4096);assert.ok(stored.includes('visible tail'));
  assert.ok(!stored.includes('synthetic-large-signature'));assert.ok(!stored.includes('synthetic-large-encrypted'));
  assert.ok(JSON.stringify(input).includes('synthetic-large-signature'));
});

test('offline inspection transport neither blocks callers nor exposes unsafe records',async()=>{
  const uploads:unknown[]=[],warnings:string[]=[];
  const logger={info:()=>{},warn:(line:string)=>warnings.push(line),error:()=>{}};
  const upload=new ContextInspectorUpload({url:'https://console.example.test',botId:'synthetic-bot',token:'synthetic-worker-token',dataDir:'/tmp/synthetic'},
    logger,['configured-secret'],async(_identity,_path,body)=>{uploads.push(body);throw new Error('offline');});
  const input=fixture();input.systemPrompt='configured-secret Bearer synthetic-token';
  upload.context(input);
  assert.equal(uploads.length,0);
  await nextTurn();await nextTurn();
  assert.equal(uploads.length,1);assert.ok(!JSON.stringify(uploads).includes('configured-secret'));
  assert.ok(!JSON.stringify(uploads).includes('synthetic-token'));
  assert.ok(warnings.some(line=>line.includes('upload_failed')));
  await upload.close();
});

test('a permanently rejected observation cannot block later request snapshots',async()=>{
  const paths:string[]=[];
  const upload=new ContextInspectorUpload({url:'https://console.example.test',botId:'synthetic-bot',token:'synthetic-token',dataDir:'/tmp/synthetic'},
    {info:()=>{},warn:()=>{},error:()=>{}},[],async(_identity,path)=>{
      paths.push(path);if(path==='reply-decisions')throw new Error('Management request failed (400).');return {ok:true};
    });
  upload.decision({schemaVersion:1,decisionId:'synthetic-decision',configRevision:1,startedAt:1,durationMs:1,model:'synthetic',threshold:.7,status:'cancelled',candidates:[]});
  upload.context(fixture());
  await nextTurn();await nextTurn();
  assert.deepEqual(paths,['reply-decisions','context-snapshots']);await upload.close();
});

test('prepared current inputs stay protected after internal context markers are removed',()=>{
  const current={messages:[{messageId:'current',text:'current user text'}],replyTargetMessageIds:['current']};
  const start:PiStart={type:'start',operation:'run',session:null,prompt:JSON.stringify({...current,contextBatch:{batchId:'internal'}}),system:'synthetic system',images:[],
    config:{home:'/tmp/synthetic',workspace:'/tmp/synthetic',model:'synthetic',baseUrl:'https://model.example.test',api:'openai-responses',
      contextWindow:32000,compactLimit:24000,maxOutputTokens:2000,supportsImages:false,supportsReasoning:false,allowCommands:false,allowFileWrites:false,persona:'',targetType:'group'},
    inspection:{runId:'current-run',configRevision:1,requestIndexOffset:0,secrets:[]}};
  const snapshots:ContextSnapshot[]=[];
  const capture=new PiInspection(start,[],snapshot=>snapshots.push(snapshot),()=>assert.fail('unexpected capture failure'));
  capture.request(normalizeContext({systemPrompt:start.system,messages:[{role:'user',timestamp:1,content:JSON.stringify(current)}]}),'off').finish('completed');
  assert.equal(snapshots[0]!.messages[0]!.source,'new_input');assert.equal(snapshots[0]!.messages[0]!.isNewInput,true);
  assert.deepEqual(snapshots[0]!.messages[0]!.replyTargetMessageIds,['current']);
  capture.request(normalizeContext({systemPrompt:start.system,messages:[{role:'user',timestamp:1,content:JSON.stringify(current)+'\n[Image could not be included.]'}]}),'off').finish('completed');
  assert.equal(snapshots[1]!.messages[0]!.source,'new_input');
});
