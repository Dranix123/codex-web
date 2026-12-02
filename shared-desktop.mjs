import {once} from 'node:events';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createConnection} from 'node:net';
import {homedir} from 'node:os';
import {join} from 'node:path';
import WebSocket from 'ws';
import {DesktopIPC,conversationActivity,pendingQuestions} from './bridge.mjs';
import {attachmentInput} from './local-files.mjs';

const run=promisify(execFile);
const appExecutable='/Applications/ChatGPT.app/Contents/MacOS/ChatGPT';
const unavailable=()=>Object.assign(Error('共享 App Server 未连接'),{code:'DESKTOP_UNAVAILABLE'});

// A stored thread alone does not establish that Desktop and Web share a daemon.
export class SharedDesktop extends DesktopIPC {
  ws;
  sequence=0;
  subscriptions=new Set();
  requests=new Map();
  answerWaiters=new Map();
  changingTurns=new Set();
  revertedEdits=new Map();

  constructor(path=join(process.env.CODEX_HOME||join(homedir(),'.codex'),'app-server-control','app-server-control.sock')){
    super(path);
  }

  async openConnection(){
    const ws=this.ws=new WebSocket('ws://localhost/rpc',{
      createConnection:()=>createConnection(this.socketPath),
      handshakeTimeout:2000,perMessageDeflate:false,maxPayload:100*1024*1024
    });
    ws.on('error',()=>{});
    ws.on('message',data=>{
      let message;
      try{message=JSON.parse(data);}catch{ws.terminate();return;}
      this.receiveRpc(message);
    });
    ws.on('close',()=>{
      if(this.ws!==ws)return;
      this.connected=false;
      const error=Object.assign(Error('共享 App Server 已断开，操作结果可能未知'),{code:'DESKTOP_UNAVAILABLE'});
      this.failRequests(this.pending,error);
      this.failRequests(this.answerWaiters,error);
      this.requests.clear();
      this.subscriptions.clear();
      this.sidebarStates.clear();
    });
    try{
      await once(ws,'open',{signal:AbortSignal.timeout(2500)});
      await this.call('initialize',{
        clientInfo:{name:'codexweb',title:'Codex Web',version:'0.1'},
        capabilities:{experimentalApi:true}
      },2500);
      this.writeRpc({method:'initialized'});
      this.connected=true;
    }catch(error){ws.terminate();throw error;}
  }

  failRequests(requests,error){
    for(const p of requests.values())p.reject(error);
    requests.clear();
  }

  writeRpc(message){
    if(this.ws?.readyState!==WebSocket.OPEN)throw unavailable();
    this.ws.send(JSON.stringify(message));
  }

  async request(method,params){
    await this.connect();
    return this.call(method,params);
  }

  call(method,params,timeout=8000){
    const id=++this.sequence;
    return this.waitFor(this.pending,id,{id,method,params},timeout);
  }

