import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import sharp from 'sharp';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { STICKER_LIMITS, type StickerRecord } from '../src/sticker-contract.js';
import { ConsoleDatabase } from '../src/console/database.js';
import { createConsole } from '../src/console/server.js';
import { DockerClient } from '../src/console/docker.js';
import { inspectSticker, stickerSnapshotHash } from '../src/sticker-package.js';
import { extractStickerZip, exportStickerZip } from '../src/sticker-zip.js';
import { stickerFirstFrame, suggestSticker } from '../src/console/sticker-routes.js';

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
const input=(name='synthetic-cat')=>({name,description:'合成示例猫',tags:['猫','开心'],group:'合成示例',content:png.toString('base64')});
function fixture(t:test.TestContext){const dir=mkdtempSync(join(tmpdir(),'stickers-')),path=join(dir,'console.sqlite3'),db=new ConsoleDatabase(path,join(dir,'master.key'));t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});const bot=db.createBot({name:'Synthetic Bot',targetType:'group',targetId:'10001',config:{stickerEnabled:true,stickerCollectEnabled:true}});return {dir,path,db,bot};}

test('sticker media supports all four formats, animation, and rejects disguised or oversized media',async()=>{
  for(const format of ['png','jpeg','gif','webp'] as const){const data=await sharp({create:{width:3,height:4,channels:4,background:'#ffaa00'}}).toFormat(format).toBuffer(),media=inspectSticker(data);assert.equal(media.width,3);assert.equal(media.height,4);assert.equal(media.mimeType,`image/${format}`);}
  const animated=await sharp({create:{width:2,height:4,channels:4,background:'#00ff00',pageHeight:2}}).gif({delay:[100,100],keepDuplicateFrames:true}).toBuffer();assert.equal(inspectSticker(animated).isAnimated,true);
  for(const bytes of [Buffer.from('<svg onload="alert(1)"></svg>'),Buffer.from('<html>image.png</html>'),Buffer.alloc(5*1024*1024+1),png.subarray(0,40)])assert.throws(()=>inspectSticker(bytes));
  const oversized=Buffer.from(png);oversized.writeUInt32BE(100_000,16);assert.throws(()=>inspectSticker(oversized),/尺寸/);
});

test('global stickers default to each instance with persistent per-instance exclusions and blob scope',t=>{
  const {db,bot,path}=fixture(t),other=db.createBot({name:'Other Bot',targetType:'group',targetId:'10002',config:{}});
  const global=db.stickers.create(input()),own=db.stickers.create(input('own-cat'),bot.id);
  assert.equal(db.stickers.botView(bot.id).sync.enabledCount,2);assert.equal(db.stickers.workerManifest(other.id).stickers.length,1);
  assert.deepEqual(db.stickers.listGlobal()[0]!.usedByBots,[bot.id,other.id].sort());
  db.stickers.bind(other.id,global.stickerId,false);const empty=db.stickers.workerManifest(other.id);assert.equal(empty.stickers.length,0);
  const manifest=db.stickers.workerManifest(bot.id);assert.equal(manifest.stickers.length,2);assert.equal(manifest.snapshotHash,stickerSnapshotHash(manifest.stickers));
  const updated=db.stickers.update(global.stickerId,{name:'renamed-cat'});assert.equal(updated.stickerId,global.stickerId);assert.notEqual(db.stickers.workerManifest(bot.id).snapshotHash,manifest.snapshotHash);assert.equal(db.stickers.workerManifest(other.id).snapshotHash,empty.snapshotHash);
  assert.throws(()=>db.stickers.get(own.stickerId,other.id),/不属于/);assert.throws(()=>db.stickers.blobForBot(other.id,global.sha256),/未在/);
  assert.throws(()=>db.stickers.create(input('renamed-cat'),bot.id),/同名/);assert.equal(db.stickers.botView(bot.id).instance.length,1);
  db.stickers.markApplied(bot.id,{snapshotHash:db.stickers.workerManifest(bot.id).snapshotHash,count:2});assert.equal(db.stickers.botView(bot.id).sync.synced,true);
  db.stickers.update(global.stickerId,{enabled:false});assert.equal(db.stickers.workerManifest(bot.id).stickers.length,1);assert.equal(db.stickers.botView(bot.id).sync.synced,false);
  db.stickers.delete(global.stickerId);assert.deepEqual(db.stickers.blob(own.sha256),png);db.stickers.delete(own.stickerId,bot.id);assert.throws(()=>db.stickers.blob(own.sha256),/不存在/);
  assert.equal(readFileSync(path).includes(png),false);
});

