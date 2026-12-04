import {normalizeReactionEmoji,validateReactionRequest,type ReactionResult} from './reaction-contract.js';
import { prepareReplyParts, transmitReply } from './reply-delivery.js';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { BridgeStore } from './store.js';
import { prepareImageReply } from './images.js';
import { fingerprint, logEvent } from './logging.js';
import { isMp3Snapshot } from './audio.js';
import type { SpeechProvider } from './tts.js';
import type { Scheduler } from './scheduler.js';
import type { TaskTools } from './scheduled-contract.js';
import type { AgentRunner, CommandResult, Logger, MessageSegment, MessageSender, OutputMessage, PendingCommand, RecallToolReceipt, ReplyPart, ReplyTools, SegmentMessage } from './types.js';
import type { ContextCommit } from './chat-context-contract.js';
import { saveChatAsset } from './chat-assets.js';
import { modelErrorReply } from './model-error-reply.js';
import { ReplyToolError } from './reply-contract.js';
import type { ActiveReplyRun, RunCancelResult } from './run-control-contract.js';
import { waitForReplyReceipt } from './reply-receipt.js';
import { activity, withActivityReporter } from './activity.js';
import { publishProcessSample } from './process-sample-channel.js';
import type { ActivityKind, ActivityName } from './activity-contract.js';
import type { StickerSync } from './sticker-sync.js';

const commandReplies: Record<CommandResult, string> = {
  help: [
    '可用指令：',
    '/help — 查看指令及功能。',
    '/new — 重置会话，跳过此前待处理消息；下条普通消息开启新对话，保留聊天记录和工作目录文件。',
    '/compact — 压缩当前上下文，保留会话。',
    '',
    '群聊和私聊均可用；群聊无需 @。忙碌时会在当前轮完成后执行并回复结果。',
  ].join('\n'),
  new: '已重置会话，下条消息将开启新对话。',
  compacted: '上下文已压缩。',
  empty: '当前没有可压缩的会话。',
  failed: '上下文压缩失败，请稍后重试 /compact。',
};

export { splitReply, splitMessage } from './reply-delivery.js';

export { modelErrorReply } from './model-error-reply.js';

export class Processor {
  private wake: (() => void) | undefined;
  private notified = true;
  private draining=false;
  private lightReactionMessage:{messageId:string;conversationId:string;seq:number;expiresAt:number}|undefined;
  private lastLightReaction=0;
  queueLightReaction(messageId:string):boolean{
    if(this.draining||this.active||this.options.store.isBusy()||!this.options.reactions?.enabled||!this.options.agent.runReaction||this.lightReactionMessage||Date.now()-this.lastLightReaction<(this.options.reactions.cooldownMs??60000))return false;
    const source=this.options.store.chatMessageForQQ(messageId),message=this.options.store.getMessage(messageId);
    if(!source||source.conversationId!==this.options.store.recorder.conversationId||source.recalled||!message||message.seq<=this.options.store.getCursor())return false;
    this.lightReactionMessage={messageId,conversationId:source.conversationId,seq:message.seq,expiresAt:Date.now()+30000};this.notify();return true;
  }
  private active=false;
  private activeCommand:number|null=null;
  private drainCommand:number|null=null;
  private contextRecovery=true;
  private activeReply: {messageRef:string;done:Promise<void>} | undefined;
  private currentRun: {view:ActiveReplyRun; controller:AbortController; done:Promise<RunCancelResult>; finish(result:RunCancelResult):void} | undefined;
  get activeRun():ActiveReplyRun|null { return this.currentRun ? {...this.currentRun.view} : null; }
  cancelRun(runId:string):Promise<RunCancelResult> {
    const run=this.currentRun;
    if(!run||run.view.runId!==runId)return Promise.resolve('already_finished');
    if(!run.controller.signal.aborted) {
      this.runPhase('cancelling');
      run.controller.abort(new Error('RUN_CANCELLED_BY_OPERATOR'));
    }
    return run.done;
  }
  private runPhase(phase:ActiveReplyRun['phase']):void {
    const run=this.currentRun;
    if(!run||run.controller.signal.aborted||run.view.phase===phase)return;
    run.view.phase=phase;
    this.options.store.recorder.append('run.progress',{phase},`run:${run.view.runId}:${phase}`,{runId:run.view.runId});
  }
  requestDrain():void { if(this.draining)return; this.draining=true; this.options.store.invalidateReplyDecisions('draining'); this.drainCommand=this.activeCommand; this.options.scheduler?.requestDrain();this.options.backgroundActions?.requestDrain?.();this.notify(); }
  get isProcessing():boolean { return this.active || this.options.store.peekPendingBatch()!==null; }
  get isDrained():boolean { return this.draining && !this.active && this.options.store.peekPendingBatch()===null && this.drainCommand===null && (!this.options.scheduler||this.options.scheduler.isDrained); }

