import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import {scryptSync} from 'node:crypto';
import {createPasswordGate,parsePasswordHash,verifyPassword} from './auth.mjs';
const password='test-only-password-测试',salt=Buffer.alloc(16,7);
const hash='scrypt$32768$8$1$'+salt.toString('hex')+'$'+scryptSync(password,salt,64,{N:32768,r:8,p:1,maxmem:64*1024*1024}).toString('hex');
async function serve(t,configuredHash=hash){
 const gate=createPasswordGate(configuredHash);
 const server=http.createServer(async(req,res)=>{if(!await gate.handle(req,res,new URL(req.url,'http://localhost'))){res.writeHead(200,{'Content-Type':'application/json'});res.end('{"private":true}');}});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve);}));
 return 'http://127.0.0.1:'+server.address().port;
}
const login=(base,value,extra={})=>fetch(base+'/auth/login',{method:'POST',headers:{'Content-Type':'application/json',Origin:base,...extra},body:JSON.stringify({password:value})});
test('scrypt 格式校验、正确密码和错误密码',async()=>{
 assert.equal(parsePasswordHash(hash).key.length,64);
 assert.throws(()=>parsePasswordHash('plaintext'),/格式无效/);
 assert.equal(await verifyPassword(password,hash),true);
 assert.equal(await verifyPassword(password+'wrong',hash),false);
 assert.equal(await verifyPassword('',hash),false);
});
test('未解锁时拦截页面、私有脚本、项目和文件接口',async t=>{
 const base=await serve(t);
 assert.match(await (await fetch(base+'/')).text(),/输入访问密码/);
 for(const path of ['/api/bootstrap','/api/threads','/api/limits','/api/files/download?path=/tmp/private.txt'])assert.equal((await fetch(base+path)).status,401);
 for(const path of ['/api/files/browse','/api/files/upload','/api/projects/create'])assert.equal((await fetch(base+path,{method:'POST',body:'not authorised'})).status,401);
 const asset=await fetch(base+'/app.js',{redirect:'manual'});assert.equal(asset.status,303);assert.equal(asset.headers.get('location'),'/');
 const status=await (await fetch(base+'/auth/status')).json();assert.deepEqual(status,{configured:true,authenticated:false});
 assert.ok(!JSON.stringify(status).includes(hash));
});
test('输入一次密码即可访问不同功能，锁定后会话失效',async t=>{
 const base=await serve(t);
 assert.equal((await login(base,'wrong')).status,401);
 const result=await login(base,password,{'X-Forwarded-Proto':'https'});assert.equal(result.status,200);
 const cookie=result.headers.get('set-cookie');assert.match(cookie,/HttpOnly/);assert.match(cookie,/SameSite=Strict/);assert.match(cookie,/Max-Age=43200/);assert.match(cookie,/Secure/);
 const session=cookie.split(';')[0];
 for(const path of ['/','/api/bootstrap','/api/files/browse','/choices.js'])assert.equal((await fetch(base+path,{headers:{Cookie:session}})).status,200);
 const logout=await fetch(base+'/auth/logout',{method:'POST',headers:{Cookie:session,Origin:base}});assert.equal(logout.status,200);
 assert.equal((await fetch(base+'/api/bootstrap',{headers:{Cookie:session}})).status,401);
});
test('拒绝跨站解锁，并限制密码猜测次数',async t=>{
 const base=await serve(t);
 assert.equal((await login(base,password,{Origin:'https://other.example'})).status,403);
 for(let i=0;i<5;i++)assert.equal((await login(base,'wrong')).status,401);
 const limited=await login(base,password);assert.equal(limited.status,429);assert.ok(Number(limited.headers.get('retry-after'))>0);
});
test('未配置哈希时默认禁止访问',async t=>{
 const base=await serve(t,null);assert.equal((await login(base,password)).status,503);assert.equal((await fetch(base+'/api/bootstrap')).status,401);
});