test('effective sticker count limit rejects changes atomically and ZIP preserves metadata and bytes',t=>{
  const {db,bot}=fixture(t);for(let i=0;i<200;i++)db.stickers.create(input(`cat-${i}`),bot.id);assert.throws(()=>db.stickers.create(input('cat-overflow'),bot.id),/200/);assert.equal(db.stickers.botView(bot.id).instance.length,200);
  assert.throws(()=>db.stickers.create(input('global-overflow')),/200/);assert.equal(db.stickers.listGlobal().length,0);
  const g1=db.stickers.create({...input('global-one'),enabled:false}),g2=db.stickers.create({...input('global-two'),enabled:false});
  db.stickers.bindMany(bot.id,[g1.stickerId,g2.stickerId],false);db.stickers.update(g1.stickerId,{enabled:true});db.stickers.update(g2.stickerId,{enabled:true});
  assert.throws(()=>db.stickers.bindMany(bot.id,[g1.stickerId,g2.stickerId],true),/200/);assert.equal(db.stickers.botView(bot.id).global.filter(x=>x.bound).length,0);
  const items=db.stickers.botView(bot.id).instance.slice(0,3),zip=exportStickerZip(items,sha=>db.stickers.blob(sha)),parsed=extractStickerZip(zip);assert.equal(parsed.length,3);assert.equal(parsed[0]!.name,items[0]!.name);assert.deepEqual(Buffer.from(parsed[0]!.content as string,'base64'),png);assert.deepEqual(parsed[0]!.tags,['猫','开心']);
  const corrupted=Buffer.from(zip);corrupted[50]=corrupted[50]!^0xff;assert.throws(()=>extractStickerZip(corrupted));
  const cd=zip.indexOf(Buffer.from([0x50,0x4b,0x01,0x02])),symlink=Buffer.from(zip);symlink.writeUInt32LE((0o120777<<16)>>>0,cd+38);assert.throws(()=>extractStickerZip(symlink),/符号链接/);
  const traversal=Buffer.from(zip),firstNameLength=traversal.readUInt16LE(26),badName='../'+'x'.repeat(firstNameLength-3);traversal.write(badName,30);traversal.write(badName,cd+46);assert.throws(()=>extractStickerZip(traversal),/路径/);
  const bomb=Buffer.from(zip);bomb.writeUInt32LE(6*1024*1024,cd+24);assert.throws(()=>extractStickerZip(bomb),/容量/);
});