  constructor(private readonly options: {
    store: BridgeStore; agent: AgentRunner; sender: MessageSender; logger: Logger;
    batchSize: number; replyMaxChars: number; retryMs: number;
    workspace: string; imageMaxBytes: number; imageTimeoutMs: number; imageFetch?:typeof globalThis.fetch;
    speech?: SpeechProvider | null; voiceReplyEnabled?: boolean;
    voiceReplyProbability?: number; ttsMaxChars?: number; random?: () => number;
    replyReceiptWaitMs?: number;
    stickers?: StickerSync; stickerMaxPerRun?: number;
    reactions?:{enabled:boolean;maxPerRun:number;cooldownMs?:number};
    scheduler?:Scheduler; taskTools?:TaskTools;
    helpText?:()=>string;
    backgroundActions?:{readonly hasPending:boolean;runNext(signal:AbortSignal):Promise<boolean>;requestDrain?():void};
    beforeContext?:(batch:import('./types.js').PendingBatch,signal:AbortSignal)=>Promise<void>;
  }) {}

  notify(): void { this.notified = true; this.wake?.(); }

  async run(signal: AbortSignal): Promise<void> {
    const { store, agent, logger, batchSize, retryMs } = this.options;
    const abort = () => this.wake?.();
    signal.addEventListener('abort', abort, { once: true });
    try {
      while (!signal.aborted) {
        this.notified = false;
        const command = store.getPendingCommand();
        if(this.draining && !store.peekPendingBatch() && (this.drainCommand===null || command?.id!==this.drainCommand)) {
          await new Promise<void>(resolve=>{this.wake=resolve;if(this.notified||signal.aborted)resolve();});
          this.wake=undefined;continue;
        }
        if (command && (!this.draining || this.drainCommand===command.id)) {
          this.active=true;this.activeCommand=command.id;
          try {
            await this.processCommand(command, signal);
            this.drainCommand=null;
          } catch {
            if (signal.aborted) break;
            try { await delay(retryMs, undefined, { signal }); } catch { break; }
          } finally {this.active=false;this.activeCommand=null;}
          continue;
        }
        if(!this.draining&&this.options.backgroundActions?.hasPending&&!store.isBusy()) {
          this.active=true;store.setScheduledBusy(true);let executed=false;
          try {executed=await this.options.backgroundActions.runNext(signal);} finally {store.setScheduledBusy(false);this.active=false;}
          if(executed)continue;
        }
        if(!this.draining&&this.options.scheduler?.hasPending&&!store.isBusy()) {
          this.active=true;store.setScheduledBusy(true);let executed=false;
          try {executed=await this.options.scheduler.runNext(signal);} finally {store.setScheduledBusy(false);this.active=false;}
          if(executed)continue;
        }
        if(!this.draining&&this.lightReactionMessage&&!store.isBusy()){
          const queued=this.lightReactionMessage;this.lightReactionMessage=undefined;const messageId=queued.messageId,message=store.getMessage(messageId),source=store.chatMessageForQQ(messageId);
          if(message&&message.seq===queued.seq&&message.seq>store.getCursor()&&queued.expiresAt>Date.now()&&source?.conversationId===queued.conversationId&&queued.conversationId===store.recorder.conversationId&&!source.recalled&&agent.runReaction){
            const runId=randomUUID(),runController=new AbortController(),runSignal=AbortSignal.any([signal,runController.signal]);
            this.active=true;store.setScheduledBusy(true);this.lastLightReaction=Date.now();let finish!:(result:RunCancelResult)=>void;
            this.currentRun={view:{runId,conversationId:store.recorder.conversationId,throughSeq:message.seq,startedAt:Date.now(),phase:'generating'},controller:runController,done:new Promise(resolve=>{finish=resolve;}),finish:result=>finish(result)};
            store.recorder.append('run.started',{throughSeq:message.seq,messageIds:[messageId],replyAllowed:false,kind:'reaction'},undefined,{runId});
            try{
              const deliveries=this.replyTools(message.seq,runSignal,runId,signal,1,{messageId,addOnly:true});
              await agent.runReaction(message,runSignal,{
                send:async()=>{throw new ReplyToolError('REACTION_ONLY','This turn only permits one reaction.');},
                reactMessage:deliveries.tools.reactMessage,
              },event=>store.recorder.append(event.type,event.payload,undefined,{runId,...(event.itemId?{itemId:event.itemId}:{})}),runId);
              store.recorder.append('run.completed',{kind:'reaction'},undefined,{runId});
            }
            catch{store.recorder.append(runController.signal.aborted?'run.cancelled':'run.failed',{kind:'reaction'},undefined,{runId});}
            finally{this.currentRun.finish(runController.signal.aborted?'cancelled':'already_finished');this.currentRun=undefined;store.setScheduledBusy(false);this.active=false;}
            continue;
          }
        }
        const batch = this.draining?store.peekPendingBatch():store.openOrCreateBatch(batchSize);
        if (!batch) {
          await new Promise<void>((resolve) => {
            this.wake = resolve;
            if (this.notified || signal.aborted) resolve();
          });
          this.wake = undefined;
          continue;
        }
        this.active = true;
        const started = Date.now();
        const runId = randomUUID();
        let stage = 'agent';
        let replyIndex: number | undefined;
        let deliveries: ReturnType<Processor['replyTools']> | undefined;
        const runController=new AbortController();
        const runSignal=AbortSignal.any([signal,runController.signal]);
        try {
          if(this.contextRecovery&&agent.recoverContext) {
            const session=store.getSessionId(),pendingIds=store.pendingContextBatchIds();
            await agent.recoverContext(session,receipt=>{
              const known=pendingIds.includes(receipt.batchId);
              if(store.commitContext(receipt)&&session===null&&known&&receipt.conversationId===store.recorder.conversationId)store.setSessionId(receipt.session);
            },pendingIds);
          }
          this.contextRecovery=false;
          if (batch.modelStarted || batch.replies !== null) {
            store.abandonBatch(batch.throughSeq, 'interrupted');
            logEvent(logger, 'warn', 'processor.batch.interrupted', {
              through_seq: batch.throughSeq, next_reply_index: batch.nextReplyIndex,
              total: batch.replies?.length, replayed: false,
            });
            continue;
          }
          let finish!:(result:RunCancelResult)=>void;
          this.currentRun={view:{runId,conversationId:store.recorder.conversationId,throughSeq:batch.throughSeq,startedAt:started,phase:'preparing'},
            controller:runController,done:new Promise(resolve=>{finish=resolve;}),finish:result=>finish(result)};
          store.markGenerationStarted(batch.throughSeq);
          store.recorder.append('run.started', { throughSeq: batch.throughSeq, messageIds: batch.messages.map(message => message.messageId), replyAllowed: batch.replyAllowed }, `run:${runId}:start`, { runId });
          await this.observeActivity(runId,'prepare','prepare',async()=>this.options.beforeContext?.(store.getBatch(batch.throughSeq),runSignal));
          runSignal.throwIfAborted();
          const context=store.prepareContext(store.getBatch(batch.throughSeq));
          logEvent(logger, 'info', 'processor.batch.started', {
            through_seq: batch.throughSeq, count: batch.messages.length, reply_allowed: batch.replyAllowed,
            next_reply_index: batch.nextReplyIndex,
          });
          deliveries = this.replyTools(batch.throughSeq, runSignal, runId, signal);
          this.runPhase('generating');
          let observedEvent = 0;
          const result = await agent.run({...store.getBatch(batch.throughSeq),context,runId}, store.getSessionId(), id => {
            stage = 'session_save';
            store.setSessionId(id);
            stage = 'agent';
          }, runSignal, deliveries.tools, event => {
            if(event.type==='context.committed')store.commitContext(event.payload as unknown as ContextCommit);
            const sequence = ++observedEvent;
            store.recorder.append(event.type,
              { ...event.payload, ...(event.type === 'usage.recorded' ? { usageId: event.payload.usageId ?? `${runId}:${sequence}` } : {}) },
              `${runId}:${event.type}:${event.itemId ?? sequence}${event.type==='thinking.updated'?`:${sequence}`:''}`, { runId, ...(event.itemId ? { itemId: event.itemId } : {}) });
          },this.options.taskTools);
          runSignal.throwIfAborted();
          // Non-persistent adapters have no Pi acknowledgement channel; their successful
          // return is the explicit context boundary. Pi always acknowledges its file entry.
          if(!agent.supportsContextCommits)store.commitContext({batchId:context.batchId,conversationId:context.conversationId,
            session:store.getSessionId()??'',entryId:`adapter:${context.batchId}`,versions:context.versions,recallEventIds:context.recalls?.map(event=>event.eventId)});
          stage = 'reply_prepare';
          const usedTools = store.listReplyRequests(batch.throughSeq).length > 0;
          if (usedTools && result.messages.length > 0) throw new Error('Tool replies must not be repeated in the final output.');
          const messageIndices: number[] = [];
          const replies = usedTools ? store.getBatch(batch.throughSeq).replies!
            : batch.replyAllowed ? this.prepareReplies(result.messages, batch.throughSeq, messageIndices) : [];
          stage = 'replies_save';
          if (usedTools) store.finishGeneration(batch.throughSeq);
          else store.saveReplies(batch.throughSeq, replies, messageIndices, result.messages);
          logEvent(logger, 'info', 'processor.batch.result_saved', {
            through_seq: batch.throughSeq, message_count: result.messages.length, reply_count: replies.length,
            reply_allowed: batch.replyAllowed, duration_ms: Date.now() - started,
          });
          stage = 'send';
          this.runPhase('sending');
          await deliveries.flush();
          await this.deliverPending(batch.throughSeq, runSignal, runId, (value, index) => { stage = value; replyIndex = index; },signal);
          runSignal.throwIfAborted();
          stage = 'batch_complete';
          const replyCount = store.getBatch(batch.throughSeq).replies?.length ?? 0;
          store.completeBatch(batch.throughSeq, { runId, durationMs: Math.max(0, Date.now() - (batch.messages.find(message => message.trigger)?.time ?? batch.messages[0]?.time ?? started / 1000) * 1000), replyAllowed: batch.replyAllowed });
          logEvent(logger, 'info', 'processor.batch.completed', {
            through_seq: batch.throughSeq, cursor: batch.throughSeq, reply_count: replyCount, duration_ms: Date.now() - started,
          });
        } catch (error) {
          this.contextRecovery=true;
          // Already accepted sends finish independently of model execution. A failed
          // execution never receives the same user input a second time.
          try { await deliveries?.flush(); } catch { /* Stored attempt markers prevent resends. */ }
          const metadata = error as {code?:unknown;providerStatus?:unknown;message?:unknown;modelFailure?:unknown}|null;
          const errorCode = typeof metadata?.code === 'string' && /^PI_[A-Z_]{1,60}$/.test(metadata.code) ? metadata.code : undefined;
          const httpStatus = typeof metadata?.providerStatus === 'number' && Number.isInteger(metadata.providerStatus)
            && metadata.providerStatus >= 400 && metadata.providerStatus <= 599 ? metadata.providerStatus : undefined;
          const operatorCancelled=runController.signal.aborted;
          store.recorder.append(operatorCancelled?'run.cancelled':'run.failed', { throughSeq: batch.throughSeq, durationMs: Date.now() - started,
            ...(operatorCancelled?{reason:'operator'}:{}),
            status: runSignal.aborted ? 'cancelled' : 'failed', ...(errorCode ? {errorCode,error:typeof metadata?.message==='string'?metadata.message.slice(0,600):errorCode}:{}),
            ...(httpStatus?{httpStatus}:{}) }, `run:${runId}:end`, { runId });
          logEvent(logger, operatorCancelled?'info':'warn', operatorCancelled?'processor.batch.cancelled':'processor.batch.failed', {
            through_seq: batch.throughSeq, stage, reply_index: replyIndex, replayed: false, error_code:errorCode,
            http_status:httpStatus, duration_ms: Date.now() - started,
          });
          if (metadata?.modelFailure === true && batch.replyAllowed && !runSignal.aborted) {
            try {
              await this.options.sender.sendText(modelErrorReply(error), signal);
              logEvent(logger, 'info', 'processor.model_error_reply.sent', { through_seq: batch.throughSeq, run_ref: runId });
            } catch {
              logEvent(logger, 'warn', 'processor.model_error_reply.failed', { through_seq: batch.throughSeq, run_ref: runId });
            }
          }
          try { store.abandonBatch(batch.throughSeq, runSignal.aborted ? 'cancelled' : 'failed', runId); }
          catch {
            // A storage outage may delay cleanup, but model_started ensures the
            // next loop or process can only abandon this execution, never rerun it.
            if (!signal.aborted) try { await delay(retryMs, undefined, { signal }); } catch { break; }
          }
          if (signal.aborted) break;
        } finally {
          if(this.currentRun?.view.runId===runId) {
            this.currentRun.finish(runController.signal.aborted?'cancelled':'already_finished');this.currentRun=undefined;
          }
          this.active = false;
        }
      }
    } finally { signal.removeEventListener('abort', abort); this.wake = undefined; }
  }