  waitFor(waiters,id,message,timeout){
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{
        waiters.delete(id);
        reject(Error('App Server 请求超时，操作结果可能未知'));
      },timeout);
      const waiter={
        resolve:result=>{clearTimeout(timer);resolve(result);},
        reject:error=>{clearTimeout(timer);reject(error);}
      };
      waiters.set(id,waiter);
      try{this.writeRpc(message);}catch(error){waiters.delete(id);waiter.reject(error);}
    });
  }

  receiveRpc(message){
    const {id,method,params}=message;
    if(!method&&id!=null){
      const waiter=this.pending.get(id);
      if(!waiter)return;
      this.pending.delete(id);
      if(message.error)waiter.reject(Error(message.error.message));
      else waiter.resolve(message.result);
      return;
    }
    if(method==='item/tool/requestUserInput'&&id!=null){
      this.requests.set(id,message);
    }else if(method==='serverRequest/resolved'){
      this.requests.delete(params.requestId);
      this.answerWaiters.get(params.requestId)?.resolve();
      this.answerWaiters.delete(params.requestId);
    }else if(method==='thread/status/changed'||method==='thread/readState/changed'){
      if(!this.watchedThreads.has(params.threadId))return;
      const previous=this.sidebarStates.get(params.threadId);
      this.sidebarStates.set(params.threadId,method==='thread/status/changed'
        ?{...previous,threadRuntimeStatus:params.status}
        :{...previous,hasUnreadTurn:params.readState.firstUnread!=null});
    }else if(method==='thread/closed'){
      this.subscriptions.delete(params.threadId);
      this.sidebarStates.delete(params.threadId);
    }
  }

  async desktopUsesSharedSocket(){
    if(process.platform!=='darwin')return false;
    const {stdout}=await run('/bin/ps',['-axo','pid=,comm=']);
    const pids=stdout.split('\n').map(line=>line.trim().split(/\s+/,2))
      .filter(([,command])=>command===appExecutable).map(([pid])=>pid);
    const endpoint='CODEX_APP_SERVER_WS_URL=ws+unix://localhost'+this.socketPath+':/rpc';
    for(const pid of pids){
      const processInfo=await run('/bin/ps',['eww','-p',pid,'-o','command=']).catch(()=>null);
      if(processInfo?.stdout.split(/\s+/).includes(endpoint))return true;
    }
    return false;
  }

  async owner(id){
    const {thread,readState}=await this.request('thread/read',{threadId:id});
    if(this.watchedThreads.has(id)&&readState)this.sidebarStates.set(id,{
      threadRuntimeStatus:thread.status,hasUnreadTurn:readState.firstUnread!=null
    });
    if(thread.status.type!=='notLoaded')return thread;
    if(!await this.desktopUsesSharedSocket())throw Object.assign(Error('桌面尚未连接到共享 App Server'),{code:'DESKTOP_NOT_SHARED'});
    return thread;
  }

  snapshot(id){
    if(this.snapshotReads.has(id))return this.snapshotReads.get(id);
    const read=this.readSnapshot(id).finally(()=>this.snapshotReads.delete(id));
    this.snapshotReads.set(id,read);
    return read;
  }

  async readSnapshot(id){
    let thread=await this.owner(id);
    if(thread.status.type==='notLoaded'||!this.subscriptions.has(id)){
      ({thread}=await this.request('thread/resume',{threadId:id,excludeTurns:true}));
      this.subscriptions.add(id);
    }
    const [{data},goalResult]=await Promise.all([
      this.request('thread/turns/list',{threadId:id,limit:12,sortDirection:'desc',itemsView:'full'}),
      this.request('thread/goal/get',{threadId:id}).catch(()=>({}))
    ]);
    const turns=data.reverse().map(turn=>({
      ...turn,turnId:turn.id,
      turnStartedAtMs:turn.startedAt==null?null:turn.startedAt*1000,
      finalAssistantStartedAtMs:turn.items.findLast(item=>item.type==='agentMessage'&&item.phase==='final_answer')?.startedAtMs
    }));
    const active=turns.findLast(turn=>turn.status==='inProgress');
    const requests=[...this.requests.values()].filter(({params})=>params.threadId===id&&params.turnId===active?.turnId);
    return {turns,requests,historyMode:thread.historyMode,threadRuntimeStatus:thread.status,threadGoal:goalResult.goal,cwd:thread.cwd};
  }

  async watchThreads(ids){
    this.sidebarWatchUntil=Date.now()+30000;
    this.watchedThreads=new Set(ids);
    for(const id of this.sidebarStates.keys())if(!this.watchedThreads.has(id))this.sidebarStates.delete(id);
    if(!ids.length)return;
    const {data}=await this.request('thread/list',{limit:100,useStateDbOnly:true});
    for(const thread of data)if(this.watchedThreads.has(thread.id))this.sidebarStates.set(thread.id,{...this.sidebarStates.get(thread.id),threadRuntimeStatus:thread.status});
  }

  async modelSettings(id){
    const thread=await this.owner(id);
    return {model:thread.model,reasoningEffort:thread.reasoningEffort};
  }

  async setModel(id,model,effort){
    await this.snapshot(id);
    await this.request('thread/settings/update',{threadId:id,model,...effort?{effort}:{}});
    return {applied:true};
  }

  async send(id,text,files=[],clientMessageId){
    await Promise.all([...this.answerReceipts.pending.values()].filter(p=>p.threadId===id).map(p=>p.promise));
    await this.snapshotReads.get(id)?.catch(()=>{});
    return this.sendInput(id,text,files,clientMessageId);
  }

  async changeTurn(id,change){
    if(this.changingTurns.has(id))throw Error('当前对话正在提交消息，请稍后重试');
    this.changingTurns.add(id);
    try{return await change();}
    finally{this.changingTurns.delete(id);}
  }

  sendInput(id,text,files,clientUserMessageId){
    return this.changeTurn(id,async()=>{
      const state=await this.snapshot(id);
      if(pendingQuestions(state).some(q=>q.isBlocking)||state.threadRuntimeStatus.activeFlags?.includes('waitingOnUserInput')){
        throw Error('请先提交当前问题的答案');
      }
      const {turnId,running}=conversationActivity(state);
      const input=[...(text.trim()?[{type:'text',text,text_elements:[]}]:[]),...attachmentInput(files)];
      const params={threadId:id,input,clientUserMessageId};
      if(turnId)return this.request('turn/steer',{...params,expectedTurnId:turnId});
      if(running)throw Error('正在同步运行中的轮次，请稍后重试');
      return this.request('turn/start',params);
    });
  }

  submitAsyncAnswer(id,text,clientMessageId){return this.sendInput(id,text,[],clientMessageId);}

  submitBlockingAnswer(id,requestId,result){
    if(this.requests.get(requestId)?.params.threadId!==id)throw Error('问题已失效，请刷新');
    return this.waitFor(this.answerWaiters,requestId,{id:requestId,result},8000);
  }

  async stop(id,turnId){
    const active=conversationActivity(await this.snapshot(id));
    if(active.turnId!==turnId)return {stopped:false};
    await this.request('turn/interrupt',{threadId:id,turnId});
    return {stopped:true};
  }

  editLastMessage(id,turnId,expectedText,text,clientUserMessageId){
    return this.changeTurn(id,async()=>{
      await this.snapshotReads.get(id)?.catch(()=>{});
      const state=await this.snapshot(id);
      if(conversationActivity(state).running||state.requests.length){
        throw Error('请等当前轮次结束再编辑消息');
      }
      const latest=state.turns.at(-1);
      let previous=this.revertedEdits.get(id);
      if(previous?.turnId!==turnId||previous.expectedText!==expectedText||previous.previousId!==latest?.turnId){
        const editable=sharedEditableMessage(state);
        if(editable?.turnId!==turnId||editable.text!==expectedText)throw Error('这条消息已变化或当前无法编辑，请刷新对话');
        previous={
          turnId,expectedText,previousId:state.turns.at(-2)?.turnId,
          input:latest.items.find(i=>i.type==='userMessage').content
        };
        await this.request('thread/revert',{threadId:id,beforeTurnId:turnId});
        this.revertedEdits.set(id,previous);
        if(this.revertedEdits.size>100)this.revertedEdits.delete(this.revertedEdits.keys().next().value);
      }
      const textIndex=previous.input.findIndex(item=>item.type==='text');
      const input=previous.input.map((item,index)=>index===textIndex?{...item,text,text_elements:[]}:item);
      await this.request('turn/start',{threadId:id,turnTrigger:'edit_user_message',input,clientUserMessageId});
      this.revertedEdits.delete(id);
    });
  }
  close(){this.ws?.terminate();}
}


export function sharedEditableMessage(state){
  if(state.historyMode!=='paginated'||conversationActivity(state).running||state.requests.length)return null;
  const turn=state.turns.at(-1);
  const messages=turn?.items.filter(item=>item.type==='userMessage')??[];
  if(messages.length!==1)return null;
  const input=messages[0].content;
  const text=input.filter(item=>item.type==='text');
  // Codex Web appends plain text file paths after mention inputs.
  const filePaths=attachmentInput(input.filter(item=>item.type==='mention'&&typeof item.path==='string')).find(item=>item.type==='text')?.text;
  if(text.length===2&&text[1].text===filePaths)text.pop();
  if(text.length!==1||!text[0].text.trim()||text[0].text.includes('<send_user_message_question_reply>'))return null;
  return {turnId:turn.turnId,text:text[0].text};
}