test('default sharing migrates old bindings and exclusions survive reopen without affecting new instances',()=>{
  const dir=mkdtempSync(join(tmpdir(),'stickers-upgrade-')),path=join(dir,'console.sqlite3'),key=join(dir,'master.key');
  let db=new ConsoleDatabase(path,key);
  try{
    const bot=db.createBot({name:'Existing Bot',targetType:'group',targetId:'10001',config:{}}),first=db.stickers.create(input('first-cat')),second=db.stickers.create(input('second-cat'));
    db.close();const old=new DatabaseSync(path);old.prepare('INSERT INTO bot_sticker_bindings VALUES(?,?)').run(bot.id,first.stickerId);old.exec('DROP TABLE bot_sticker_exclusions');old.close();
    db=new ConsoleDatabase(path,key);assert.equal(db.stickers.workerManifest(bot.id).stickers.length,2);assert.equal(db.stickers.botView(bot.id).global.every(x=>x.bound),true);
    db.stickers.bind(bot.id,second.stickerId,false);db.close();db=new ConsoleDatabase(path,key);
    assert.deepEqual(db.stickers.workerManifest(bot.id).stickers.map(x=>x.stickerId),[first.stickerId]);
    const newer=db.createBot({name:'New Bot',targetType:'private',targetId:'10002',config:{stickerEnabled:false}});assert.equal(db.stickers.workerManifest(newer.id).stickers.length,2);assert.equal(newer.config.stickerEnabled,false);
    const added=db.stickers.create(input('later-cat'));assert.equal(db.stickers.workerManifest(bot.id).stickers.length,2);assert.equal(db.stickers.workerManifest(newer.id).stickers.length,3);
    db.stickers.update(second.stickerId,{enabled:false});assert.equal(db.stickers.botView(bot.id).global.find(x=>x.stickerId===second.stickerId)!.bound,false);
    db.stickers.update(second.stickerId,{enabled:true});assert.equal(db.stickers.workerManifest(bot.id).stickers.length,2);assert.equal(db.stickers.workerManifest(newer.id).stickers.length,3);
    db.stickers.bind(bot.id,second.stickerId,true);assert.equal(db.stickers.workerManifest(bot.id).stickers.length,3);
    db.stickers.bindMany(bot.id,[first.stickerId,second.stickerId],false);assert.throws(()=>db.stickers.bindMany(bot.id,[first.stickerId,'unknown'],true),/不存在/);assert.equal(db.stickers.workerManifest(bot.id).stickers.length,1);
    assert.deepEqual(db.stickers.listGlobal().find(x=>x.stickerId===added.stickerId)!.usedByBots,[bot.id,newer.id].sort());
  }finally{db.close();rmSync(dir,{recursive:true,force:true});}
});

test('global changes notify every sharing instance and reject effective name collisions atomically',t=>{
  const {db,bot}=fixture(t),other=db.createBot({name:'Other Bot',targetType:'private',targetId:'10002',config:{}}),own=db.stickers.create(input('own-cat'),other.id);
  const before=db.getEventCursor();const global=db.stickers.create(input('global-cat'));
  assert.deepEqual(db.listChanges(before).filter(x=>x.type==='sticker.updated').map(x=>x.botId).sort(),[bot.id,other.id].sort());
  const hash=db.stickers.workerManifest(other.id).snapshotHash;
  assert.throws(()=>db.stickers.update(global.stickerId,{name:own.name}),/同名/);assert.equal(db.stickers.get(global.stickerId).name,'global-cat');assert.equal(db.stickers.workerManifest(other.id).snapshotHash,hash);
  assert.throws(()=>db.stickers.create(input(own.name)),/同名/);assert.equal(db.stickers.listGlobal().length,1);
  const disabled=db.stickers.create({...input(own.name),enabled:false});assert.throws(()=>db.stickers.update(disabled.stickerId,{enabled:true}),/同名/);assert.equal(db.stickers.get(disabled.stickerId).enabled,false);
  db.stickers.bind(other.id,disabled.stickerId,false);db.stickers.update(disabled.stickerId,{enabled:true});assert.equal(db.stickers.workerManifest(other.id).stickers.length,2);
  const cursor=db.getEventCursor();db.stickers.delete(global.stickerId);assert.deepEqual(db.listChanges(cursor).filter(x=>x.type==='sticker.updated').map(x=>x.botId).sort(),[bot.id,other.id].sort());assert.notEqual(db.stickers.workerManifest(other.id).snapshotHash,hash);
});



