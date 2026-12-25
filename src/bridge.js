// Transparent JSON-RPC bridge for the documented AmazingCat Streamable HTTP API.
// No cached tool catalogue; no server-side search or credential redistribution.
import {PiiGuard,privacyNote} from './privacy.js';
const JSONRPC='2.0';
const MAX=64*1024*1024;
const own=(o,k)=>Object.prototype.hasOwnProperty.call(o,k);
const object=o=>!!o&&typeof o==='object'&&!Array.isArray(o);
const isRequest=m=>object(m)&&m.jsonrpc===JSONRPC&&typeof m.method==='string'&&own(m,'id')&&(typeof m.id==='string'||typeof m.id==='number');
const isNotification=m=>object(m)&&m.jsonrpc===JSONRPC&&typeof m.method==='string'&&!own(m,'id');
const isResponse=m=>object(m)&&m.jsonrpc===JSONRPC&&own(m,'id')&&(own(m,'result')!==own(m,'error'))&&!own(m,'method');
const errorReply=(id,code,message,data)=>({jsonrpc:JSONRPC,id,error:{code,message,...(data?{data}:{})}});
export function validateToken(token) {
  if(!token) throw new Error('Укажите AMAZINGCAT_TOKEN.');
  if(typeof token!=='string'||!/^\S+$/.test(token)||/[^\x21-\x7e]/.test(token)) throw new Error('Недопустимый формат AMAZINGCAT_TOKEN.');
  return token;
}

// Parse SSE incrementally, including split UTF-8 characters, comments, multiple
// data fields, CRLF and CR separators. Never collect an unlimited event body.
export async function* sseMessages(body) {
  if(!body) throw new Error('missing body');
  const reader=body.getReader(),decoder=new TextDecoder('utf-8',{fatal:true});
  let tail='',data=[],size=0;
  const parseLine=line=>{
    if(!line) {
      const joined=data.join('\n');data=[];size=0;
      return joined ? JSON.parse(joined) : undefined;
    }
    if(line.startsWith(':'))return;
    const colon=line.indexOf(':');
    const field=colon===-1?line:line.slice(0,colon);
    let value=colon===-1?'':line.slice(colon+1);if(value.startsWith(' ')) value=value.slice(1);
    if(field==='data'){size+=value.length+1;if(size>MAX)throw new Error('event too large');data.push(value);}
  };
  try {
    for(;;) {
      const {value,done}=await reader.read();
      tail+=done?decoder.decode():decoder.decode(value,{stream:true});
      if(tail.length>MAX)throw new Error('event too large');
      let start=0;
      for(let i=0;i<tail.length;i++) {
        if(tail[i]!=='\n'&&tail[i]!=='\r')continue;
        if(!done&&tail[i]==='\r'&&i===tail.length-1)break;
        const line=tail.slice(start,i);
        if(tail[i]==='\r'&&tail[i+1]==='\n')i++;
        start=i+1;
        const msg=parseLine(line);if(msg!==undefined)yield msg;
      }
      tail=tail.slice(start);
      if(done)break;
    }
    // An SSE message is dispatched only after its terminating empty line.
  } finally {await reader.cancel().catch(()=>{});reader.releaseLock();}
}

async function jsonBody(response){
  if(!response.body)throw new Error('missing response');
  const reader=response.body.getReader(),decoder=new TextDecoder('utf-8',{fatal:true});
  let data='',size=0;
  try {for(;;){const {value,done}=await reader.read();if(done)break;size+=value.byteLength;if(size>MAX)throw new Error('response too large');data+=decoder.decode(value,{stream:true});}return JSON.parse(data+decoder.decode());}
  finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
}