  private replyTools(throughSeq: number, signal: AbortSignal, runId: string, deliverySignal:AbortSignal=signal,reactionLimit=this.options.reactions?.maxPerRun??3,reactionConstraint?:{messageId:string;addOnly?:boolean}): { tools: ReplyTools; flush(): Promise<void> } {
    const { store, logger } = this.options;
    let tail = Promise.resolve();
    let failed = false;
    let failure: unknown;
    let recallOperationId: string | undefined;
    let reactionSuccesses=0;
    const reactionAdds=new Map<string,ReactionResult>();
    const tools: ReplyTools = {
      ...(this.options.reactions?.enabled&&this.options.sender.reactMessage?{reactMessage:async(input:import('./reaction-contract.js').ReactionRequest,metadata?:{toolCallId?:string}):Promise<ReactionResult>=>{
        let request:Required<import('./reaction-contract.js').ReactionRequest>;try{request=validateReactionRequest(input);}catch(error){throw new ReplyToolError('REACTION_INVALID_EMOJI',(error as Error).message);}
        if(reactionConstraint){
          if(request.messageId!==reactionConstraint.messageId)throw new ReplyToolError('REACTION_TARGET_RESTRICTED','Light reaction turns may only react to the selected target message.');
          if(reactionConstraint.addOnly&&request.action!=='add')throw new ReplyToolError('REACTION_ACTION_RESTRICTED','Light reaction turns only permit action add.');
        }
        const {emojiId,emoji}=normalizeReactionEmoji(request.emoji),key=`${request.messageId}:${emojiId}`;
        const base={messageId:request.messageId,emojiId,emoji,action:request.action};
        if(signal.aborted)return {...base,status:'cancelled',code:'RUN_CANCELLED'};
        const source=store.chatMessageForQQ(request.messageId);if(!source||source.conversationId!==store.recorder.conversationId||source.recalled)throw new ReplyToolError(source?.recalled?'REACTION_TARGET_RECALLED':'REACTION_TARGET_UNKNOWN','Reaction requires an existing, unrecalled message from this conversation.');
        if(request.action==='add'&&(reactionAdds.has(key)||store.reactions.list(request.messageId).some(item=>item.emojiId===emojiId&&item.selfReacted)))return {...(reactionAdds.get(key)??{...base,status:'sent'}),idempotent:true};
        if(reactionSuccesses>=reactionLimit)throw new ReplyToolError('REACTION_LIMIT_REACHED','The per-run reaction limit has been reached.');
        const operationId=`${runId}:${metadata?.toolCallId??randomUUID()}`;
        const existing=store.reactions.begin(operationId,runId,request.messageId,emojiId,request.action);if(existing!==undefined)return existing??{...base,status:'unconfirmed',code:'REACTION_INTERRUPTED'};
        store.recorder.append('reaction.updated',{...base,status:'started'},undefined,{runId});
        let result:ReactionResult;
        try{
          await this.options.sender.reactMessage!(request.messageId,emojiId,request.action==='add',deliverySignal,{messageRef:`reaction:${operationId}`,conversationId:store.recorder.conversationId,origin:'model',logicalMessageIndex:0,partIndex:0,runId});
          result={...base,status:'sent'};reactionSuccesses++;
          store.reactions.self(request.messageId,emojiId,request.action==='add');
          if(request.action==='add')reactionAdds.set(key,result);else reactionAdds.delete(key);
        }catch(error){const detail=error as {deliveryStatus?:string;code?:string};result={...base,status:signal.aborted&&detail.deliveryStatus==='failed'?'cancelled':detail.deliveryStatus==='failed'?'failed':'unconfirmed',code:detail.code&&/^[A-Z_]{1,100}$/u.test(detail.code)?detail.code:'REACTION_UNCONFIRMED'};}
        store.reactions.finish(operationId,result);store.recorder.append('reaction.updated',{...result},undefined,{runId});
        if(result.status==='sent')store.recorder.append('message.reactions.updated',{messageId:request.messageId,reactions:store.reactions.list(request.messageId)},undefined,{runId});
        return result;
      }}:{}),
      send: async (request, metadata) => {
        if (signal.aborted) throw new Error('Reply acceptance cancelled.');
        const requestedStickers = request.messages.filter(message => message.type === 'sticker').length;
        if (requestedStickers && !this.options.stickers) throw new ReplyToolError('STICKERS_DISABLED', 'The sticker library is disabled.');
        const used = store.listReplyRequests(throughSeq).reduce((count, item) => count + item.messages.filter(message => message.type === 'sticker').length, 0);
        let remaining = Math.max(0, (this.options.stickerMaxPerRun ?? 1) - used), rejected = 0;
        const messages = request.messages.filter(message => message.type !== 'sticker' || remaining-- > 0 || (++rejected, false));
        if (!messages.length) throw new ReplyToolError('STICKER_LIMIT_REACHED', 'The sticker limit for this run has been reached.');
        request = { messages };
        await this.validateReplyTargets(request.messages,signal);
        if(signal.aborted)throw new Error('Reply acceptance cancelled.');
        this.replyTargets(request.messages);
        const requestId = randomUUID();
        const messageIndices: number[] = [];
        const parts = this.prepareReplies(request.messages, throughSeq, messageIndices);
        store.appendReplyRequest(throughSeq, requestId, request.messages, parts, messageIndices,metadata?.toolCallId);
        logEvent(logger, 'info', 'processor.reply_tool.accepted', {
          through_seq: throughSeq, run_ref: runId, request_ref: fingerprint(requestId), message_count: request.messages.length,
        });
        tail = tail.then(async () => {
          if (failed) return;
          try { await this.deliverPending(throughSeq, signal, runId,undefined,deliverySignal); }
          catch (error) { failed = true; failure = error; }
        });
        const receipt = await waitForReplyReceipt({
          read: () => {
            // A storage failure cannot provide a trustworthy receipt. Stop the
            // execution; the durable attempt markers still forbid replay.
            const receipt = store.replyReceipt(requestId);
            if (failed && receipt.messages!.some(message => message.status === 'pending')) throw failure;
            return receipt;
          },
          subscribe: changed => store.recorder.subscribe(changed), settled: tail, signal,
          timeoutMs: this.options.replyReceiptWaitMs,
        });
        return rejected ? { ...receipt, notice: `${receipt.notice ?? ''} ${rejected} sticker item(s) rejected: STICKER_LIMIT_REACHED.`.trim() } : receipt;
      },
      recall: async (request, metadata) => {
        if(signal.aborted)throw new Error('Reply recall cancelled.');
        const operationId=metadata?.operationId??metadata?.toolCallId??randomUUID();
        if(recallOperationId!==undefined&&recallOperationId!==operationId)
          throw new ReplyToolError('RECALL_LIMIT_REACHED','recall_message may be called at most once per agent run, including failed or unconfirmed attempts.');
        const existing=store.beginReplyRecall(request.messageRef,operationId);
        recallOperationId=operationId;
        if(existing==='started')return {messageRef:request.messageRef,status:'unconfirmed',parts:[],code:'RECALL_INTERRUPTED'};
        if(existing)return existing;
        const active=this.activeReply;
        if(active?.messageRef===request.messageRef)await active.done;
        signal.throwIfAborted();
        const parts=store.replyLedger.parts(request.messageRef,store.recorder.conversationId);
        const cancelledParts=parts.filter(part=>part.state==='cancelled').length;
        const sent=parts.filter(part=>['acknowledged','recalled','started','unconfirmed'].includes(part.state));
        let result:RecallToolReceipt;
        if(!sent.length)result={messageRef:request.messageRef,status:cancelledParts===parts.length?'cancelled':'failed',parts:[],cancelledParts,
          ...(cancelledParts===parts.length?{}:{code:'RECALL_NOT_DELIVERED'})};
        else if(sent.every(part=>part.state==='recalled'))result={messageRef:request.messageRef,status:'already_recalled',cancelledParts,
          parts:sent.filter(part=>part.messageId).map(part=>({messageId:part.messageId!,partIndex:part.partIndex,status:'already_recalled'}))};
        else if(!this.options.sender.recallMessage)result={messageRef:request.messageRef,status:'failed',parts:[],cancelledParts,code:'RECALL_UNAVAILABLE'};
        else {
          try {result={...await this.options.sender.recallMessage(request.messageRef,operationId,signal),cancelledParts};}
          catch(error){result={messageRef:request.messageRef,status:'unconfirmed',parts:[],cancelledParts,
            code:typeof (error as {code?:unknown})?.code==='string'&&/^[A-Z][A-Z0-9_]{0,99}$/.test((error as {code:string}).code)?(error as {code:string}).code:'RECALL_UNCONFIRMED'};}
          for(const event of result.events??[])store.applyRecall(event);
        }
        store.finishReplyRecall(operationId,result);
        logEvent(logger,result.status==='failed'||result.status==='unconfirmed'?'warn':'info','processor.reply.recalled',{
          run_ref:runId,message_ref:fingerprint(request.messageRef),status:result.status,cancelled_parts:cancelledParts,part_count:result.parts.length,code:result.code});
        return result;
      },
    };
    return { tools, async flush() { await tail; if (failed) throw failure; } };
  }

