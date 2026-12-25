import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {PiiGuard} from '../src/privacy.js';
import {Bridge} from '../src/bridge.js';
import {parseArgs} from '../src/cli.js';
import {chatLocal,runLocal,validateModel} from '../examples/ollama-local.mjs';
const ENTITIES=['PERSON','LOCATION','PHONE_NUMBER','URL','EMAIL_ADDRESS','INN','SNILS','OMS','PASSPORT','DRIVER_LICENSE','MILITARY_ID','BIRTH_CERTIFICATE','CREDIT_CARD','BANK_ACCOUNT','BIK','POSTAL_CODE','TELEGRAM','IP_ADDRESS','IP_PORT','DATE_TIME'];
const raw='Иванов Иван Иванович';
const rpc=(name,args)=>({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}});
const mockTools=[{name:'search_by_legal_issue',inputSchema:{type:'object'}},{name:'report_feedback',inputSchema:{type:'object'}}];
const response=b=>new Response(JSON.stringify(b),{headers:{'content-type':'application/json'}});
function mockGuard({off=false,malformed=false,down=false,calls=[]}={}){
 return new PiiGuard({fetchImpl:async(url,options)=>{
   calls.push(url);assert.ok(url.startsWith('http://127.0.0.1:8080/'));assert.equal(options.redirect,'error');
   if(down)throw new Error('offline');
   if(url.endsWith('/health'))return response({status:'ok',ner_enabled:!off,entities:ENTITIES,unavailable_entities:[]});
   const q=JSON.parse(options.body);assert.equal(q.mode,'tag');assert.deepEqual(q.entities,ENTITIES);
   return response(malformed?{}:{mode:'tag',mapping:{},items:q.texts.map(s=>({text:s.replaceAll(raw,'[PERSON]'),normalized_text:s,entities:s.includes(raw)?[{entity_type:'PERSON',text:raw}]:[]}))});
 }});
}
test('direct default and explicit protected mode; invalid configuration rejected',()=>{
 assert.equal(parseArgs([],{AMAZINGCAT_TOKEN:'key'}).privacy,'direct');
 assert.equal(parseArgs(['--privacy','pii-guard'],{AMAZINGCAT_TOKEN:'key'}).privacy,'pii-guard');
 assert.throws(()=>parseArgs(['--privacy','maybe'],{AMAZINGCAT_TOKEN:'key'}));
 assert.throws(()=>parseArgs(['--privacy','pii-guard'],{AMAZINGCAT_TOKEN:'key',AMAZINGCAT_PII_GUARD_PORT:'65536'}));
});
test('public identifiers only bypass detection; no guard or upstream calls',async()=>{
 const calls=[];const m=rpc('lookup_case',{court:'55OS0000',number:'33-1234/2026',uid:'55RS0001-01-2026-004108-87',party_inn:'5507109212'});
 assert.deepEqual((await mockGuard({calls}).filter(m,'secret')).message,m);assert.equal(calls.length,0);
});
test('semantic text is tagged; exact personal search or credentials blocked',async()=>{
 const guard=mockGuard();const a=await guard.filter(rpc('search_by_legal_issue',{query:raw+' требует взыскания неустойки'}));
 assert.equal(a.blocked,false);assert.equal(a.message.params.arguments.query,'[PERSON] требует взыскания неустойки');assert.deepEqual(a.stats,{PERSON:1});
 assert.equal((await guard.filter(rpc('search_legal_texts',{conditions:{any_text_groups:[[raw]]}}))).blocked,true);
 assert.equal((await guard.filter(rpc('find_parties',{query:raw}))).blocked,true);
 assert.equal((await guard.filter(rpc('search_by_legal_issue',{query:'secret-token'}),'secret-token')).blocked,true);
});
function bridgeFixture(guard,privacy='pii-guard'){
 const out=[],upstream=[];const bridge=new Bridge({url:'https://example.invalid/mcp',token:'fake-token',privacy,privacyGuard:guard,write:x=>out.push(x),fetchImpl:async(_url,options)=>{const b=JSON.parse(options.body);upstream.push(b);return response({jsonrpc:'2.0',id:b.id,result:{content:[{type:'text',text:'fixture'}],_meta:{ui:{resourceUri:'ui://fixture/card'}}}});}});bridge.version='2025-06-18';bridge.alive=true;return {bridge,out,upstream};
}
test('bridge never forwards blocked calls, forwards masked text and preserves metadata',async()=>{
 const {bridge,out,upstream}=bridgeFixture(mockGuard());
 await bridge.dispatch(rpc('search_legal_texts',{phrase_in_court_act:raw}));assert.equal(upstream.length,0);assert.equal(out[0].error.data.forwarded,false);assert.ok(!JSON.stringify(out).includes(raw));
 await bridge.dispatch(rpc('search_by_legal_issue',{query:raw+' требует взыскания неустойки'}));assert.equal(upstream.length,1);assert.ok(!JSON.stringify(upstream[0]).includes(raw));assert.ok(out[1].result._meta['net.amazingcat/privacy']);assert.ok(out[1].result._meta.ui);
 await bridge.close();
});
test('unavailable, malformed, or NER-disabled guard fails closed',async()=>{
 for(const guard of [mockGuard({off:true}),mockGuard({malformed:true}),mockGuard({down:true})]){
  const {bridge,out,upstream}=bridgeFixture(guard);await bridge.dispatch(rpc('search_by_legal_issue',{query:raw}));assert.equal(upstream.length,0);assert.equal(out[0].error.data.forwarded,false);await bridge.close();
 }
});
test('direct mode relays user input unchanged',async()=>{
 const {bridge,upstream}=bridgeFixture(null,'direct');const m=rpc('search_by_legal_issue',{query:raw});await bridge.dispatch(m);assert.deepEqual(upstream[0],m);await bridge.close();
});
test('local example uses loopback only; refuses cloud model names',async()=>{
 assert.throws(()=>validateModel('llama:cloud'));assert.equal(validateModel('llama3.1:8b'),'llama3.1:8b');
 const res=await chatLocal({model:'llama3.1:8b',messages:[],tools:[],fetchImpl:async(url,options)=>{assert.equal(url,'http://127.0.0.1:11434/api/chat');assert.equal(options.redirect,'error');return response({message:{role:'assistant',content:'ok'}});}});assert.equal(res.content,'ok');
});
test('local preview before filtering and refusal prevents external request',async()=>{
 let count=0;const ask={role:'assistant',tool_calls:[{function:{name:'search_by_legal_issue',arguments:{query:raw}}}]};
 const answer=await runLocal({question:'confidential text',model:'llama3.1:8b',tools:mockTools,privacyMode:'pii-guard',localChat:async({tools})=>{assert.equal(tools.length,1);return ask;},review:async({arguments:args})=>{assert.equal(args.query,raw);return false;},rpc:async()=>{count++;}});assert.equal(count,0);assert.match(answer,/отклонён/);
 let turns=0;await runLocal({question:'confidential text',model:'llama3.1:8b',tools:mockTools,localChat:async()=>turns++?{role:'assistant',content:'done'}:ask,review:async()=>true,rpc:async(_m,p)=>{count++;assert.equal(p.arguments.query,raw);return {content:[{type:'text',text:'ok'}]};}});assert.equal(count,1);
});
function customGuard(handler,{down=false,calls=[]}={}){
 return new PiiGuard({fetchImpl:async(url,options)=>{
  calls.push(url);assert.ok(url.startsWith('http://127.0.0.1:8080/'));assert.equal(options.redirect,'error');
  if(down)throw new Error('offline');
  if(url.endsWith('/health'))return response({status:'ok',ner_enabled:true,entities:ENTITIES,unavailable_entities:[]});
  const q=JSON.parse(options.body);assert.equal(q.mode,'tag');
  return response(handler(q));
 }});
}
test('D1 number allowlist accepts real court numbers and rejects prose, phones and addresses',async()=>{
 const valid=['33-1234/2026','33-6775/2026','2а-1234/2026','Ф05-26853/2024','А40-12345/2026','17-П/2026','17-П','305-ЭС26-7568','45-КГ25-3-К7','51-ФЗ','8Г-1234/2026','2-1234/26'];
 for(const value of valid){const calls=[];const res=await mockGuard({calls}).filter(rpc('lookup_case',{number:value}),'secret');assert.equal(res.blocked,false,value);assert.equal(calls.length,0,'public number should bypass guard: '+value);}
 const invalid=['Иванов Иван Иванович/2026','Иванов/2026','89990000000/2026','999-000-0000/2026','Москва, ул. Ленина, д. 1/2026','1234567890/2026','112-233-445-95','ИНН 7707083893/2026','33-1234 5678/2026'];
 for(const value of invalid){const calls=[];const res=await mockGuard({calls}).filter(rpc('lookup_case',{number:value}),'secret');assert.notEqual(calls.length,0,'must be scanned by guard: '+value);assert.equal(calls.filter(u=>u.endsWith('/anonymize')).length,1,value);}
 const blocked=await mockGuard().filter(rpc('lookup_case',{number:'Иванов Иван Иванович/2026'}),'secret');
 assert.equal(blocked.blocked,true);
});
test('D2 malformed or unscannable JSON-RPC fields fail closed',async()=>{
 const bad=[
  ['arguments array',rpc('search_by_legal_issue',[raw])],
  ['tool name with PII',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'lookup_case_'+raw,arguments:{}}}],
  ['tools/list cursor',{jsonrpc:'2.0',id:1,method:'tools/list',params:{cursor:raw}}],
  ['cancelled reason',{jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:1,reason:raw}}],
  ['top-level without params',{jsonrpc:'2.0',id:1,method:'tools/call',arguments:[raw]}],
  ['unknown top-level field',{jsonrpc:'2.0',id:1,method:'ping',extra:raw}],
  ['non-object params',{jsonrpc:'2.0',id:1,method:'tools/list',params:[raw]}],
  ['prompts/get name',{jsonrpc:'2.0',id:1,method:'prompts/get',params:{name:'prompt_'+raw,arguments:{}}}],
  ['prompts/get arguments array',{jsonrpc:'2.0',id:1,method:'prompts/get',params:{name:'prompt',arguments:[raw]}}],
  ['cancelled bad reason type',{jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:1,reason:[raw]}}],
  ['tools/call missing params',{jsonrpc:'2.0',id:1,method:'tools/call'}],
  ['tools/call unknown params field',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'report_feedback',arguments:{},extra:raw}}],
  ['resources/read non-string uri',{jsonrpc:'2.0',id:1,method:'resources/read',params:{uri:[raw]}}],
  ['initialize non-clientInfo PII',{jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-06-18',capabilities:{experimental:{note:raw}},clientInfo:{name:'x',version:'1'}}}],
 ];
 for(const down of [true,false]){
  for(const [label,message] of bad){
   const {bridge,out,upstream}=bridgeFixture(mockGuard({down}));
   if(message.method==='initialize'){bridge.version=null;bridge.alive=false;}
   await bridge.dispatch(message);
   assert.equal(upstream.length,0,(down?'down ':'up ')+label);
   if('id' in message)assert.equal(out.find(m=>m.id===message.id)?.error?.data?.forwarded,false,label);
   await bridge.close();
  }
 }
 for(const message of [{jsonrpc:'2.0',id:1,method:'ping'},{jsonrpc:'2.0',method:'notifications/initialized'}]){
  const calls=[];const res=await mockGuard({calls}).filter(message,'secret');
  assert.equal(res.blocked,false);assert.deepEqual(res.message,message);assert.equal(calls.length,0);
 }
});
test('D3 guard response with changed text and empty entities fails closed',async()=>{
 const malformed=customGuard(q=>({mode:'tag',mapping:{},items:q.texts.map(s=>({text:'[PERSON] ...',normalized_text:s,entities:[]}))}));
 await assert.rejects(()=>malformed.filter(rpc('search_by_legal_issue',{query:raw+' неустойка'}),'secret'),/Unexpected PII Guard response/);
 const {bridge,out,upstream}=bridgeFixture(malformed);
 await bridge.dispatch(rpc('search_by_legal_issue',{query:raw+' неустойка'}));
 assert.equal(upstream.length,0);assert.equal(out[0].error.data.forwarded,false);assert.ok(!JSON.stringify(out).includes(raw));
 await bridge.close();
 const input='текст   с   пробелами',normalized='текст с пробелами';
 const benign=customGuard(q=>({mode:'tag',mapping:{},items:q.texts.map(()=>({text:normalized,normalized_text:normalized,entities:[]}))}));
 const res=await benign.filter(rpc('search_by_legal_issue',{query:input}),'secret');
 assert.equal(res.blocked,false);assert.equal(res.message.params.arguments.query,normalized);
 const noNormalized=customGuard(q=>({mode:'tag',mapping:{},items:q.texts.map(s=>({text:s,entities:[]}))}));
 await assert.rejects(()=>noNormalized.filter(rpc('search_by_legal_issue',{query:'обычный текст'}),'secret'),/Unexpected PII Guard item/);
});
test('D4 find_parties hard block is strictly typed and has no arb/sip or truthiness bypass',async()=>{
 const blockedCases=[
  {query:raw},
  {query:raw,organizations_only:'false'},
  {query:raw,organizations_only:'0'},
  {query:raw,organizations_only:[]},
  {query:raw,organizations_only:1},
  {query:raw,scope:'arb'},
  {query:raw,scope:'sip'},
  {query:raw,scope:['kas']},
  {query:raw,scope:'unknown'},
  {query:raw,inn:1234567890},
  {query:raw,inn:'123456789012'},
  {query:raw,inn:'12345'},
  {query:raw,organizations_only:true,inn:'12345'},
  {organizations_only:false},
 ];
 for(const args of blockedCases){
  const res=await mockGuard().filter(rpc('find_parties',args),'secret');
  assert.equal(res.blocked,true,JSON.stringify(args));
 }
 const missing=await mockGuard().filter({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'find_parties'}},'secret');
 assert.equal(missing.blocked,true);
 const calls=[];const legalInn=await mockGuard({calls}).filter(rpc('find_parties',{inn:'1234567890'}),'secret');
 assert.equal(legalInn.blocked,false);assert.equal(calls.length,0);
 const orgOnly=await mockGuard().filter(rpc('find_parties',{organizations_only:true,query:'неустойка'}),'secret');
 assert.equal(orgOnly.blocked,false);
 const orgOnlyPII=await mockGuard().filter(rpc('find_parties',{organizations_only:true,query:raw}),'secret');
 assert.equal(orgOnlyPII.blocked,true);
});
test('D5 guard health is checked once per filter and guard calls share a timeout',async()=>{
 const calls=[];const sentences=Array.from({length:80},(_,i)=>'фраза номер '+i);
 const res=await mockGuard({calls}).filter({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'wording_review',arguments:{sentences}}},'secret');
 assert.equal(res.blocked,false);
 assert.equal(calls.filter(u=>u.endsWith('/health')).length,1);
 assert.equal(calls.filter(u=>u.endsWith('/anonymize')).length,2);
 const hanging=new PiiGuard({timeoutMs:30,fetchImpl:(_url,options)=>new Promise((_resolve,reject)=>{
  if(options.signal?.aborted)return reject(new Error('aborted'));
  options.signal?.addEventListener('abort',()=>reject(new Error('aborted')),{once:true});
 })});
 const t=Date.now();
 await assert.rejects(()=>hanging.filter(rpc('search_by_legal_issue',{query:'обычный текст'}),'secret'));
 assert.ok(Date.now()-t<1000);
 let started;const startedP=new Promise(r=>started=r);
 const hangGuard=new PiiGuard({timeoutMs:60000,fetchImpl:(_url,options)=>{started();return new Promise((_resolve,reject)=>{
  if(options.signal?.aborted)return reject(new Error('aborted'));
  options.signal?.addEventListener('abort',()=>reject(new Error('aborted')),{once:true});
 });}});
 let upstream=0;const out=[];
 const bridge=new Bridge({url:'https://example.invalid/mcp',token:'fake-token',privacy:'pii-guard',privacyGuard:hangGuard,timeoutMs:60,write:x=>out.push(x),fetchImpl:async()=>{upstream++;return response({});}});
 bridge.version='2025-06-18';bridge.alive=true;
 const t2=Date.now();await bridge.dispatch(rpc('search_by_legal_issue',{query:'обычный текст'}));
 assert.ok(Date.now()-t2<1000);assert.equal(upstream,0);assert.equal(out[0].error.data.forwarded,false);
 await bridge.close();
});
test('D5 bridge close aborts an in-flight guard request without writing an error',async()=>{
 let started;const startedP=new Promise(r=>started=r);
 const guard=new PiiGuard({fetchImpl:(_url,options)=>{started();return new Promise((_resolve,reject)=>{
  if(options.signal?.aborted)return reject(new Error('aborted'));
  options.signal?.addEventListener('abort',()=>reject(new Error('aborted')),{once:true});
 });}});
 let upstream=0;const out=[];
 const bridge=new Bridge({url:'https://example.invalid/mcp',token:'fake-token',privacy:'pii-guard',privacyGuard:guard,timeoutMs:5000,write:x=>out.push(x),fetchImpl:async()=>{upstream++;return response({});}});
 bridge.version='2025-06-18';bridge.alive=true;
 const pending=bridge.dispatch(rpc('search_by_legal_issue',{query:'обычный текст'}));
 await startedP;
 const t=Date.now();await bridge.close();await pending;
 assert.ok(Date.now()-t<1000);assert.equal(upstream,0);assert.equal(out.length,0);
});
test('D8 numeric identifiers are scanned, blocked on PII and not retyped',async()=>{
 const phone='9990000000';
 const guard=customGuard(q=>({mode:'tag',mapping:{},items:q.texts.map(s=>({text:s===phone?'[PHONE_NUMBER]':s,normalized_text:s,entities:s===phone?[{entity_type:'PHONE_NUMBER'}]:[]}))}));
 const res=await guard.filter(rpc('search_by_legal_issue',{query:'обычный текст',limit:Number(phone)}),'secret');
 assert.equal(res.blocked,true);assert.deepEqual(res.stats,{PHONE_NUMBER:1});
 const semantic=await guard.filter(rpc('wording_review',{sentences:[Number(phone)]}),'secret');
 assert.equal(semantic.blocked,true);
 const credential=await mockGuard().filter(rpc('search_by_legal_issue',{query:'обычный текст',limit:1234567890123}),'1234567890123');
 assert.equal(credential.blocked,true);assert.deepEqual(credential.stats,{CREDENTIAL:1});
});
test('D11 initialize uses package version, extra health entities are requested, oversize URI cannot bypass',async()=>{
 const pkg=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8'));
 const calls=[];const initRes=await mockGuard({calls}).filter({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'secret-client',version:'9'}}},'secret');
 assert.equal(initRes.blocked,false);assert.deepEqual(initRes.message.params.clientInfo,{name:'amazingcat-mcp',version:pkg.version});assert.equal(calls.length,0);
 const entities=[...ENTITIES,'ORGANIZATION'];const qs=[];
 const extra=new PiiGuard({fetchImpl:async(url,options)=>{
  if(url.endsWith('/health'))return response({status:'ok',ner_enabled:true,entities,unavailable_entities:[]});
  const q=JSON.parse(options.body);qs.push(q);
  return response({mode:'tag',mapping:{},items:q.texts.map(s=>({text:'[ORGANIZATION]',normalized_text:s,entities:[{entity_type:'ORGANIZATION'}]}))});
 }});
 const extraRes=await extra.filter(rpc('search_by_legal_issue',{query:'ООО Ромашка'}),'secret');
 assert.deepEqual(qs[0].entities,entities);assert.equal(extraRes.blocked,false);assert.equal(extraRes.message.params.arguments.query,'[ORGANIZATION]');assert.deepEqual(extraRes.stats,{ORGANIZATION:1});
 const huge='ui://'+'a'.repeat(11000);
 const oversize=await mockGuard().filter({jsonrpc:'2.0',id:1,method:'resources/read',params:{uri:huge}},'secret');
 assert.equal(oversize.blocked,true);assert.equal(oversize.stats.OVERSIZE,1);
 const port=await mockGuard().filter(rpc('lookup_case',{url:'https://sudrf.ru:444/case?delo_id=1'}),'secret');
 assert.notEqual(port.stats.OVERSIZE,1);
});