export class Bridge {
  constructor({url,token,timeoutMs=180000,privacy='direct',guardOptions,privacyGuard,write,log=()=>{},fetchImpl=globalThis.fetch}){
    this.url=url;this.token=validateToken(token);this.privacy=privacy;this.privacyGuard=privacy==='pii-guard'?(privacyGuard??new PiiGuard({fetchImpl,...guardOptions})):null;this.timeoutMs=timeoutMs;this.write=write;this.log=log;this.fetch=fetchImpl;
    this.session=null;this.sessionGeneration=0;this.version=null;this.alive=false;this.closed=false;this.closing=null;this.controllers=new Set();this.getController=null;
  }
  headers(){return {'Authorization':`Bearer ${this.token}`,'Accept':'application/json, text/event-stream','Content-Type':'application/json',...(this.session?{'Mcp-Session-Id':this.session}:{}),...(this.version?{'MCP-Protocol-Version':this.version}:{})};}
  invalidInput(){this.write(errorReply(null,-32700,'Invalid JSON-RPC input'));}
  async dispatch(message){
    if(!isRequest(message)&&!isNotification(message)&&!isResponse(message)) {this.write(errorReply(object(message)&&own(message,'id')?message.id:null,-32600,'Invalid MCP JSON-RPC message'));return;}
    if(this.closed)return;
    const request=isRequest(message);
    if(message.method==='initialize'){
      if(this.alive||this.version){if(request)this.write(errorReply(message.id,-32600,'MCP session already initialized; restart client to reconnect'));return;}
      // A failed initialize must not leave or reuse a stale session header.
      this.session=null;
    } else if(!this.version){if(request)this.write(errorReply(message.id,-32001,'Initialize the MCP session first (reinitialize after session loss)'));return;}
    const controller=new AbortController();this.controllers.add(controller);
    let timedOut=false;
    const timer=setTimeout(()=>{timedOut=true;controller.abort();},this.timeoutMs);
    try {
      let privacyStats={};
      if(this.privacyGuard){
        let filtered;
        try{filtered=await this.privacyGuard.filter(message,this.token,{signal:controller.signal});}
        catch{
          if(this.closed)return;
          if(request)this.write(errorReply(message.id,-32000,timedOut?'Локальный pii-guard не ответил за отведённое время. Запрос не отправлен в Кота; защиту не понижали.':'Локальный pii-guard недоступен или NER не готов. Запрос не отправлен в Кота; защиту не понижали.',{forwarded:false,privacyEngine:'pii-guard',...(timedOut?{timedOut:true}:{})}));
          else this.log('AmazingCat MCP: локальный pii-guard недоступен, сообщение не отправлено');
          return;
        }
        privacyStats=filtered.stats;
        if(filtered.blocked){
          if(request)this.write(errorReply(message.id,-32000,'Локальный pii-guard заблокировал запрос до отправки в Кота. Сформулируйте поиск без персональных данных и частных реквизитов.',{privacy:privacyStats,forwarded:false}));
          else this.log('AmazingCat MCP: сообщение заблокировано локальным pii-guard');
          return;
        }
        message=filtered.message;
      }
      if(this.closed)return;
      // Capture the exact session generation used for this request, so a late
      // 404 cannot clear a newer session established by a concurrent initialize.
      const sessionAtSend=this.session;
      const generationAtSend=this.sessionGeneration;
      const response=await this.fetch(this.url,{method:'POST',headers:this.headers(),body:JSON.stringify(message),signal:controller.signal,redirect:'error'});
      const retry=response.headers.get('retry-after');
      if(!response.ok){
        let rpc;
        try {rpc=await jsonBody(response);} catch {}
        if(response.status===404&&message.method!=='initialize'&&sessionAtSend&&generationAtSend===this.sessionGeneration&&this.session===sessionAtSend){
          this.alive=false;this.session=null;this.version=null;this.sessionGeneration++;
          this.getController?.abort();
        }
        if(request){
          const detail={httpStatus:response.status,...(retry?{retryAfter:retry}:{}),replayed:false};
          if(isResponse(rpc)&&(rpc.id===message.id||rpc.id===null)&&object(rpc.error)){
            // Preserve upstream error code/message/data, and attach transport context.
            const old=rpc.error.data;
            const data=object(old)?{...old,amazingcat_transport:detail}:{...(old===undefined?{}:{upstreamData:old}),amazingcat_transport:detail};
            this.write({...rpc,id:message.id,error:{...rpc.error,data}});
          }else{
            const reason=response.status===401?'Authorization failed. Check AMAZINGCAT_TOKEN.':response.status===429?'Request limit reached. See retryAfter if supplied.':response.status===404?'MCP session or endpoint not found. Session state cleared; send initialize again.':`MCP upstream HTTP ${response.status}`;
            this.write(errorReply(message.id,-32000,reason,{...detail,...(isResponse(rpc)&&rpc.id===message.id&&own(rpc,'result')?{upstreamResult:rpc.result}:{})}));
          }
        }else this.log(`AmazingCat MCP: notification/response HTTP ${response.status}`);
        return;
      }
      const initSession=message.method==='initialize'?response.headers.get('mcp-session-id'):null;
      if(response.status===202||response.status===204){await response.body?.cancel().catch(()=>{});if(request)this.write(errorReply(message.id,-32000,'No response to MCP request'));if(message.method==='notifications/initialized')this.startGet();return;}
      const stream=response.headers.get('content-type')?.toLowerCase().includes('text/event-stream');
      let matched=false;
      const accept=rpc=>{
        if(isResponse(rpc)&&request&&rpc.id===message.id){
          if(message.method==='initialize'&&object(rpc.result)&&typeof rpc.result.protocolVersion==='string'){
            this.session=initSession;this.version=rpc.result.protocolVersion;this.alive=true;this.sessionGeneration++;
          }
          // Do not substitute or parse tool content. Preserve structuredContent, _meta,
          // isError, progress, server instructions and quota messages exactly.
          if(!matched){
            if(Object.keys(privacyStats).length&&object(rpc.result)){
              const result=rpc.result;const meta=object(result._meta)?result._meta:{};
              rpc={...rpc,result:{...result,content:[...(Array.isArray(result.content)?result.content:[]),{type:'text',text:privacyNote(privacyStats)}],_meta:{...meta,'net.amazingcat/privacy':{redacted:privacyStats}}}};
            }
            // HTTP response headers cannot cross stdio. Keep a Retry-After value if present
            // in a namespaced result meta field without overwriting server-provided meta.
            if(retry&&object(rpc.result)){
              const meta=object(rpc.result._meta)?rpc.result._meta:{};
              const key='net.amazingcat/http';
              const forwarded=own(meta,key)?rpc:{...rpc,result:{...rpc.result,_meta:{...meta,[key]:{retryAfter:retry}}}};
              this.write(forwarded);
            }else this.write(rpc);
            matched=true;
          }
        } else if(isNotification(rpc)||isRequest(rpc))this.write(rpc);
      };
      if(stream){for await(const rpc of sseMessages(response.body)){accept(rpc);if(matched)break;}}
      else {accept(await jsonBody(response));}
      if(request&&!matched)this.write(errorReply(message.id,-32000,'No matching MCP response. Request was not retried.'));
      if(message.method==='notifications/initialized')this.startGet();
    } catch {
      // A timeout does not imply the server did not debit the quota.
      if(!this.closed){if(request)this.write(errorReply(message.id,-32000,timedOut?'AmazingCat request timed out. Quota may have been charged; no automatic retry.':'AmazingCat connection or response unavailable. Request was not retried.',{replayed:false}));else this.log('AmazingCat MCP: connection or response unavailable');}
    } finally {clearTimeout(timer);this.controllers.delete(controller);}
  }
  startGet(){
    if(this.closed||!this.alive||!this.version||this.getController)return;
    const controller=new AbortController();this.getController=controller;
    // Legacy stateful Streamable HTTP permits a GET listener; not all servers support it.
    // No automatic replays/reconnects; tools/list always fetches current upstream catalogue.
    this.getTask=(async()=>{
      try{
        const response=await this.fetch(this.url,{method:'GET',headers:{...this.headers(),'Accept':'text/event-stream'},signal:controller.signal,redirect:'error'});
        if(!response.ok||!response.headers.get('content-type')?.toLowerCase().includes('text/event-stream')){await response.body?.cancel().catch(()=>{});return;}
        for await(const rpc of sseMessages(response.body)){if(this.closed)break;if(isRequest(rpc)||isNotification(rpc))this.write(rpc);}
      }catch{if(!controller.signal.aborted&&!this.closed)this.log('AmazingCat MCP: server notification stream closed');}
      finally{if(this.getController===controller)this.getController=null;}
    })();
  }
  close(){
    if(this.closing)return this.closing;
    this.closed=true;
    this.closing=(async()=>{
      this.getController?.abort();for(const controller of this.controllers)controller.abort();
      if(this.session&&this.version){try{const r=await this.fetch(this.url,{method:'DELETE',headers:this.headers(),signal:AbortSignal.timeout(3000),redirect:'error'});await r.body?.cancel();}catch{/* shutdown is best effort */}}
      await this.getTask?.catch(()=>{});
      this.session=null;this.version=null;this.alive=false;
    })();
    return this.closing;
  }
}