  private observeActivity<T>(runId:string,kind:ActivityKind,name:ActivityName,action:()=>Promise<T>):Promise<T> {
    return withActivityReporter(event=>{try{this.options.store.recorder.append('activity.updated',{...event},undefined,{runId});}catch{}},publishProcessSample,()=>activity(kind,name,action));
  }

  private async deliverPending(throughSeq: number, signal: AbortSignal, runId: string,
    progress: (stage: string, index: number) => void = () => {}, deliverySignal:AbortSignal=signal): Promise<void> {
    const { store, sender, logger } = this.options;
    const imageOptions = { workspace: this.options.workspace, maxBytes: this.options.imageMaxBytes, timeoutMs: this.options.imageTimeoutMs, logger,fetch:this.options.imageFetch };
    while (!signal.aborted) {
      const batch = store.getBatch(throughSeq);
      const index = batch.nextReplyIndex;
      if (index >= (batch.replies?.length ?? 0)) return;
      let part = batch.replies![index]!;
      const request = store.listReplyRequests(throughSeq).find(request => request.startIndex <= index && request.endIndex > index);
      const requestRef = request ? fingerprint(request.requestId) : `final:${throughSeq}`;
      const durable=store.replyLedger.part(throughSeq,index);
      if(durable?.state==='cancelled'){store.skipCancelledReply(throughSeq,index);continue;}
      let stage = 'attempt_save';
      let sendStarted: number | undefined;
      let acknowledged = false;
      const attemptedAt = Date.now();
      const replyType = typeof part === 'string' ? 'text' : part.type;
      const fields = { through_seq: throughSeq, run_ref: runId, request_ref: requestRef, delivery_id: `${throughSeq}:${index}`, reply_index: index, type: replyType };
      // Persist before preparing or calling NapCat. Storage failures stop this
      // batch; they cannot turn a potentially delivered message into a retry.
      store.beginReplyAttempt(throughSeq, index);
      let releaseActive: (()=>void)|undefined;
      const active=durable?{messageRef:durable.messageRef,done:new Promise<void>(resolve=>{releaseActive=resolve;})}:undefined;
      this.activeReply=active;
      try {
        if (typeof part !== 'string' && part.type === 'image' && !part.file.startsWith('base64://')) {
          stage = 'image_prepare'; progress(stage, index);
          logEvent(logger, 'info', 'processor.image.prepare_started', fields);
          const imageFile=part.file;
          const prepared = await this.observeActivity(runId,'prepare','prepare',()=>prepareImageReply(imageFile, imageOptions, signal));
          stage = 'image_save'; progress(stage, index);
          store.saveImage(throughSeq, index, prepared.file);
          part.file = prepared.file;
          logEvent(logger, 'info', 'processor.image.prepared', { ...fields, duration_ms: Date.now() - attemptedAt });
        }
        if (typeof part !== 'string' && part.type === 'voice' && !part.file) {
          stage = 'voice_prepare'; progress(stage, index);
          logEvent(logger, 'info', 'processor.voice.prepare_started', fields);
          let preparedFile: string | undefined;
          try {
            if (!this.options.voiceReplyEnabled || !this.options.speech || !sender.sendVoice) throw new Error('Voice tools unavailable');
            const voiceText=part.text;
            const prepared = await this.observeActivity(runId,'prepare','voice',()=>this.options.speech!.synthesize(voiceText, signal));
            if (!isMp3Snapshot(prepared.file)) throw new Error('Invalid voice snapshot');
            preparedFile = prepared.file;
          } catch {
            if (signal.aborted) throw new Error('Voice preparation aborted');
            stage = 'voice_fallback_save'; progress(stage, index);
            store.fallbackVoice(throughSeq, index);
            part = part.text;
            logEvent(logger, 'warn', 'processor.voice.fallback', { ...fields, duration_ms: Date.now() - attemptedAt });
          }
          if (preparedFile !== undefined && typeof part !== 'string') {
            stage = 'voice_save'; progress(stage, index);
            store.saveVoice(throughSeq, index, preparedFile);
            part.file = preparedFile;
            logEvent(logger, 'info', 'processor.voice.prepared', { ...fields, duration_ms: Date.now() - attemptedAt });
          }
        }
        if (signal.aborted) throw new Error('Reply delivery cancelled.');
        stage = 'send'; progress(stage, index);
        let receipt: Awaited<ReturnType<typeof sender.sendText>>;
        const latest=store.replyLedger.part(throughSeq,index);
        if(latest?.cancelRequested){
          store.replyLedger.status(throughSeq,index,'cancelled');store.skipCancelledReply(throughSeq,index);continue;
        }
        sendStarted = Date.now();
        logEvent(logger, 'info', 'processor.reply.send_started', fields);
        const sendPart=part;
        receipt = await this.observeActivity(runId,'send','send',()=>transmitReply(sendPart,sender,deliverySignal,durable?.firstPart?durable.replyTo:undefined,durable?{...store.replyLedger.metadata(durable),runId}:undefined));
        acknowledged = true;
        logEvent(logger, 'info', 'processor.reply.sent', { ...fields, duration_ms: Date.now() - sendStarted, ...(receipt?.messageId ? { message_ref: receipt.messageId } : {}) });
        stage = 'reply_ack'; progress(stage, index);
        let assets:import('./chat-context-contract.js').ChatAsset[]|undefined;
        if(typeof part!=='string'&&(part.type==='image'||part.type==='voice')&&part.file)try{assets=[await saveChatAsset(this.options.workspace,part.file,part.type)];}
        catch{logEvent(logger,'warn','processor.reply.chat_media_failed',fields);}
        const saved = store.acknowledgeReply(throughSeq, index, receipt?.messageId,assets);
        if (!saved.mediaSaved) logEvent(logger, 'warn', 'processor.reply.media_snapshot_failed', fields);
        logEvent(logger, 'info', 'processor.reply.acknowledged', fields);
      } catch (error) {
        const errorCode = deliveryErrorCode(error, stage);
        const status = acknowledged ? 'acknowledged' : sendStarted === undefined ? 'failed' : deliveryFailureStatus(error);
        const retcode = deliveryRetcode(error);
        logEvent(logger, 'warn', 'processor.reply.failed', { ...fields, stage, status, error_code: errorCode, retcode, duration_ms: Date.now() - attemptedAt });
        if (acknowledged) throw error;
        if(errorCode==='RUN_CANCELLED'||signal.aborted&&sendStarted===undefined) {
          if(errorCode==='RUN_CANCELLED')void this.cancelRun(runId);
          store.cancelPreparedReply(throughSeq,index);continue;
        }
        store.failReply(throughSeq, index, sendStarted === undefined ? 'failed' : deliveryFailureStatus(error), stage, errorCode, retcode);
        if(durable&&/^QUOTE_TARGET_/.test(errorCode))store.cancelReply(durable.messageRef,errorCode);
      } finally {
        if(this.activeReply===active)this.activeReply=undefined;
        releaseActive?.();
      }
    }
  }

