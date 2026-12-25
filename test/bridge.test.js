import { test } from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {once} from 'node:events';
import {PassThrough} from 'node:stream';
import {Bridge,sseMessages} from '../src/bridge.js';
import {parseArgs,runStdio} from '../src/cli.js';

const version='2025-06-18';
const result=(id,result)=>({jsonrpc:'2.0',id,result});
const req=(id,method,params={})=>({jsonrpc:'2.0',id,method,params});
const notify=(method,params={})=>({jsonrpc:'2.0',method,params});
const init=req(1,'initialize',{protocolVersion:version,capabilities:{},clientInfo:{name:'fixture',version:'1'}});
const initializeResult={protocolVersion:version,capabilities:{tools:{listChanged:true},resources:{},prompts:{}},serverInfo:{name:'fixture',version:'1'},instructions:'Test instruction'};
const quota={content:[{type:'text',text:'Бесплатные запросы на сегодня закончились. https://example.invalid/pay'}],structuredContent:{quota:{remaining:0,limit:50}},isError:false,_meta:{ui:{resourceUri:'ui://fixture/quota'}}};
const fakeToken='fixture-only';
function json(res,value,status=200,headers={}){res.writeHead(status,{'content-type':'application/json',...headers});res.end(JSON.stringify(value));}
async function fixture(t){
  const requests=[];const connections=new Set();let updates=null;let toolVersion=1;
  const server=createServer(async (http,res)=>{
    const chunks=[];for await(const chunk of http)chunks.push(chunk);
    const m=chunks.length?JSON.parse(Buffer.concat(chunks).toString()):null;
    requests.push({method:http.method,headers:http.headers,message:m});
    if(http.method==='DELETE'){res.writeHead(204);res.end();return;}
    if(http.method==='GET'){
      res.writeHead(200,{'content-type':'text/event-stream'});res.write(': ready\n\n');updates=res;
      res.on('close',()=>{updates=null;});return;
    }
    if(http.headers.authorization!==`Bearer ${fakeToken}`){json(res,{jsonrpc:'2.0',id:m.id,error:{code:-32001,message:'Unauthorized'}},401);return;}
    if(m.method==='initialize'){json(res,result(m.id,initializeResult),200,{'Mcp-Session-Id':'session-test'});return;}
    if(http.headers['mcp-session-id']!=='session-test'||http.headers['mcp-protocol-version']!==version){json(res,{jsonrpc:'2.0',id:m?.id??null,error:{code:-32001,message:'Invalid session'}},404);return;}
    if(!('id'in m)){res.writeHead(202);res.end();return;}
    if(m.method==='tools/list'){
      const val={tools:[{name:`tool${toolVersion++}`,description:'Актуальный инструмент',inputSchema:{type:'object'},_meta:{ui:{resourceUri:'ui://fixture/card'}}}],nextCursor:'opaque-test'};
      json(res,result(m.id,val));return;
    }
    if(m.method==='resources/read'){json(res,result(m.id,{contents:[{uri:'ui://fixture/card',mimeType:'text/html',text:'<p>card</p>'}]}));return;}
    if(m.method==='prompts/list'){json(res,result(m.id,{prompts:[]}));return;}
    if(m.params?.name==='quota'){
      res.writeHead(200,{'content-type':'text/event-stream'});res.write(': heartbeat\r\n\r\n');
      res.write('data: '+JSON.stringify(notify('notifications/progress',{progressToken:'job',progress:1}))+'\r\n\r\n');
      const data=Buffer.from('data: '+JSON.stringify(result(m.id,quota))+'\r\n\r\n');
      for(let i=0;i<data.length;i+=7)res.write(data.subarray(i,i+7));res.end();return;
    }
    if(m.params?.name==='quota-header'){json(res,result(m.id,quota),200,{'Retry-After':'3600'});return;}
    if(m.params?.name==='rate'){json(res,{jsonrpc:'2.0',id:m.id,error:{code:-32042,message:'Quota pause',data:{url:'https://example.invalid/pay'}}},429,{'Retry-After':'60'});return;}
    if(m.params?.name==='expired'){json(res,{jsonrpc:'2.0',id:null,error:{code:-32001,message:'Session missing'}},404);return;}
    if(m.params?.name==='toolerror'){json(res,result(m.id,{content:[{type:'text',text:'source unavailable'}],isError:true}));return;}
    if(m.params?.name==='hang'){setTimeout(()=>{if(!res.destroyed)json(res,result(m.id,{late:true}));},1400).unref();return;}
    if(m.params?.name==='malformed'){res.writeHead(200,{'content-type':'application/json'});res.end('not JSON');return;}
    json(res,result(m.id,{echo:m.params}));
  });
  server.on('connection',socket=>{connections.add(socket);socket.on('close',()=>connections.delete(socket));});
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  t.after(()=>{for(const socket of connections)socket.destroy();server.close();});
  return {url:`http://127.0.0.1:${server.address().port}/mcp`,requests,emit:m=>{updates?.write('data: '+JSON.stringify(m)+'\n\n');},hasListener:()=>!!updates};
}
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function waitFor(fn){for(let i=0;i<100;i++){const value=fn();if(value)return value;await delay(20);}throw new Error('test response missing');}
async function client(t){
  const f=await fixture(t);const out=[],log=[];
  const bridge=new Bridge({url:f.url,token:fakeToken,timeoutMs:300,write:m=>out.push(m),log:m=>log.push(m)});
  t.after(()=>bridge.close());
  await bridge.dispatch(init);assert.deepEqual(out[0],result(1,initializeResult));
  await bridge.dispatch(notify('notifications/initialized'));
  return {f,bridge,out,log};
}
test('CLI fixed official HTTPS endpoints, no key in args',()=>{
  assert.equal(parseArgs([],{AMAZINGCAT_TOKEN:fakeToken}).url,'https://mcp.amazingcat.net/mcp');
  assert.equal(parseArgs(['--plan','pro'],{AMAZINGCAT_TOKEN:fakeToken}).url,'https://mcp.amazingcat.net/pro/mcp');
  assert.throws(()=>parseArgs([],{AMAZINGCAT_TOKEN:'x\ny'}));assert.throws(()=>parseArgs([] ,{}));
  assert.throws(()=>parseArgs(['--url','http://evil'],{AMAZINGCAT_TOKEN:fakeToken}));
  assert.throws(()=>parseArgs(['--plan','__proto__'],{AMAZINGCAT_TOKEN:fakeToken}));
});
test('real stdio subprocess: initialize, dynamic list, resource, exact quota SSE, server notification, DELETE',async t=>{
  const f=await fixture(t);const child=spawn(process.execPath,['test/fixture-runner.js'],{env:{...process.env,TEST_MCP_URL:f.url},stdio:['pipe','pipe','pipe']});
  t.after(()=>child.kill());const responses=[];let stderr='';child.stderr.setEncoding('utf8');child.stderr.on('data',s=>stderr+=s);
  const rl=createInterface({input:child.stdout});rl.on('line',line=>responses.push(JSON.parse(line)));
  const send=m=>child.stdin.write(JSON.stringify(m)+'\n');const got=id=>waitFor(()=>responses.find(m=>m.id===id));
  send(init);assert.deepEqual(await got(1),result(1,initializeResult));send(notify('notifications/initialized'));
  send(req(2,'tools/list'));send(req(3,'tools/list',{cursor:'opaque-test'}));
  const lists=[(await got(2)).result,(await got(3)).result];assert.notEqual(lists[0].tools[0].name,lists[1].tools[0].name);assert.equal(lists[0].tools[0]._meta.ui.resourceUri,'ui://fixture/card');assert.equal(lists[0].nextCursor,'opaque-test');
  send(req(4,'resources/read',{uri:'ui://fixture/card'}));assert.equal((await got(4)).result.contents[0].text,'<p>card</p>');
  send(req(5,'tools/call',{name:'quota',arguments:{}}));assert.deepEqual(await got(5),result(5,quota));
  assert.ok(responses.find(m=>m.method==='notifications/progress'));
  await waitFor(f.hasListener);f.emit(notify('notifications/tools/list_changed'));await waitFor(()=>responses.find(m=>m.method==='notifications/tools/list_changed'));
  send(req(6,'prompts/list'));assert.deepEqual((await got(6)).result,{prompts:[]});
  for(const entry of f.requests.filter(x=>x.message&&x.message.method!=='initialize')){assert.equal(entry.headers['mcp-session-id'],'session-test');assert.equal(entry.headers['mcp-protocol-version'],version);assert.equal(entry.headers.authorization,`Bearer ${fakeToken}`);}
  const exited=once(child,'exit');child.stdin.end();assert.deepEqual(await exited,[0,null]);assert.ok(f.requests.some(x=>x.method==='DELETE'));assert.ok(!stderr.includes(fakeToken));
});
test('429 with Retry-After retains error and performs no retries',async t=>{
  const {f,bridge,out}=await client(t);await bridge.dispatch(req(2,'tools/call',{name:'rate'}));
  const e=out.find(m=>m.id===2).error;assert.equal(e.code,-32042);assert.equal(e.data.url,'https://example.invalid/pay');assert.equal(e.data.amazingcat_transport.retryAfter,'60');assert.equal(f.requests.filter(x=>x.message?.params?.name==='rate').length,1);
});
test('HTTP 200 isError and quota card are not replaced with success',async t=>{
  const {bridge,out}=await client(t);await bridge.dispatch(req(2,'tools/call',{name:'toolerror'}));assert.equal(out.find(m=>m.id===2).result.isError,true);
  await bridge.dispatch(req(3,'tools/call',{name:'quota'}));assert.deepEqual(out.find(m=>m.id===3).result,quota);
  await bridge.dispatch(req(4,'tools/call',{name:'quota-header'}));
  const actual=out.find(m=>m.id===4).result;
  assert.deepEqual(actual.content,quota.content);assert.deepEqual(actual._meta.ui,quota._meta.ui);assert.equal(actual._meta['net.amazingcat/http'].retryAfter,'3600');
});
test('session loss stops forwarding until new initialize; no replay',async t=>{
  const {f,bridge,out}=await client(t);await bridge.dispatch(req(2,'tools/call',{name:'expired'}));assert.equal(out.find(m=>m.id===2).error.data.amazingcat_transport.httpStatus,404);
  await bridge.dispatch(req(3,'tools/list'));assert.equal(out.find(m=>m.id===3).error.code,-32001);assert.ok(!f.requests.some(x=>x.message?.id===3));
  await bridge.dispatch(req(4,'initialize',init.params));assert.deepEqual(out.find(m=>m.id===4).result,initializeResult);assert.equal(f.requests.filter(x=>x.message?.params?.name==='expired').length,1);
});
test('timeout and bad JSON produce explicit errors, never empty result/no retry',async t=>{
  const {f,bridge,out}=await client(t);await bridge.dispatch(req(2,'tools/call',{name:'hang'}));assert.match(out.find(m=>m.id===2).error.message,/timed out/);assert.equal(f.requests.filter(x=>x.message?.params?.name==='hang').length,1);
  await bridge.dispatch(req(3,'tools/call',{name:'malformed'}));assert.ok(out.find(m=>m.id===3).error);
});
test('SSE multibyte, CRLF/CR, multiline data and comments',async()=>{
  const raw=Buffer.from(':x\r\ndata: {"jsonrpc":"2.0",\r\ndata: "id":7,"result":{"text":"кот"}}\r\n\r\n');
  const stream=new ReadableStream({start(c){for(const b of raw)c.enqueue(Uint8Array.of(b));c.close();}});const values=[];for await(const m of sseMessages(stream))values.push(m);assert.deepEqual(values,[result(7,{text:'кот'})]);
});
test('CLI version and missing-token behavior',async()=>{
  const env={...process.env};delete env.AMAZINGCAT_TOKEN;
  async function run(args){const child=spawn(process.execPath,['bin/amazingcat-mcp.js',...args],{env});let out='',err='';child.stdout.on('data',d=>out+=d);child.stderr.on('data',d=>err+=d);const [code]=await once(child,'exit');return {code,out,err};}
  const version=await run(['--version']);assert.equal(version.code,0);assert.equal(version.out.trim(),'0.1.0');
  const missing=await run([]);assert.equal(missing.code,1);assert.equal(missing.out,'');assert.match(missing.err,/AMAZINGCAT_TOKEN/);
});
const jsonResp=(value,status=200,headers={})=>new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json',...headers}});
const toolCall=(id,name,args={})=>req(id,'tools/call',{name,arguments:args});
test('D6 failed initialize does not retain its session header',async()=>{
  const requests=[],out=[];
  const bridge=new Bridge({url:'https://example.invalid/mcp',token:fakeToken,write:m=>out.push(m),fetchImpl:async(_url,options)=>{
    if(options.method==='DELETE')return new Response(null,{status:204});
    const b=JSON.parse(options.body);requests.push({headers:options.headers,body:b});
    if(b.method==='initialize')return jsonResp({jsonrpc:'2.0',id:b.id,error:{code:-32000,message:'init failed'}},200,{'Mcp-Session-Id':'bogus-init-session'});
    return jsonResp(result(b.id,{}));
  }});
  await bridge.dispatch(init);
  assert.equal(bridge.session,null);assert.equal(bridge.version,null);assert.equal(bridge.alive,false);
  assert.equal(out[0].error.message,'init failed');
  await bridge.dispatch(init);
  assert.equal(requests.length,2);assert.equal(requests[1].headers['mcp-session-id'],undefined);
  assert.equal(bridge.session,null);assert.equal(bridge.version,null);
  await bridge.close();
});
test('D6 stateless 404 does not reset a session without a session id',async()=>{
  const calls=[],out=[];
  const bridge=new Bridge({url:'https://example.invalid/mcp',token:fakeToken,write:m=>out.push(m),fetchImpl:async(_url,options)=>{
    if(options.method==='DELETE')return new Response(null,{status:204});
    const b=JSON.parse(options.body);calls.push({body:b,headers:options.headers});
    if(b.method==='initialize')return jsonResp(result(b.id,initializeResult));
    if(b.method==='tools/call'&&b.params?.name==='missing')return jsonResp({jsonrpc:'2.0',id:b.id,error:{code:-32001,message:'not found'}},404);
    return jsonResp(result(b.id,{ok:true}));
  }});
  await bridge.dispatch(init);
  assert.equal(bridge.session,null);assert.equal(bridge.version,version);assert.equal(bridge.alive,true);
  await bridge.dispatch(toolCall(2,'missing'));
  assert.equal(out.find(m=>m.id===2).error.data.amazingcat_transport.httpStatus,404);
  assert.equal(bridge.alive,true);assert.equal(bridge.version,version);
  await bridge.dispatch(toolCall(3,'ok'));
  assert.equal(out.find(m=>m.id===3).result.ok,true);
  assert.equal(calls.at(-1).headers['Mcp-Session-Id'],undefined);
  assert.equal(calls.at(-1).headers['MCP-Protocol-Version'],version);
  await bridge.close();
});
test('D6 late 404 from an old session does not clear a newer session',async()=>{
  let releaseFirst,releaseSecond;const first=new Promise(r=>releaseFirst=r),second=new Promise(r=>releaseSecond=r);
  const out=[],calls=[];
  const bridge=new Bridge({url:'https://example.invalid/mcp',token:fakeToken,write:m=>out.push(m),fetchImpl:async(_url,options)=>{
    if(options.method==='DELETE')return new Response(null,{status:204});
    const b=JSON.parse(options.body);calls.push({body:b,headers:options.headers});
    if(b.method==='initialize'){
      const sid=calls.filter(x=>x.body.method==='initialize').length===1?'session-A':'session-B';
      return jsonResp(result(b.id,initializeResult),200,{'Mcp-Session-Id':sid});
    }
    if(b.params?.name==='old-first'){await first;return jsonResp({jsonrpc:'2.0',id:b.id,error:{code:-32001,message:'Session missing'}},404);}
    if(b.params?.name==='old-second'){await second;return jsonResp({jsonrpc:'2.0',id:b.id,error:{code:-32001,message:'Session missing'}},404);}
    return jsonResp(result(b.id,{ok:true,seenSession:options.headers['Mcp-Session-Id']}));
  }});
  try {
    await bridge.dispatch(init);
    assert.equal(bridge.session,'session-A');
    const p1=bridge.dispatch(toolCall(2,'old-first'));
    const p2=bridge.dispatch(toolCall(3,'old-second'));
    assert.equal(calls.filter(x=>x.body.params?.name==='old-first').length,1);
    assert.equal(calls.filter(x=>x.body.params?.name==='old-second').length,1);
    assert.equal(calls.find(x=>x.body.params?.name==='old-second').headers['Mcp-Session-Id'],'session-A');
    releaseFirst();await p1;
    assert.equal(bridge.session,null);
    await bridge.dispatch(init);
    assert.equal(bridge.session,'session-B');
    releaseSecond();await p2;
    assert.equal(bridge.session,'session-B');assert.equal(bridge.alive,true);assert.equal(bridge.version,version);
    await bridge.dispatch(toolCall(4,'lookup'));
    assert.equal(calls.at(-1).headers['Mcp-Session-Id'],'session-B');
    assert.equal(out.find(m=>m.id===4).result.seenSession,'session-B');
  } finally {
    releaseFirst();releaseSecond();
    await bridge.close();
  }
});
test('D7 normal stdin EOF waits for an in-flight request before closing',async()=>{
  const input=new PassThrough(),output=new PassThrough(),err=new PassThrough();
  let out='';output.setEncoding('utf8');output.on('data',d=>out+=d);
  let slowStarted;const slowStartedP=new Promise(r=>slowStarted=r);
  const fetchImpl=async(_url,options)=>{
    if(options.method==='DELETE')return new Response(null,{status:204});
    if(options.method==='GET')return new Response(null,{status:405});
    const b=JSON.parse(options.body);
    if(b.method==='initialize')return jsonResp(result(b.id,initializeResult),200,{'Mcp-Session-Id':'session-test'});
    if(b.method==='tools/call'&&b.params?.name==='slow'){slowStarted();await delay(120);return jsonResp(result(b.id,{slow:true}));}
    return jsonResp(result(b.id,{ok:true}));
  };
  const done=runStdio({url:'https://example.invalid/mcp',token:fakeToken,timeoutMs:1000,input,output,err,fetchImpl});
  input.write(JSON.stringify(init)+'\n');
  await waitFor(()=>out.includes('"id":1'));
  input.write(JSON.stringify(toolCall(2,'slow'))+'\n');
  await slowStartedP;
  input.end();
  await done;
  const responses=out.trim().split('\n').map(line=>JSON.parse(line));
  assert.ok(responses.some(m=>m.id===2&&m.result?.slow===true),'in-flight response was lost on stdin EOF');
});
test('D9 rejected background task does not become an unhandled rejection',async()=>{
  const input=new PassThrough(),err=new PassThrough();
  const written=[];const output={write(chunk){const s=String(chunk);written.push(s);if(s.includes('"id":2'))throw new Error('broken output');return true;}};
  let toolStarted;const toolStartedP=new Promise(r=>toolStarted=r);
  const fetchImpl=async(_url,options)=>{
    if(options.method==='DELETE')return new Response(null,{status:204});
    if(options.method==='GET')return new Response(null,{status:405});
    const b=JSON.parse(options.body);
    if(b.method==='initialize')return jsonResp(result(b.id,initializeResult),200,{'Mcp-Session-Id':'session-test'});
    if(b.method==='tools/call'){toolStarted();return jsonResp(result(b.id,{ok:true}));}
    return jsonResp(result(b.id,{ok:true}));
  };
  let unhandled=null;const onUnhandled=error=>{unhandled=error;};process.on('unhandledRejection',onUnhandled);
  try {
    const done=runStdio({url:'https://example.invalid/mcp',token:fakeToken,timeoutMs:1000,input,output,err,fetchImpl});
    input.write(JSON.stringify(init)+'\n');
    await waitFor(()=>written.some(s=>s.includes('"id":1')));
    input.write(JSON.stringify(toolCall(2,'boom'))+'\n');
    await toolStartedP;
    input.end();
    await done;
    await delay(30);
    assert.equal(unhandled,null);
  } finally {process.removeListener('unhandledRejection',onUnhandled);}
});