test('copying an instance sticker to global preserves its source and shares with other instances atomically',t=>{
  const {db,bot,path}=fixture(t),other=db.createBot({name:'Other Bot',targetType:'private',targetId:'10002',config:{}}),own=db.stickers.create(input('own-cat'),bot.id);
  const sourceHash=db.stickers.workerManifest(bot.id).snapshotHash,otherHash=db.stickers.workerManifest(other.id).snapshotHash;
  const copied=db.stickers.promote(bot.id,own.stickerId);assert.equal(copied.scope,'global');assert.equal(copied.name,own.name);assert.notEqual(copied.stickerId,own.stickerId);assert.equal(copied.sha256,own.sha256);
  assert.deepEqual(db.stickers.get(own.stickerId,bot.id),own);assert.equal(db.stickers.workerManifest(bot.id).snapshotHash,sourceHash);assert.deepEqual(db.stickers.workerManifest(bot.id).stickers.map(x=>x.stickerId),[own.stickerId]);
  assert.notEqual(db.stickers.workerManifest(other.id).snapshotHash,otherHash);assert.deepEqual(db.stickers.workerManifest(other.id).stickers.map(x=>x.stickerId),[copied.stickerId]);assert.deepEqual(db.stickers.listGlobal()[0]!.usedByBots,[other.id]);
  assert.equal(db.stickers.botView(bot.id).global[0]!.bound,false);assert.throws(()=>db.stickers.bind(bot.id,copied.stickerId,true),/同名/);assert.equal(db.stickers.botView(bot.id).global[0]!.bound,false);assert.equal(db.stickers.workerManifest(bot.id).snapshotHash,sourceHash);
  const conflict=db.stickers.create(input('conflict-cat'),bot.id);db.stickers.create(input('conflict-cat'),other.id);
  const cursor=db.getEventCursor(),before=db.stickers.listGlobal(),raw=new DatabaseSync(path,{readOnly:true});
  try{
    const exclusions=raw.prepare('SELECT COUNT(*) AS count FROM bot_sticker_exclusions').get()!.count;
    assert.throws(()=>db.stickers.promote(bot.id,conflict.stickerId),/同名/);assert.deepEqual(db.stickers.listGlobal(),before);assert.equal(db.getEventCursor(),cursor);assert.equal(raw.prepare('SELECT COUNT(*) AS count FROM bot_sticker_exclusions').get()!.count,exclusions);assert.equal(db.stickers.get(conflict.stickerId,bot.id).name,'conflict-cat');
  }finally{raw.close();}
});

test('global byte limits roll back uploads while exclusions allow a larger shared library',async t=>{
  const {db,bot}=fixture(t),large=await sharp(randomBytes(1024*1024*4),{raw:{width:1024,height:1024,channels:4}}).png({compressionLevel:0}).toBuffer();
  const content=large.toString('base64'),capacity=Math.floor(STICKER_LIMITS.maxEffectiveBytes/large.length),created:StickerRecord[]=[];
  for(let i=0;i<capacity;i++)created.push(db.stickers.create({...input(`large-${i}`),content}));
  assert.throws(()=>db.stickers.create({...input('large-overflow'),content}),/200 MiB/);assert.equal(db.stickers.listGlobal().length,capacity);
  db.stickers.bind(bot.id,created[0]!.stickerId,false);const extra=db.stickers.create({...input('large-extra'),content});assert.equal(db.stickers.workerManifest(bot.id).stickers.length,capacity);
  assert.throws(()=>db.stickers.bind(bot.id,created[0]!.stickerId,true),/200 MiB/);assert.equal(db.stickers.botView(bot.id).global.find(x=>x.stickerId===created[0]!.stickerId)!.bound,false);
  db.stickers.delete(extra.stickerId);db.stickers.bind(bot.id,created[0]!.stickerId,true);assert.equal(db.stickers.workerManifest(bot.id).stickers.length,capacity);
});

test('new instances reject an oversized default global library without partial records',()=>{
  const dir=mkdtempSync(join(tmpdir(),'stickers-new-bot-')),path=join(dir,'console.sqlite3'),db=new ConsoleDatabase(path,join(dir,'master.key'));
  try{
    const globals:StickerRecord[]=[];for(let i=0;i<201;i++)globals.push(db.stickers.create(input(`global-${i}`)));
    const before=db.getEventCursor();assert.throws(()=>db.createBot({name:'New Bot',targetType:'group',targetId:'10001',config:{}}),/200/);assert.equal(db.listBots().length,0);assert.equal(db.getEventCursor(),before);
    const raw=new DatabaseSync(path,{readOnly:true});try{for(const table of ['bots','config_revisions','runtime'])assert.equal(raw.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()!.count,0);}finally{raw.close();}
    db.stickers.update(globals[0]!.stickerId,{enabled:false});const bot=db.createBot({name:'New Bot',targetType:'group',targetId:'10001',config:{}});assert.equal(db.stickers.workerManifest(bot.id).stickers.length,200);
  }finally{db.close();rmSync(dir,{recursive:true,force:true});}
});