  private prepareReplies(messages: OutputMessage[], throughSeq: number, messageIndices?:number[]): ReplyPart[] {
    return prepareReplyParts(messages,this.options,throughSeq,messageIndices);
  }

  private replyTargets(messages: OutputMessage[]): Array<{id:string;index:number}> {
    const targets:Array<{id:string;index:number}>=[];
    for(const [index,message] of messages.entries())if('replyTo' in message&&message.replyTo){
      const source=this.options.store.chatMessageForQQ(message.replyTo);
      if(!source)throw new ReplyToolError('QUOTE_TARGET_UNKNOWN','The reply target is not a recorded QQ message.',index);
      if(source.conversationId!==this.options.store.recorder.conversationId)throw new ReplyToolError('QUOTE_TARGET_FORBIDDEN','The reply target belongs to another conversation.',index);
      if(source.recalled)throw new ReplyToolError('QUOTE_TARGET_RECALLED','The reply target has been recalled.',index);
      targets.push({id:message.replyTo,index});
    }
    return targets;
  }
  private async validateReplyTargets(messages: OutputMessage[], signal: AbortSignal): Promise<void> {
    const targets=this.replyTargets(messages);
    if(targets.length&&this.options.sender.validateReplyTargets)try {await this.options.sender.validateReplyTargets(targets.map(target=>target.id),signal);}
    catch(error){
      const detail=error as {code?:string;messageIndex?:number;messageId?:string};
      if(detail.code&&/^QUOTE_TARGET_[A-Z_]+$/.test(detail.code))throw new ReplyToolError(detail.code,'The quoted message is unavailable for this reply.',
        targets.find(target=>target.id===detail.messageId)?.index??targets[detail.messageIndex??0]?.index);
      throw error;
    }
  }