test('伪造 Cookie、认证头和代理头不能创建登录状态',async t=>{
 const base=await serve(t);
 const headers={Cookie:'codexweb_session='+'A'.repeat(43),Authorization:'Bearer '+hash,'X-Forwarded-For':'127.0.0.1','X-Forwarded-Proto':'https','X-Codexweb-Token':'forged'};
 for(const method of ['GET','HEAD','POST','PUT','OPTIONS'])assert.equal((await fetch(base+'/api/bootstrap',{method,headers})).status,401);
 assert.equal((await (await fetch(base+'/auth/status',{headers})).json()).authenticated,false);
});
test('密码字段注入、对象、数组和哈希本身都不能代替密码',async t=>{
 const base=await serve(t);
 for(const value of [hash,{"$ne":null},[password],"' OR '1'='1"]){const r=await login(base,value);assert.equal(r.status,401);assert.equal(r.headers.get('set-cookie'),null);}
 assert.equal((await fetch(base+'/api/bootstrap')).status,401);
});
test('畸形与超长请求不解锁；合法密码仍可随后登录',async t=>{
 const base=await serve(t);
 for(const [body,status]of [['{"password":',400],[JSON.stringify({password:'x'.repeat(9000)}),413]]){
  const r=await fetch(base+'/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body});assert.equal(r.status,status);assert.equal(r.headers.get('set-cookie'),null);
 }
 assert.equal((await login(base,password)).status,200);
});
test('会话篡改、服务重建和服务端到期都拒绝旧凭证',async t=>{
 const base=await serve(t),response=await login(base,password),session=response.headers.get('set-cookie').split(';')[0];
 const last=session.at(-1),tampered=session.slice(0,-1)+(last==='A'?'B':'A');
 assert.equal((await fetch(base+'/api/bootstrap',{headers:{Cookie:tampered}})).status,401);
 const other=await serve(t);assert.equal((await fetch(other+'/api/bootstrap',{headers:{Cookie:session}})).status,401);
 const future=Date.now()+13*60*60*1000;t.mock.method(Date,'now',()=>future);
 assert.equal((await fetch(base+'/api/bootstrap',{headers:{Cookie:session}})).status,401);
});

async function pendingLogin(t,base,body){
 const url=new URL(base),socket=net.createConnection(Number(url.port),url.hostname);t.after(()=>socket.destroy());
 socket.on('error',()=>{});await new Promise(resolve=>socket.once('connect',resolve));
 const response=new Promise(resolve=>{let raw='';socket.on('data',chunk=>{raw+=chunk;if(raw.includes('\r\n\r\n'))resolve(Number(raw.split(' ')[1]));});});
 const bytes=Buffer.from(JSON.stringify(body));
 socket.write(`POST /auth/login HTTP/1.1\r\nHost: ${url.host}\r\nContent-Type: application/json\r\nContent-Length: ${bytes.length}\r\nConnection: close\r\n\r\n`);socket.write(bytes.subarray(0,1));
 await new Promise(resolve=>setTimeout(resolve,25));
 return {socket,response,finish:()=>socket.end(bytes.subarray(1))};
}
test('模拟慢速请求：单个未完成的登录不能占用全局验证锁', {timeout:5000},async t=>{
 const base=await serve(t),pending=await pendingLogin(t,base,{password});
 const r=await login(base,password);assert.equal(r.status,200);
 const session=r.headers.get('set-cookie').split(';')[0];assert.equal((await fetch(base+'/api/bootstrap',{headers:{Cookie:session}})).status,200);
 pending.socket.destroy();assert.equal((await fetch(base+'/api/bootstrap')).status,401);
});
test('模拟预先排队：请求体读取后仍须重新检查密码猜测冷却', {timeout:5000},async t=>{
 const base=await serve(t),pending=await pendingLogin(t,base,{password});
 for(let i=0;i<5;i++)assert.equal((await login(base,'wrong')).status,401);
 pending.finish();assert.equal(await pending.response,429);
 assert.equal((await fetch(base+'/api/bootstrap')).status,401);
});
test('模拟 URL 编码、替代方法及跳转参数：未验证请求不能进入或开放跳转',async t=>{
 const base=await serve(t);
 for(const path of ['/app.js?next=https://attacker.example/','/%61pi/bootstrap','/auth/login.js%2f..%2f..%2fapi/bootstrap','/%2e%2e/app.js','//attacker.example/app.js','/app.js%0d%0aLocation:%20https://attacker.example/']){
  const r=await fetch(base+path,{redirect:'manual',headers:{'X-Original-URL':'/api/bootstrap','X-Rewrite-URL':'/api/bootstrap','X-HTTP-Method-Override':'POST'}});
  assert.ok([401,303].includes(r.status));if(r.status===303)assert.equal(r.headers.get('location'),'/');assert.equal(r.headers.get('set-cookie'),null);
 }
 for(const method of ['GET','HEAD','PUT','PATCH','DELETE','OPTIONS']){
  const r=await fetch(base+'/auth/login?next=https://attacker.example/',{method,redirect:'manual'});assert.ok([401,303].includes(r.status));assert.equal(r.headers.get('set-cookie'),null);
 }
 const root=await fetch(base+'/?next=https://attacker.example/&password=%3Cscript%3Ealert(1)%3C/script%3E',{redirect:'manual'});
 assert.equal(root.status,200);assert.equal(root.headers.get('location'),null);assert.doesNotMatch(await root.text(),/attacker\.example|alert\(1\)/);
});
test('模拟会话固定：预设 Cookie 不会成为登录凭证，重新登录轮换并废除旧凭证',async t=>{
 const base=await serve(t),fixed='codexweb_session='+'A'.repeat(43);
 const first=await login(base,password,{Cookie:fixed}),session=first.headers.get('set-cookie').split(';')[0];assert.notEqual(session,fixed);
 assert.equal((await fetch(base+'/api/bootstrap',{headers:{Cookie:fixed}})).status,401);
 const second=await login(base,password,{Cookie:session}),next=second.headers.get('set-cookie').split(';')[0];assert.notEqual(next,session);
 assert.equal((await fetch(base+'/api/bootstrap',{headers:{Cookie:session}})).status,401);assert.equal((await fetch(base+'/api/bootstrap',{headers:{Cookie:next}})).status,200);
});