test('sticker collection validates real quote, actor, role permission, target, recall, account and operation idempotency',async t=>{
  const {db,bot}=fixture(t);db.bindNapcatAccount(bot.connectionId,'90001');
  const register=(messageId:string,userId:string,segments:unknown[],role?:string)=>{const event={post_type:'message',message_type:'group',group_id:'10001',self_id:'90001',user_id:userId,message_id:messageId,message:segments,...(role?{sender:{role}}:{})};db.messageState.register(bot.id,messageId,userId,'human');db.stickers.registerIncoming(bot.id,event);};
  register('sticker-source','20001',[{type:'image',data:{sub_type:1,file:`base64://${png.toString('base64')}`}}]);
  register('member-request','20004',[{type:'reply',data:{id:'sticker-source'}},{type:'text',data:{text:'普通成员请求收藏'}}],'member');
  register('request-source','20002',[{type:'reply',data:{id:'sticker-source'}},{type:'text',data:{text:'收藏这个表情包'}}],'admin');
  register('wrong-quote','20002',[{type:'reply',data:{id:'another-sticker'}}],'admin');
  register('market-sticker','20001',[{type:'image',data:{sub_type:0,emoji_id:'synthetic-emoji',url:'https://gxh.vip.qq.com/club/item/synthetic.gif'}}]);assert.equal(db.stickers.incomingSource(bot.id,'market-sticker'),'https://gxh.vip.qq.com/club/item/synthetic.gif');
  const request={sourceMessageId:'request-source',targetMessageId:'sticker-source',name:'collected-cat',description:'合成收藏',tags:['猫']};let downloads=0;const download=async()=>{downloads++;return png;};
  await assert.rejects(()=>db.stickers.collect(bot.id,{...request,sourceMessageId:'member-request',name:'member-cat'},download,'20004','op-member'),/群主或管理员/);
  await assert.rejects(()=>db.stickers.collect(bot.id,request,download,'20003','op-other'),/不属于当前用户/);
  await assert.rejects(()=>db.stickers.collect(bot.id,{...request,sourceMessageId:'wrong-quote'},download,'20002','op-quote'),/真实引用/);
  const [a,b]=await Promise.all([db.stickers.collect(bot.id,request,download,'20002','op-one'),db.stickers.collect(bot.id,request,download,'20002','op-one')]);assert.equal(a.stickerId,b.stickerId);assert.equal(a.createdBy,'20002');assert.equal(a.scope,'instance');assert.equal(db.stickers.botView(bot.id).instance.length,1);
  const repeat=await db.stickers.collect(bot.id,request,download,'20002','op-one');assert.equal(repeat.stickerId,a.stickerId);assert.equal(downloads,2);
  await assert.rejects(()=>db.stickers.collect(bot.id,{...request,name:'different'},download,'20002','op-one'),/其他请求/);
  register('race-sticker','20001',[{type:'image',data:{sub_type:1,file:`base64://${png.toString('base64')}`}}]);register('race-request','20002',[{type:'reply',data:{id:'race-sticker'}}],'owner');
  await assert.rejects(()=>db.stickers.collect(bot.id,{...request,name:'race-cat',sourceMessageId:'race-request',targetMessageId:'race-sticker'},async()=>{db.messageState.recalled(bot.id,'race-sticker',Date.now()/1000);return png;},'20002','op-race'),/RECALLED/);assert.equal(db.stickers.botView(bot.id).instance.length,1);
  // Disabling stickerCreatorOnly allows regular group members to collect.
  db.updateBot(bot.id,{expectedRevision:1,config:{stickerCreatorOnly:false}});
  const byMember=await db.stickers.collect(bot.id,{...request,sourceMessageId:'member-request',name:'member-cat'},download,'20004','op-member-allowed');
  assert.equal(byMember.createdBy,'20004');
  db.messageState.recalled(bot.id,'sticker-source',Date.now()/1000);await assert.rejects(()=>db.stickers.collect(bot.id,{...request,name:'recalled'},download,'20002','op-recall'),/RECALLED/);
  assert.throws(()=>db.bindNapcatAccount(bot.connectionId,'90002'),/登录账号已改变/);
  db.messageState.register(bot.id,'foreign-sticker','20001','human');db.stickers.registerIncoming(bot.id,{post_type:'message',message_type:'group',group_id:'99999',self_id:'90001',user_id:'20001',message_id:'foreign-sticker',message:[{type:'image',data:{sub_type:1,file:`base64://${png.toString('base64')}`}}]});assert.throws(()=>db.stickers.incomingSource(bot.id,'foreign-sticker'),/没有可下载/);
});

