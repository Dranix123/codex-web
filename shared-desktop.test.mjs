import test from 'node:test';
import assert from 'node:assert/strict';
import {SharedDesktop} from './shared-desktop.mjs';
import {pendingQuestions} from './bridge.mjs';

test('共享模式可以后台附加已保存的对话，独立模式下禁止接管',async()=>{
 const desktop=new SharedDesktop();
 let status={type:'notLoaded'};
 const calls=[];
 desktop.request=async(method,params)=>{
  calls.push([method,params]);
  if(method==='thread/read'||method==='thread/resume'){
   if(method==='thread/resume')status={type:'idle'};
   return {thread:{status,cwd:'/project'}};
  }
  if(method==='thread/goal/get')return {goal:null};
  return {data:[{id:'turn-1',status:'inProgress',startedAt:123,items:[]}]};
 };
 desktop.desktopUsesSharedSocket=async()=>false;
 await assert.rejects(desktop.snapshot('thread'),{code:'DESKTOP_NOT_SHARED'});
 assert.deepEqual(calls.map(([method])=>method),['thread/read']);
 desktop.desktopUsesSharedSocket=async()=>true;
 const state=await desktop.snapshot('thread');
 assert.equal(calls[2][0],'thread/resume');
 status={type:'active',activeFlags:[]};
 assert.equal(state.turns[0].turnId,'turn-1');
 assert.equal(state.turns[0].turnStartedAtMs,123000);
 await desktop.send('thread','补充指令',[],'client-1');
 assert.equal(calls.filter(([method])=>method==='thread/resume').length,1);
 assert.deepEqual(calls.at(-1),['turn/steer',{
  threadId:'thread',expectedTurnId:'turn-1',clientUserMessageId:'client-1',
  input:[{type:'text',text:'补充指令',text_elements:[]}]
 }]);
});

test('问题回答确认后可在同一轮插入新指令',async()=>{
 const desktop=new SharedDesktop();
 const request={id:9,method:'item/tool/requestUserInput',params:{
  threadId:'thread',turnId:'turn-1',isBlocking:true,questions:[{id:'color',question:'选择颜色'}]
 }};
 desktop.receiveRpc(request);
 desktop.snapshot=async()=>({
  turns:[{turnId:'turn-1',status:'inProgress',items:[]}],
  requests:[...desktop.requests.values()],
  threadRuntimeStatus:{type:'active',activeFlags:desktop.requests.size?['waitingOnUserInput']:[]}
 });
 const writes=[];
 desktop.writeRpc=m=>writes.push(m);
 desktop.request=async(method,params)=>writes.push({method,params});
 const responses={color:{answers:['蓝色']}};
 const answer=desktop.answer('thread',9,responses);
 const duplicate=desktop.answer('thread',9,responses);
 await new Promise(setImmediate);
 const steering=desktop.send('thread','保留原有颜色之外的设置',[],'client-2');
 assert.deepEqual(writes,[{id:9,result:{answers:responses}}]);
 desktop.receiveRpc({method:'serverRequest/resolved',params:{threadId:'thread',requestId:9}});
 await Promise.all([answer,duplicate,steering]);
 assert.equal(pendingQuestions(await desktop.snapshot('thread')).length,0);
 assert.equal(writes.length,2);
 assert.equal(writes[1].method,'turn/steer');
 assert.equal(writes[1].params.expectedTurnId,'turn-1');
 assert.equal(writes[1].params.input[0].text,'保留原有颜色之外的设置');
});

test('共享编辑只回退最新轮次，保留附件，提交失败后可继续原编辑',async()=>{
 const desktop=new SharedDesktop();
 const attachment={type:'localImage',path:'/project/photo.png'};
 const previous={turnId:'prior',status:'completed',items:[]};
 const latest={turnId:'latest',status:'completed',items:[
  {type:'userMessage',content:[{type:'text',text:'原文',text_elements:[]},attachment]}
 ]};
 const state={historyMode:'paginated',turns:[previous,latest],requests:[],threadRuntimeStatus:{type:'idle'}};
 const calls=[];
 desktop.snapshot=async()=>state;
 desktop.request=async(method,params)=>{
  calls.push([method,params]);
  if(method==='thread/revert')state.turns.pop();
  if(method==='turn/start'&&calls.length===2)throw Error('暂时不可用');
 };
 await assert.rejects(desktop.editLastMessage('thread','prior','原文','新文','one'),/已变化/);
 await assert.rejects(desktop.editLastMessage('thread','latest','原文','新文','one'),/暂时不可用/);
 await desktop.editLastMessage('thread','latest','原文','新文','one');
 assert.deepEqual(calls.map(([method])=>method),['thread/revert','turn/start','turn/start']);
 assert.deepEqual(calls[0][1],{threadId:'thread',beforeTurnId:'latest'});
 assert.deepEqual(calls[2][1].input,[{type:'text',text:'新文',text_elements:[]},attachment]);
 assert.equal(calls[2][1].clientUserMessageId,'one');
});
