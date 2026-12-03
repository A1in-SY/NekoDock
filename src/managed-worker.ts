import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Config } from './config.js';
import { loadConfig } from './config.js';
import type { BridgeStore } from './store.js';
import type { ConversationRecorder } from './conversation-recorder.js';
import type { Logger } from './types.js';
import type { WorkerControl, WorkerHeartbeat, WorkerSnapshot } from './console/contracts.js';
import { logEvent } from './logging.js';
import { directFetch } from './network.js';
import type { NetworkProbeCommand, NetworkProbeResult } from './network-probe.js';
import { TransportEventParser } from './console-transport.js';
import { runIdentity, type RunCancellation, type RunCancelResult } from './run-control-contract.js';
import { subscribeProcessSamples } from './process-sample-channel.js';
import type { ProcessSample } from './activity-contract.js';

export function uploadProcessSamples(identity:ManagedIdentity):{close():Promise<void>} {
  const queue:ProcessSample[]=[],source=randomUUID();let dropped=0,reported=0,flight:Promise<void>|undefined,closed=false;
  const unsubscribe=subscribeProcessSamples(sample=>{if(queue.length>=200){queue.shift();dropped++;}queue.push(sample);});
  const flush=()=>flight??=(async()=>{
    if(!queue.length&&dropped===reported)return;
    const samples=queue.splice(0,100),lost=dropped;
    try{await workerRequest(identity,'process-samples',{samples,dropped:lost,source},AbortSignal.timeout(3000));reported=lost;}
    catch{queue.unshift(...samples);while(queue.length>200){queue.shift();dropped++;}}
  })().finally(()=>{flight=undefined;});
  const timer=setInterval(()=>{if(!closed)void flush();},2000);timer.unref();
  return {close:async()=>{closed=true;clearInterval(timer);unsubscribe();await flight;await flush();}};
}

export interface ManagedIdentity {url:string;botId:string;token:string;dataDir:string;}
export interface WorkerRuntime {
  store:BridgeStore;
  readonly connected:boolean;
  readonly processing:boolean;
  readonly drained:boolean;
  readonly transportConnected?:boolean;
  readonly upstreamConnected?:boolean;
  readonly qqOnline?:boolean;
  requestDrain():void;
  stop(beforeStoreClose?:()=>Promise<void>):Promise<void>;
  done:Promise<void>;
  probeNetwork?(signal:AbortSignal):Promise<NetworkProbeResult>;
  cancelRun?(runId:string):Promise<RunCancelResult>;
}
export type RuntimeFactory=(config:Config,signal:AbortSignal)=>WorkerRuntime;

export function managedIdentity(env:NodeJS.ProcessEnv):ManagedIdentity|null {
  if(!env.CONSOLE_URL&&!env.BOT_INSTANCE_ID&&!env.WORKER_TOKEN)return null;
  if(!env.CONSOLE_URL||!env.BOT_INSTANCE_ID||!env.WORKER_TOKEN)throw new Error('Managed worker requires CONSOLE_URL, BOT_INSTANCE_ID and WORKER_TOKEN.');
  const url=new URL(env.CONSOLE_URL);
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.search||url.hash)throw new Error('Invalid management endpoint.');
  if(!/^[A-Za-z0-9_-]{1,128}$/.test(env.BOT_INSTANCE_ID))throw new Error('Invalid managed instance identity.');
  return {url:url.toString().replace(/\/+$/,''),botId:env.BOT_INSTANCE_ID,token:env.WORKER_TOKEN,dataDir:resolve(env.DATA_DIR??'/data')};
}

function snapshot(value:unknown,identity:ManagedIdentity):WorkerSnapshot {
  if(!value||typeof value!=='object')throw new Error('Invalid worker snapshot.');
  const s=value as WorkerSnapshot;
  if(s.botId!==identity.botId||s.transport!=='console'||typeof s.connectionId!=='string'||!s.connectionId||!Number.isSafeInteger(s.revision)||s.revision<1||!s.target||
    !['group','private'].includes(s.target.type)||!(/^[1-9]\d*$/.test(s.target.id))||typeof s.persona!=='string'||
    !s.env||typeof s.env!=='object'||Object.values(s.env).some(value=>typeof value!=='string'))throw new Error('Invalid worker snapshot.');
  if(s.env.TARGET_TYPE!==s.target.type||s.env.TARGET_ID!==s.target.id)throw new Error('Worker snapshot target mismatch.');
  return s;
}