class FakeDocker extends DockerClient {constructor(){super({socketPath:'unused',image:'unused',network:'unused',consoleUrl:'unused'});}override async inspect(){return null;}override async create(){}override async start(){}}
test('sticker HTTP endpoints enforce auth, CSRF, worker scope, ZIP and media content type',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'stickers-http-')),{app,db}=await createConsole({dataDir:dir,docker:new FakeDocker(),timers:false,staticDir:'/nonexistent'});
  try{const setup=await app.inject({method:'POST',url:'/api/setup',headers:{'x-console-request':'1'},payload:{password:'long-synthetic-password'}}),cookie=String(setup.headers['set-cookie']).split(';')[0]!,headers={cookie,'x-console-request':'1'};const bot=db.createBot({name:'Synthetic Bot',targetType:'private',targetId:'10001',config:{}}),other=db.createBot({name:'Other Bot',targetType:'private',targetId:'10002',config:{}});
    assert.equal((await app.inject('/api/stickers')).statusCode,401);assert.equal((await app.inject({method:'POST',url:'/api/stickers',headers:{cookie},payload:input()})).statusCode,403);
    const created=await app.inject({method:'POST',url:'/api/stickers',headers,payload:input()});assert.equal(created.statusCode,201,created.body);const item=created.json();
    const content=await app.inject({url:`/api/stickers/${item.stickerId}/content`,headers});assert.equal(content.headers['content-type'],'image/png');assert.equal(content.headers['cache-control'],'private, max-age=86400');assert.ok(content.headers.etag);assert.deepEqual(content.rawPayload,png);
    const notModified=await app.inject({url:`/api/stickers/${item.stickerId}/content`,headers:{...headers,'if-none-match':String(content.headers.etag)}});assert.equal(notModified.statusCode,304);
    const bound=await app.inject({method:'PUT',url:`/api/bots/${bot.id}/stickers/bindings/${item.stickerId}`,headers,payload:{enabled:true}});assert.equal(bound.statusCode,200,bound.body);assert.equal(bound.json().sync.enabledCount,1);
    assert.equal((await app.inject({url:`/internal/workers/${bot.id}/stickers`,headers:{authorization:`Bearer ${other.workerToken}`}})).statusCode,401);
    const internal={authorization:`Bearer ${bot.workerToken}`},manifest=await app.inject({url:`/internal/workers/${bot.id}/stickers`,headers:internal});assert.equal(manifest.json().stickers.length,1);
    const blob=await app.inject({url:`/internal/workers/${bot.id}/stickers/blobs/${item.sha256}`,headers:internal});assert.equal(blob.json().content,png.toString('base64'));
    const otherDefault=await app.inject({url:`/internal/workers/${other.id}/stickers`,headers:{authorization:`Bearer ${other.workerToken}`}});assert.equal(otherDefault.json().stickers.length,1);
    const disabled=await app.inject({method:'PUT',url:`/api/bots/${other.id}/stickers/bindings/${item.stickerId}`,headers,payload:{enabled:false}});assert.equal(disabled.statusCode,200,disabled.body);assert.equal(disabled.json().sync.enabledCount,0);
    const inaccessible=await app.inject({url:`/internal/workers/${other.id}/stickers/blobs/${item.sha256}`,headers:{authorization:`Bearer ${other.workerToken}`}});assert.equal(inaccessible.statusCode,400);
    const zip=await app.inject({url:'/api/stickers/export-zip',headers}),imported=await app.inject({method:'POST',url:`/api/bots/${other.id}/stickers/import-zip`,headers:{...headers,'content-type':'application/zip'},payload:zip.rawPayload});assert.equal(imported.statusCode,201,imported.body);assert.equal(imported.json()[0].name,item.name);
    const invalid=await app.inject({method:'POST',url:'/api/stickers',headers,payload:{...input('bad-svg'),content:Buffer.from('<svg/>').toString('base64')}});assert.equal(invalid.statusCode,400);assert.match(invalid.json().error,/PNG/);
  }finally{await app.close();rmSync(dir,{recursive:true,force:true});}
});

