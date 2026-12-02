import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {once} from 'node:events';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import vm from 'node:vm';
import {DesktopIPC} from './bridge.mjs';

test('桌面 IPC 启动失败和掉线后可以恢复，现场请求不会重发', {timeout:5000}, async t=>{
 const dir=await mkdtemp('/tmp/codexweb-ipc-'),path=join(dir,'ipc.sock');
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const ipc=new DesktopIPC(path);
 await assert.rejects(ipc.owner('thread'),{code:'DESKTOP_UNAVAILABLE'});
 let socket,connections=0,initializations=0,steers=0;
 const server=net.createServer(client=>{
  socket=client;
  connections++;
  let buffer=Buffer.alloc(0);
  client.on('data',chunk=>{
   buffer=Buffer.concat([buffer,chunk]);
   while(buffer.length>=4){
    const size=buffer.readUInt32LE();
    if(buffer.length<size+4)return;
    const message=JSON.parse(buffer.subarray(4,4+size));
    buffer=buffer.subarray(4+size);
    if(message.method==='thread-follower-steer-turn'){steers++;client.destroy();return;}
    if(message.method==='initialize')initializations++;
    const result=message.method==='initialize'?{clientId:'client-'+connections}:{ownerClientId:'owner'};
    const body=Buffer.from(JSON.stringify({type:'response',requestId:message.requestId,resultType:'success',result}));
    const header=Buffer.alloc(4);
    header.writeUInt32LE(body.length);
    client.write(Buffer.concat([header,body]));
   }
  });
 });
 t.after(()=>{ipc.socket?.destroy();socket?.destroy();server.close();});
 server.listen(path);
 await once(server,'listening');
 // Advance beyond the failed-connection cooldown without waiting.
 ipc.retryConnectionAt=0;
 await Promise.all([ipc.owner('thread'),ipc.connect(),ipc.owner('thread')]);
 assert.equal(initializations,1);
 await assert.rejects(ipc.request('thread-follower-steer-turn',{}),{code:'DESKTOP_UNAVAILABLE'});
 await ipc.owner('thread');
 assert.equal(initializations,2);
 assert.equal(steers,1);
 assert.equal(ipc.clientId,'client-2');
});

test('连接失败可刷新，恢复后隐藏刷新按钮而不触发桌面跳转',async()=>{
 const source=await readFile(new URL('./public/app.js',import.meta.url),'utf8');
 const code=source.slice(source.indexOf('let questionKey='),source.indexOf('function showQuestions('));
 const nodes={notice:{textContent:'',dataset:{}},questions:{},text:{value:'draft'},model:{},effort:{},refreshConnection:{}};
 const calls=[];
 const ctx=vm.createContext({
  $:id=>nodes[id],selected:'thread',document:{hidden:false,body:{dataset:{view:'chat'}}},
  updateSendButton(){},modelsReady:Promise.resolve(),showModelSettings(){},
  api:async(path,params)=>{calls.push([path,params]);return {};}
 });
 vm.runInContext(code,ctx);
 const sync=status=>vm.runInContext('syncDesktopConnection('+JSON.stringify(status)+')',ctx);
 sync('unavailable');sync('syncing');assert.equal(calls.length,0);
 assert.equal(nodes.text.value,'draft');assert.equal(nodes.questions.inert,true);
 sync('notShared');await new Promise(setImmediate);
 assert.equal(nodes.refreshConnection.hidden,false);
 assert.equal(calls.length,0);
 sync('connected');await new Promise(setImmediate);
 assert.equal(nodes.notice.textContent,'');assert.equal(nodes.questions.inert,false);
 assert.equal(nodes.refreshConnection.hidden,true);
 assert.equal(nodes.model.disabled,false);
});

test('手动刷新只重新读取当前对话，期间防止重复请求',async()=>{
 const source=await readFile(new URL('./public/app.js',import.meta.url),'utf8');
 const start=source.indexOf("$('refreshConnection').onclick=");
 const end=source.indexOf('function updateSendButton',start);
 const button={disabled:false},messageLoads=new Set();
 let finish,calls=0;
 const ctx=vm.createContext({
  $:()=>button,selected:'thread',messageLoads,error:e=>{throw e;},
  messages:async()=>{
   calls++;
   messageLoads.add('thread');
   await new Promise(resolve=>finish=resolve);
   messageLoads.delete('thread');
  }
 });
 vm.runInContext(source.slice(start,end),ctx);
 const first=button.onclick();
 assert.equal(button.disabled,true);
 await button.onclick();
 assert.equal(calls,1);
 finish();
 await first;
 assert.equal(button.disabled,false);
});