  private async processCommand(command: PendingCommand, signal: AbortSignal): Promise<void> {
    const { store, agent, sender, logger } = this.options;
    const started = Date.now();
    let stage = 'execute';
    let result = command.result;
    logEvent(logger, 'info', result === null ? 'processor.command.started' : 'processor.command.resumed', {
      command_id: command.id, kind: command.kind, result, confirmation_only: result !== null,
    });
    try {
      if (result === null) {
        if (command.kind === 'new') {
          stage = 'session_reset';
          store.resetSessionForCommand(command.id);
          result = 'new';
        } else if (command.kind === 'help') {
          result = 'help';
          stage = 'result_save';
          store.saveCommandResult(command.id, result);
        } else {
          const sessionId = store.getSessionId();
          if (!sessionId) result = 'empty';
          else {
            try {
              stage = 'compact';
              if (!agent.compact) throw new Error('Agent compaction is unavailable.');
              let compactEvent = 0;
              await agent.compact(sessionId, signal, event => store.recorder.append(event.type,event.payload,
                `command:${command.id}:${event.type}:${++compactEvent}`, {runId:`command:${command.id}`,...(event.itemId?{itemId:event.itemId}:{})}),`command:${command.id}`);
              result = 'compacted';
            } catch {
              if (signal.aborted) throw new Error('Command aborted.');
              result = 'failed';
              logEvent(logger, 'warn', 'processor.command.operation_failed', {
                command_id: command.id, kind: command.kind, stage, duration_ms: Date.now() - started,
              });
            }
          }
          stage = 'result_save';
          store.saveCommandResult(command.id, result);
        }
        logEvent(logger, 'info', 'processor.command.result_saved', { command_id: command.id, kind: command.kind, result });
      }
      if (signal.aborted) return;
      stage = 'confirmation_send';
      logEvent(logger, 'info', 'processor.command.confirmation_started', { command_id: command.id, kind: command.kind, result });
      await sender.sendText(result==='help'&&this.options.helpText?this.options.helpText():commandReplies[result], signal);
      logEvent(logger, 'info', 'processor.command.confirmation_sent', { command_id: command.id, kind: command.kind, result });
      stage = 'command_ack';
      store.acknowledgeCommand(command.id);
      logEvent(logger, 'info', 'processor.command.completed', {
        command_id: command.id, kind: command.kind, result, duration_ms: Date.now() - started,
      });
    } catch (error) {
      if (!signal.aborted) logEvent(logger, 'warn', 'processor.command.failed', {
        command_id: command.id, kind: command.kind, stage, retry_ms: this.options.retryMs, duration_ms: Date.now() - started,
      });
      throw error;
    }
  }
}

/** Only bounded machine-readable codes reach logs; raw errors may contain credentials. */
function deliveryErrorCode(error: unknown, stage: string): string {
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(code)) return code;
    if (typeof code === 'number' && Number.isSafeInteger(code)) return String(code);
  }
  return stage === 'send' ? 'SEND_UNCONFIRMED' : `${stage.toUpperCase()}_FAILED`;
}

function deliveryFailureStatus(error: unknown): 'failed' | 'unconfirmed' {
  return error && typeof error === 'object' && (error as { deliveryStatus?: unknown }).deliveryStatus === 'failed'
    ? 'failed' : 'unconfirmed';
}

function deliveryRetcode(error: unknown): number | undefined {
  const code = error && typeof error === 'object' ? (error as { retcode?: unknown }).retcode : undefined;
  return typeof code === 'number' && Number.isSafeInteger(code) ? code : undefined;
}