test('AI sticker tagging uses a compressed first frame and returns validated suggestions only',async()=>{
  const animated=await sharp({create:{width:1000,height:2000,channels:4,background:'#ff8800',pageHeight:1000}}).gif({delay:[100,100],keepDuplicateFrames:true}).toBuffer(),frame=await stickerFirstFrame(animated),media=inspectSticker(frame);assert.equal(media.width,768);assert.equal(media.height,768);assert.equal(media.isAnimated,false);
  let calls=0;const request:typeof fetch=async(_url,init)=>{calls++;const body=JSON.parse(String(init?.body));assert.equal(body.store,false);assert.match(body.input[0].content[1].image_url,/^data:image\/png;base64,/);return new Response(JSON.stringify({output:[{content:[{type:'output_text',text:JSON.stringify({name:'cat-surprised',description:'合成示例的惊讶猫',tags:['惊讶','猫']})}]}]}),{status:200});};
  const suggestion=await suggestSticker(png,{modelApi:'openai-responses',baseUrl:'https://model.example/v1',model:'synthetic-vision'},request);assert.deepEqual(suggestion.tags,['惊讶','猫']);assert.equal(calls,1);
  await assert.rejects(()=>suggestSticker(png,{modelApi:'openai-responses',baseUrl:'https://model.example/v1',model:'synthetic-vision'},async()=>new Response(JSON.stringify({output:[]}),{status:200})),/格式无效/);
});

test('sticker binary parsers tolerate harmless trailing padding, handle JPEG fill bytes safely, and markApplied is idempotent',async t=>{
  // Trailing bytes after valid PNG/JPEG should be accepted.
  const paddedPng=Buffer.concat([png,Buffer.from([0,0,0,0])]);
  assert.equal(inspectSticker(paddedPng).mimeType,'image/png');
  const jpeg=await sharp({create:{width:3,height:4,channels:3,background:'#ff8800'}}).jpeg().toBuffer();
  assert.equal(inspectSticker(Buffer.concat([jpeg,Buffer.from([0,0])])).mimeType,'image/jpeg');
  // Truncated JPEG ending in 0xFF fill bytes must throw a validation error rather than RangeError.
  const truncatedFf=Buffer.from([0xff,0xd8,0xff,0xff,0xff]);
  assert.throws(()=>inspectSticker(truncatedFf),/JPEG/);
  // WebP container without VP8/VP8L/ANMF frame chunk must be rejected.
  const emptyWebp=Buffer.from('RIFF\x10\x00\x00\x00WEBPJUNK\x04\x00\x00\x00test','latin1');
  assert.throws(()=>inspectSticker(emptyWebp),/WebP/);
  // markApplied skips redundant writes and change notifications; disabled global stickers report empty usedByBots; delete checks expectedRevision.
  const {db,bot}=fixture(t);
  const global=db.stickers.create(input('toggle-cat'));
  const hash=db.stickers.workerManifest(bot.id).snapshotHash;
  db.stickers.markApplied(bot.id,{snapshotHash:hash,count:1});
  const cursorAfterFirst=db.getEventCursor();
  db.stickers.markApplied(bot.id,{snapshotHash:hash,count:1});
  assert.equal(db.getEventCursor(),cursorAfterFirst);
  db.stickers.update(global.stickerId,{enabled:false});
  assert.deepEqual(db.stickers.listGlobal()[0]!.usedByBots,[]);
  assert.throws(()=>db.stickers.delete(global.stickerId,undefined,999),/版本冲突/);
  // exportStickerZip pre-checks total bytes before invoking blob loader.
  let blobReads=0;
  assert.throws(()=>exportStickerZip([{...global,sizeBytes:101*1024*1024}],()=>{blobReads++;return png;}),/50 MiB/);
  assert.equal(blobReads,0);
});