export async function saveSnapshot(identity:ManagedIdentity,value:WorkerSnapshot):Promise<void> {
  const nonce=randomBytes(12),key=createHash('sha256').update(identity.token).digest();
  const cipher=createCipheriv('aes-256-gcm',key,nonce);
  const encrypted=Buffer.concat([cipher.update(JSON.stringify(value),'utf8'),cipher.final()]);
  const envelope=Buffer.concat([nonce,cipher.getAuthTag(),encrypted]);
  await mkdir(identity.dataDir,{recursive:true,mode:0o700});
  const path=join(identity.dataDir,'managed-config.enc'),temporary=`${path}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(temporary,envelope,{mode:0o600,flag:'wx'});await rename(temporary,path);await chmod(path,0o600);
}
export async function cachedSnapshot(identity:ManagedIdentity):Promise<WorkerSnapshot> {
  const bytes=await readFile(join(identity.dataDir,'managed-config.enc'));
  if(bytes.length<29)throw new Error('Invalid managed configuration cache.');
  const decipher=createDecipheriv('aes-256-gcm',createHash('sha256').update(identity.token).digest(),bytes.subarray(0,12));
  decipher.setAuthTag(bytes.subarray(12,28));
  return snapshot(JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)),decipher.final()]).toString('utf8')),identity);
}

export async function workerRequest(identity:ManagedIdentity,path:string,body?:unknown,signal?:AbortSignal):Promise<unknown> {
  const response=await directFetch(`${identity.url}/internal/workers/${encodeURIComponent(identity.botId)}/${path}`,{
    method:body===undefined?'GET':'POST',headers:{authorization:`Bearer ${identity.token}`,...(body===undefined?{}:{'content-type':'application/json'})},
    ...(body===undefined?{}:{body:JSON.stringify(body)}),signal:signal?AbortSignal.any([signal,AbortSignal.timeout(5000)]):AbortSignal.timeout(5000),
  });
  if(!response.ok) {
    if(path==='tasks/manage'&&response.status===400) {
      const denied='任务只允许创建者修改或删除，请通过控制台管理其他任务';
      const result=await response.json().catch(()=>null) as {error?:unknown}|null;
      if(result?.error===denied)throw new Error(denied);
    }
    if(path==='skills/manage'&&(response.status===400||response.status===409)) {
      const result=await response.json().catch(()=>null) as {error?:unknown}|null;
      if(typeof result?.error==='string'&&/^(?:技能|SKILL\.md|包含脚本|单个实例|全局技能库|当前实例|不能删除)/u.test(result.error)&&result.error.length<300)throw new Error(result.error);
    }
    throw new Error(`Management request failed (${response.status}).`);
  }
  return response.json();
}
export async function loadManagedSnapshot(identity:ManagedIdentity,signal?:AbortSignal,allowCache=true):Promise<WorkerSnapshot> {
  try {const value=snapshot(await workerRequest(identity,'config',undefined,signal),identity);await saveSnapshot(identity,value);return value;}
  catch(error){if(!allowCache||signal?.aborted)throw error;return cachedSnapshot(identity);}
}

export async function materializeSnapshot(identity:ManagedIdentity,s:WorkerSnapshot,env:NodeJS.ProcessEnv):Promise<Config> {
  const config=loadConfig({...env,...s.env,DATA_DIR:identity.dataDir,AGENT_HOME:join(identity.dataDir,'pi'),
    AGENT_WORKSPACE:join(identity.dataDir,'workspace'),AGENT_PERSONA:s.persona});
  config.configRevision=s.revision;
  await mkdir(config.agentHome,{recursive:true,mode:0o700});
  return config;
}

/** Durable event transport runs independently of liveness/config heartbeats. */
export function uploadWorkerEvents(identity:ManagedIdentity,recorder:ConversationRecorder,logger:Logger):{close():Promise<void>} {
  let timer:NodeJS.Timeout|undefined;let flight:Promise<void>|undefined;let request:AbortController|undefined;
  let closed=false;let closing=false;let failures=0;let closingPromise:Promise<void>|undefined;
  const schedule=(ms=100)=>{
    if(closed||closing||timer||flight)return;
    timer=setTimeout(()=>{timer=undefined;void flush();},ms);
  };
  const flush=():Promise<void>=>{
    if(flight)return flight;
    if(closed)return Promise.resolve();
    flight=(async()=>{
      while(!closed) {
        const events=recorder.pending(80);if(!events.length)return;
        request=new AbortController();
        try {
          const value=await workerRequest(identity,'events',{events},request.signal) as {acknowledgedSeq:number};
          if(!value||!Number.isSafeInteger(value.acknowledgedSeq)||value.acknowledgedSeq<events.at(-1)!.seq)
            throw new Error('Invalid event acknowledgement.');
          recorder.acknowledge(value.acknowledgedSeq);failures=0;
        }catch {
          failures=Math.min(failures+1,6);
          if(!closed)logEvent(logger,'warn','managed.events.failed',{event_count:events.length,retry_ms:Math.min(1000*2**(failures-1),30_000)});
          return;
        }finally{request=undefined;}
      }
    })().catch(()=>{/* Closed/read-failed stores must not affect QQ delivery. */}).finally(()=>{
      flight=undefined;
      if(!closed&&!closing) {
        try {if(recorder.pending(1).length)schedule(failures?Math.min(1000*2**(failures-1),30_000):100);}catch{/* Runtime is closing. */}
      }
    });
    return flight;
  };
  const unsubscribe=recorder.subscribe(()=>schedule());
  schedule(); // Includes the durable backlog from a previous worker process.
  return {close:()=>closingPromise??=(async()=>{
    closing=true;unsubscribe();clearTimeout(timer);timer=undefined;
    // Bound shutdown even while the console is unavailable. Pending events
    // remain on disk and are resumed by the next worker/runtime.
    let deadline:NodeJS.Timeout|undefined;
    try {
      await Promise.race([(async()=>{await flight;await flush();})(),new Promise<void>(resolve=>{
        deadline=setTimeout(()=>{closed=true;request?.abort();resolve();},5500);
      })]);
    }finally{clearTimeout(deadline);closed=true;request?.abort();await flight;}
  })()};
}

export async function runManagedWorker(identity:ManagedIdentity,env:NodeJS.ProcessEnv,logger:Logger,signal:AbortSignal,factory:RuntimeFactory):Promise<void> {
  let current=await loadManagedSnapshot(identity,signal);
  let runtime=factory(await materializeSnapshot(identity,current,env),signal);
  const probeController=new AbortController();
  const abortProbes=()=>probeController.abort();signal.addEventListener('abort',abortProbes,{once:true});
  const probes=runtime.probeNetwork?pollNetworkProbes(identity,()=>({revision:current.revision,runtime}),logger,probeController.signal):Promise.resolve();
  const controls=runtime.cancelRun?receiveRunControls(identity,runId=>runtime.cancelRun?.(runId)??Promise.resolve('already_finished'),probeController.signal):Promise.resolve();
  let eventUpload=uploadWorkerEvents(identity,runtime.store.recorder,logger);
  const processUpload=uploadProcessSamples(identity);
  let operation:WorkerControl|null=null;
  let runtimeError=false;
  let configError:string|undefined;
  let runtimeClosed=false;
  const watch=()=>{runtimeError=false;void runtime.done.catch(()=>{runtimeError=true;});};watch();
  try {
    while(!signal.aborted) {
      try {
        const heartbeat:WorkerHeartbeat={revision:current.revision,connected:runtime.connected,processing:runtime.processing,
          supportsRunCancellation:!!runtime.cancelRun,
          drained:runtime.drained,conversationId:runtime.store.recorder.conversationId,events:[],...(runtimeError?{error:'Worker runtime failed.'}:configError?{error:configError}:{})};
        const value=await workerRequest(identity,'heartbeat',heartbeat,signal) as WorkerControl;
        if(!value||!['running','stopped'].includes(value.desiredState)||!Number.isSafeInteger(value.desiredRevision)||
          !Number.isSafeInteger(value.acknowledgedSeq))throw new Error('Invalid management control response.');
        operation=value;
        if(value.desiredState==='stopped'||value.desiredRevision!==current.revision)runtime.requestDrain();
        // Resume after a cancelled stop also rebuilds the drained runtime, retaining DB and queued messages.
        if(runtime.drained&&value.desiredState==='running') {
          configError='Configuration could not be applied.';
          const next=value.desiredRevision!==current.revision?snapshot(await workerRequest(identity,'config',undefined,signal),identity):current;
          if(next.target.type!==current.target.type||next.target.id!==current.target.id)throw new Error('Managed target is immutable.');
          const prepared=await materializeSnapshot(identity,next,env);
          await saveSnapshot(identity,next);
          await runtime.stop(()=>eventUpload.close());runtimeClosed=true;
          current=next;runtime=factory(prepared,signal);runtimeClosed=false;configError=undefined;watch();
          eventUpload=uploadWorkerEvents(identity,runtime.store.recorder,logger);
          logEvent(logger,'info','managed.config.applied',{revision:current.revision});
        }
      }catch(error) {
        if(runtimeClosed)throw error;
        if(!signal.aborted)logEvent(logger,'warn','managed.sync.failed',{revision:current.revision,draining:operation?.desiredState==='stopped'});
      }
      try {await delay(5000,undefined,{signal});}catch{break;}
    }
  }finally{probeController.abort();signal.removeEventListener('abort',abortProbes);await Promise.all([probes,controls]);try{await runtime.stop(()=>eventUpload.close());}finally{await eventUpload.close();await processUpload.close();}}
}

/** Receipt delivery never waits for generation or the inbound chat event queue. */
export async function receiveRunControls(identity:ManagedIdentity,cancel:(runId:string)=>Promise<RunCancelResult>,signal:AbortSignal):Promise<void> {
  while(!signal.aborted) {
    const attempt=new AbortController();
    const connectionSignal=AbortSignal.any([signal,attempt.signal]);
    let reader:ReadableStreamDefaultReader<Uint8Array>|undefined;
    let idle:NodeJS.Timeout|undefined;
    const touch=()=>{clearTimeout(idle);idle=setTimeout(()=>attempt.abort(),15000);};touch();
    const flights=new Map<string,Promise<void>>();
    try {
      const response=await directFetch(`${identity.url}/internal/workers/${encodeURIComponent(identity.botId)}/run-controls/stream`,{
        headers:{authorization:`Bearer ${identity.token}`,accept:'text/event-stream'},signal:connectionSignal,redirect:'error'});
      if(!response.ok||!response.body||!response.headers.get('content-type')?.startsWith('text/event-stream'))throw new Error('Control connection unavailable.');
      reader=response.body.getReader();
      const decoder=new TextDecoder();
      const parser=new TransportEventParser(async(type,data)=>{
        if(type!=='cancel-run')throw new Error('Invalid run control.');
        const command=JSON.parse(data) as RunCancellation;
        if(!runIdentity(command.id)||!runIdentity(command.runId)||!['requested','received'].includes(command.status))throw new Error('Invalid run control.');
        if(flights.has(command.id))return;
        const result=cancel(command.runId); // Synchronously closes acceptance before any ACK request.
        const flight=(async()=>{
          await workerRequest(identity,'run-controls/ack',{id:command.id,runId:command.runId,status:'received'},connectionSignal);
          const status=await result;
          await workerRequest(identity,'run-controls/ack',{id:command.id,runId:command.runId,status},connectionSignal);
        })();
        flights.set(command.id,flight);
        void flight.then(()=>flights.delete(command.id),()=>attempt.abort()); // Replay after a failed ACK.
      },16*1024);
      while(!connectionSignal.aborted) {
        const next=await reader.read();if(next.done)break;
        touch();await parser.push(decoder.decode(next.value,{stream:true}));
      }
    }catch{/* Console reconnects replay only the same durable run IDs. */}
    finally{clearTimeout(idle);attempt.abort();await reader?.cancel().catch(()=>{});}
    try{await delay(500,undefined,{signal});}catch{break;}
  }
}

/** Diagnostics have a separate control channel and never enter the chat scheduler. */
export async function pollNetworkProbes(identity:ManagedIdentity,current:()=>{revision:number;runtime:WorkerRuntime},logger:Logger,signal:AbortSignal):Promise<void> {
  while(!signal.aborted) {
    try {
      const snapshot=current();
      const value=await workerRequest(identity,`network-probe?revision=${snapshot.revision}`,undefined,signal) as {probe:NetworkProbeCommand|null};
      if(value?.probe) {
        const job=value.probe;
        if(typeof job.id!=='string'||!/^[a-zA-Z0-9-]{1,80}$/u.test(job.id)||job.revision!==snapshot.revision)throw new Error('Invalid network diagnostic.');
        const now=current();
        const result=now.runtime!==snapshot.runtime||!snapshot.runtime.probeNetwork
          ?{ok:false,code:'REVISION_CHANGED',durationMs:0} as NetworkProbeResult
          :await snapshot.runtime.probeNetwork(signal);
        await workerRequest(identity,'network-probe',{id:job.id,revision:job.revision,result},signal);
        logEvent(logger,result.ok?'info':'warn','network.probe.completed',{revision:job.revision,code:result.code,duration_ms:result.durationMs,mode:result.route,status:result.status});
      }
    }catch {/* A failed diagnostic cannot interrupt management, generation or delivery. */}
    try{await delay(1000,undefined,{signal});}catch{break;}
  }
}
