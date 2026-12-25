// Integration adapter for the independent, local redmadrobot-rnd/pii-guard.
// This client does not implement, copy, download, or run its own NER model.
// API contract checked against upstream commit 24230abb72949a9f85499244dd4f15a0ad0cdd9e.
import { readFileSync } from 'node:fs';
const PACKAGE = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const CLIENT_INFO = Object.freeze({ name: 'amazingcat-mcp', version: PACKAGE.version });
const object=x=>!!x&&typeof x==='object'&&!Array.isArray(x);
const own=(o,key)=>Object.prototype.hasOwnProperty.call(o,key);
const ENTITIES=['PERSON','LOCATION','PHONE_NUMBER','URL','EMAIL_ADDRESS','INN','SNILS','OMS','PASSPORT','DRIVER_LICENSE','MILITARY_ID','BIRTH_CERTIFICATE','CREDIT_CARD','BANK_ACCOUNT','BIK','POSTAL_CODE','TELEGRAM','IP_ADDRESS','IP_PORT','DATE_TIME'];
const ENTITY_RE=/^[A-Z][A-Z0-9_]{1,63}$/;
const SEMANTIC_FIELDS={search_by_legal_issue:new Set(['query','thesis']),wording_review:new Set(['sentences'])};
const CONTROL_FIELDS={scope:new Set(['all','vs','ks','kas','oblsud','raysud','arb','sip','vas','plenum','review','magistrate','fas','legislation']),source:new Set(['vs']),proceeding:new Set(['any','civil','administrative','economic']),zone:new Set(['reasoning','narrative']),archive:new Set(['main','archive','all']),parts:new Set(['card','movement','acts','text']),format:new Set(['text','pdf','both']),exclude_roles:new Set(['party_position','lower_court','citation','unknown','court_own'])};
const FIND_PARTIES_SCOPES=new Set(['kas','oblsud','raysud','arb','sip']);
const TOP_FIELDS=new Set(['jsonrpc','id','method','params','result','error']);
const METHOD_RE=/^[A-Za-z][A-Za-z0-9_.\/-]{0,127}$/;
const ID_RE=/^[A-Za-z0-9_.:\/-]{1,128}$/;
const NAME_RE=/^[A-Za-z0-9_.-]{1,128}$/;
const LIMIT=1024*1024;
export const PRIVACY_MODES=Object.freeze(['direct','pii-guard']);
const publicHost=h=>h==='kad.arbitr.ru'||h==='sudrf.ru'||h.endsWith('.sudrf.ru')||h==='vsrf.ru'||h.endsWith('.vsrf.ru')||h==='ksrf.ru'||h.endsWith('.ksrf.ru')||h==='pravo.gov.ru'||h.endsWith('.pravo.gov.ru')||h==='sprosikota.ru';
function publicUrl(value){try{if(value.length>2048)return false;const u=new URL(value);const allowed=new Set(['name','srv_num','name_op','case_id','case_uid','delo_id','new','_doc','id','act_id','document_id']);return u.protocol==='https:'&&!u.port&&publicHost(u.hostname)&&!u.username&&!u.password&&!u.hash&&/^\/[a-zA-Z0-9_./-]*$/.test(u.pathname)&&[...u.searchParams].every(([k,v])=>allowed.has(k)&&(k==='name'?v==='sud_delo':k==='name_op'?['case','doc','list'].includes(v):/^[a-f0-9-]+$/i.test(v)));}catch{return false;}}
function publicIdentifier(path,value){
  const key=path.filter(x=>typeof x==='string').at(-1);
  if(own(CONTROL_FIELDS,key)&&CONTROL_FIELDS[key].has(value))return true;
  if(['uid','judicial_uid'].includes(key))return value.length<=64&&(/^\d{2}[A-Z]{2}\d{4}-\d{2}-\d{4}-\d{5,7}-\d{2}$/i.test(value)||/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value));
  if(['number','case_number','act_number'].includes(key)){
    if(value.length>120)return false;
    // Real court/act numbers only: no spaces, no long digit runs that look like
    // phone/INN/SNILS; e.g. 33-6775/2026, 2а-1234/2026, Ф05-26853/2024,
    // А40-12345/2026, 17-П/2026, 305-ЭС26-7568, 45-КГ25-3-К7, 51-ФЗ.
    if(/^(?:\d{1,3}[А-ЯЁA-Z]{0,3}-\d{1,7}(?:-[А-ЯЁA-Z][А-ЯЁA-Z0-9]*)*|[А-ЯЁA-Z]\d{1,2}(?:-\d{1,7})?|\d{1,4}-[А-ЯЁA-Z]{1,3}|\d{1,5})\/\d{2,4}(?:-[0-9А-ЯЁA-Z-]+)?$/iu.test(value))return true;
    if(/^\d{1,4}-[А-ЯЁA-Z]{1,4}\d{0,4}-\d{1,8}(?:-[А-ЯЁA-Z0-9]{1,8})*$/iu.test(value))return true;
    return /^\d{1,4}-[А-ЯЁA-Z]{1,3}$/iu.test(value);
  }
  if(key==='court')return value.length<=80&&/^(?:\d{2}[A-Z]{2}\d{4}|\d{1,5}|vs|ks|kas|oblsud|raysud|arb|sip|vas|plenum|review)$/i.test(value);
  if(['act_ref','act_refs','case_ref','document_ref','within','request_id','previous_fingerprint','act','document'].includes(key))return value.length<=600&&/^(?:(?:vs|ks|kas|oblsud|raysud|arb|sip|vas|plenum|review):[a-z0-9:_-]+|(?:act|res|req|original|orig)_[a-z0-9_-]+|[0-9a-f]{64}|original:orig:[a-f0-9]+)$/i.test(value);
  if(['inn','party_inn'].includes(key))return /^\d{10}$/.test(value); // legal-entity INN only
  if(['date','as_of','from','to'].includes(key))return /^\d{4}-\d{2}-\d{2}$/.test(value);
  if(['url','source_url'].includes(key))return publicUrl(value);
  if(key==='uri')return value.length<=2048&&(/^ui:\/\/[a-z\d][a-z\d._\/-]*$/i.test(value)||publicUrl(value));
  return false;
}
function add(stats,key){stats[key]=(stats[key]||0)+1;}
async function boundedJSON(response){
  if(!response.ok){await response.body?.cancel().catch(()=>{});throw new Error('Local PII Guard unavailable');}
  if(!response.body)throw new Error('Invalid PII Guard response');
  const reader=response.body.getReader(),decoder=new TextDecoder('utf-8',{fatal:true});let text='',bytes=0;
  try{for(;;){const {value,done}=await reader.read();if(done)break;bytes+=value.byteLength;if(bytes>8*LIMIT)throw new Error('PII Guard response too large');text+=decoder.decode(value,{stream:true});}return JSON.parse(text+decoder.decode());}finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
}
export function guardConfig(env){
  const port=env.AMAZINGCAT_PII_GUARD_PORT||'8080';if(!/^\d+$/.test(port)||Number(port)<1||Number(port)>65535)throw new Error('Недопустимый локальный порт PII Guard.');
  const key=env.AMAZINGCAT_PII_GUARD_KEY||'';if(/[\r\n]/.test(key))throw new Error('Недопустимый ключ PII Guard.');
  return {port:Number(port),key};
}
export class PiiGuard {
  constructor({port=8080,key='',fetchImpl=globalThis.fetch,timeoutMs=60000}={}){
    if(!Number.isInteger(port)||port<1||port>65535)throw new Error('Invalid local PII Guard port');
    if(!Number.isFinite(timeoutMs)||timeoutMs<1)throw new Error('Invalid local PII Guard timeout');
    this.base=`http://127.0.0.1:${port}`;this.headers={'Content-Type':'application/json',...(key?{Authorization:`Bearer ${key}`}:{})};this.fetch=fetchImpl;this.timeoutMs=timeoutMs;this.entities=ENTITIES;
  }
  async request(url,options,{signal,deadline}={}){
    const ms=deadline===undefined?this.timeoutMs:deadline-Date.now();
    if(ms<1)throw new Error('PII Guard timeout');
    const controller=new AbortController();
    const timer=setTimeout(()=>controller.abort(new Error('PII Guard timeout')),ms);
    const onAbort=()=>controller.abort(signal?.reason??new Error('PII Guard request aborted'));
    if(signal){if(signal.aborted)onAbort();else signal.addEventListener('abort',onAbort,{once:true});}
    try {
      const r=await this.fetch(url,{...options,redirect:'error',signal:controller.signal});
      return await boundedJSON(r);
    } finally {clearTimeout(timer);signal?.removeEventListener('abort',onAbort);}
  }
  async checkHealth({signal,deadline}={}){
    const h=await this.request(this.base+'/health',{headers:this.headers},{signal,deadline});
    if(!object(h)||h.status!=='ok'||h.ner_enabled!==true||!Array.isArray(h.entities)||!Array.isArray(h.unavailable_entities)||!h.entities.every(x=>typeof x==='string'&&ENTITY_RE.test(x))||!h.unavailable_entities.every(x=>typeof x==='string'))throw new Error('PII Guard NER not ready');
    if(ENTITIES.some(x=>h.unavailable_entities.includes(x)||!h.entities.includes(x)))throw new Error('PII Guard NER not ready');
    this.entities=[...new Set(h.entities.filter(x=>!h.unavailable_entities.includes(x)))];
  }
  async tags(texts,{signal,deadline,checked=false}={}){
    if(!Array.isArray(texts)||texts.some(x=>typeof x!=='string'))throw new Error('Invalid PII Guard input');
    const end=deadline===undefined?Date.now()+this.timeoutMs:deadline;
    if(!checked)await this.checkHealth({signal,deadline:end});
    const body=await this.request(this.base+'/anonymize',{method:'POST',headers:this.headers,body:JSON.stringify({texts,mode:'tag',entities:this.entities})},{signal,deadline:end});
    if(!object(body)||body.mode!=='tag'||!Array.isArray(body.items)||body.items.length!==texts.length||(body.mapping!==undefined&&(!object(body.mapping)||Object.keys(body.mapping).length)))throw new Error('Unexpected PII Guard response');
    const known=this.entities;
    // Never return normalized_text, original spans, raw response or mapping.
    return body.items.map((item,i)=>{
      if(!object(item)||typeof item.text!=='string'||typeof item.normalized_text!=='string'||!Array.isArray(item.entities)||item.entities.some(e=>!object(e)||typeof e.entity_type!=='string'||!known.includes(e.entity_type)))throw new Error('Unexpected PII Guard item');
      if(item.entities.length){
        if(item.text===texts[i])throw new Error('PII Guard did not mask detected data');
        return {text:item.text,types:item.entities.map(e=>e.entity_type)};
      }
      // An empty entity list is valid only for original or benignly normalized
      // text. A changed text without entities must not fall back to the raw input.
      if(item.text!==texts[i]&&item.text!==item.normalized_text)throw new Error('Unexpected PII Guard response');
      return {text:item.text,types:[]};
    });
  }
  async filter(message,secret,options={}){
    const signal=options&&options.signal;
    if(signal?.aborted)throw new Error('PII Guard request aborted');
    const deadline=Date.now()+this.timeoutMs;
    const stats={};const affected=[];const candidates=[];let unsafe=false;
    const invalid=()=>{add(stats,'INVALID_REQUEST');unsafe=true;};
    if(!object(message)||message.jsonrpc!=='2.0')return {message:null,stats:{INVALID_REQUEST:1},blocked:true};
    for(const key of Object.keys(message))if(!TOP_FIELDS.has(key))invalid();
    const hasMethod=own(message,'method');
    if(hasMethod){
      if(typeof message.method!=='string'||!METHOD_RE.test(message.method))return {message:null,stats:{INVALID_REQUEST:1},blocked:true};
      if(secret&&message.method.includes(secret))return {message:null,stats:{CREDENTIAL:1},blocked:true};
      if(own(message,'result')||own(message,'error'))invalid();
    }else if(own(message,'result')===own(message,'error'))return {message:null,stats:{INVALID_REQUEST:1},blocked:true};
    if(own(message,'id')){
      if(typeof message.id==='number'){if(!Number.isFinite(message.id))invalid();}
      else if(typeof message.id==='string'){if(!ID_RE.test(message.id))invalid();if(secret&&message.id.includes(secret))return {message:null,stats:{CREDENTIAL:1},blocked:true};}
      else invalid();
    }
    if(unsafe)return {message:null,stats,blocked:true};
    const method=message.method;
    const params=message.params;
    if(method==='tools/call'&&(!object(params)||typeof params.name!=='string'||!NAME_RE.test(params.name)))return {message:null,stats:{INVALID_REQUEST:1},blocked:true};
    if(method==='tools/call'&&secret&&params.name.includes(secret))return {message:null,stats:{CREDENTIAL:1},blocked:true};
    const tool=method==='tools/call'?params.name:undefined;
    // A personal-name lookup itself is an identifying request, not simply prose.
    if(tool==='find_parties'){
      if(!object(params)||(own(params,'arguments')&&!object(params.arguments)))return {message:null,stats:{INVALID_REQUEST:1},blocked:true};
      const args=object(params.arguments)?params.arguments:{};
      if(own(args,'organizations_only')&&typeof args.organizations_only!=='boolean')return {message:null,stats:{PERSON_LOOKUP:1},blocked:true};
      if(own(args,'scope')&&(typeof args.scope!=='string'||!FIND_PARTIES_SCOPES.has(args.scope)))return {message:null,stats:{PERSON_LOOKUP:1},blocked:true};
      if(own(args,'inn')&&(typeof args.inn!=='string'||!/^\d{10}$/.test(args.inn)))return {message:null,stats:{PERSON_LOOKUP:1},blocked:true};
      if(own(args,'name')&&typeof args.name!=='string')return {message:null,stats:{PERSON_LOOKUP:1},blocked:true};
      const organizationsOnly=args.organizations_only===true;
      const legalInn=typeof args.inn==='string'&&/^\d{10}$/.test(args.inn);
      if(!organizationsOnly&&!legalInn)return {message:null,stats:{PERSON_LOOKUP:1},blocked:true};
    }
    const filtered=structuredClone(message);
    function walk(value,path,parent,key){
      if(typeof value==='string'){
        if(secret&&value.includes(secret)){add(stats,'CREDENTIAL');unsafe=true;return;}
        if(!value.trim())return;
        if(value.length>10000){add(stats,'OVERSIZE');unsafe=true;return;}
        if(publicIdentifier(path,value))return;
        candidates.push({value,path,parent,key});return;
      }
      if(Array.isArray(value)){for(let i=0;i<value.length;i++)walk(value[i],[...path,i],value,i);return;}
      if(object(value)){for(const [k,v] of Object.entries(value)){if(secret&&k.includes(secret)){add(stats,'CREDENTIAL');unsafe=true;return;}if(!/^[a-zA-Z_][a-zA-Z0-9_]{0,79}$/.test(k))candidates.push({value:k,path:[...path,'<key>'],keyOnly:true});walk(v,[...path,k],value,k);}return;}
      if(typeof value==='number'&&Number.isFinite(value)){
        if(secret&&String(value).includes(secret)){add(stats,'CREDENTIAL');unsafe=true;return;}
        if(Number.isInteger(value)&&Math.abs(value)>=1_000_000_000)candidates.push({value:String(value),path,parent,key,numeric:true});
      }
    }
    if(method==='initialize'){
      if(!object(filtered.params))return {message:null,stats:{INVALID_REQUEST:1},blocked:true};
      const p=filtered.params;
      if(typeof p.protocolVersion!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(p.protocolVersion))return {message:null,stats:{INVALID_REQUEST:1},blocked:true};
      if(secret&&p.protocolVersion.includes(secret))return {message:null,stats:{CREDENTIAL:1},blocked:true};
      if(own(p,'capabilities')&&!object(p.capabilities))return {message:null,stats:{INVALID_REQUEST:1},blocked:true};
      if(own(p,'clientInfo')&&!object(p.clientInfo))return {message:null,stats:{INVALID_REQUEST:1},blocked:true};
      // In privacy mode use a generic clientInfo name, without changing protocol or capabilities.
      p.clientInfo={...CLIENT_INFO};
      for(const [k,v] of Object.entries(p))if(k!=='clientInfo'&&k!=='protocolVersion')walk(v,['params',k],p,k);
    }else if(method==='tools/call'||method==='prompts/get'){
      if(!object(filtered.params)||typeof filtered.params.name!=='string'||!NAME_RE.test(filtered.params.name))return {message:null,stats:{INVALID_REQUEST:1},blocked:true};
      if(secret&&filtered.params.name.includes(secret))return {message:null,stats:{CREDENTIAL:1},blocked:true};
      const p=filtered.params;
      if(own(p,'arguments')&&!object(p.arguments))return {message:null,stats:{INVALID_REQUEST:1},blocked:true};
      if(own(p,'_meta')&&!object(p._meta))return {message:null,stats:{INVALID_REQUEST:1},blocked:true};
      if(own(p,'arguments'))walk(p.arguments,['params','arguments'],p,'arguments');
      if(own(p,'_meta'))walk(p._meta,['params','_meta'],p,'_meta');
      for(const [k,v] of Object.entries(p))if(!['name','arguments','_meta'].includes(k))walk(v,['params',k],p,k);
    }else if(['tools/list','prompts/list','resources/list','resources/templates/list'].includes(method)){
      if(own(message,'params')){
        if(!object(filtered.params))return {message:null,stats:{INVALID_REQUEST:1},blocked:true};
        const p=filtered.params;
        if(own(p,'cursor')&&typeof p.cursor!=='string')return {message:null,stats:{INVALID_REQUEST:1},blocked:true};
        if(own(p,'_meta')&&!object(p._meta))return {message:null,stats:{INVALID_REQUEST:1},blocked:true};
        for(const [k,v] of Object.entries(p))walk(v,['params',k],p,k);
      }
    }else if(method==='resources/read'){
      if(!object(filtered.params)||typeof filtered.params.uri!=='string')return {message:null,stats:{INVALID_REQUEST:1},blocked:true};
      if(own(filtered.params,'_meta')&&!object(filtered.params._meta))return {message:null,stats:{INVALID_REQUEST:1},blocked:true};
      for(const [k,v] of Object.entries(filtered.params))walk(v,['params',k],filtered.params,k);
    }else if(method==='notifications/cancelled'){
      if(!object(filtered.params))return {message:null,stats:{INVALID_REQUEST:1},blocked:true};
      const p=filtered.params;
      if(!own(p,'requestId')||!(typeof p.requestId==='string'||(typeof p.requestId==='number'&&Number.isFinite(p.requestId))))return {message:null,stats:{INVALID_REQUEST:1},blocked:true};
      if(own(p,'reason')&&typeof p.reason!=='string')return {message:null,stats:{INVALID_REQUEST:1},blocked:true};
      if(own(p,'_meta')&&!object(p._meta))return {message:null,stats:{INVALID_REQUEST:1},blocked:true};
      for(const [k,v] of Object.entries(p))walk(v,['params',k],p,k);
    }else if(method==='ping'||(typeof method==='string'&&method.startsWith('notifications/'))){
      // Explicit protocol-only allowlist: ping / notifications without case content.
      if(own(message,'params')){
        if(!object(filtered.params))return {message:null,stats:{INVALID_REQUEST:1},blocked:true};
        for(const [k,v] of Object.entries(filtered.params))walk(v,['params',k],filtered.params,k);
      }
    }else{
      if(own(message,'params')){
        if(!object(filtered.params))return {message:null,stats:{INVALID_REQUEST:1},blocked:true};
        for(const [k,v] of Object.entries(filtered.params))walk(v,['params',k],filtered.params,k);
      }
      if(own(message,'result'))walk(filtered.result,['result'],filtered,'result');
      if(own(message,'error')){
        if(!object(filtered.error))return {message:null,stats:{INVALID_REQUEST:1},blocked:true};
        walk(filtered.error,['error'],filtered,'error');
      }
    }
    if(unsafe)return {message:null,stats,blocked:true};
    if(!candidates.length)return {message:filtered,stats,blocked:false};
    if(candidates.length>200||candidates.reduce((n,x)=>n+x.value.length,0)>LIMIT)return {message:null,stats:{...stats,OVERSIZE:1},blocked:true};
    // Check guard readiness once per filter; every batch must complete before KOT is called.
    await this.checkHealth({signal,deadline});
    for(let i=0;i<candidates.length;i+=40){
      if(signal?.aborted)throw new Error('PII Guard request aborted');
      if(deadline-Date.now()<1)throw new Error('PII Guard timeout');
      const batch=candidates.slice(i,i+40),results=await this.tags(batch.map(x=>x.value),{signal,deadline,checked:true});
      for(let j=0;j<batch.length;j++){
        const entry=batch[j],result=results[j];
        if(result.types.length){
          for(const category of result.types)add(stats,category);
          affected.push(entry.path);
          if(entry.numeric)unsafe=true;
          else if(!entry.keyOnly)entry.parent[entry.key]=result.text;
        }else if(result.text!==entry.value&&!entry.keyOnly&&!entry.numeric){
          // Guard may benignly normalize text without detecting entities; never
          // silently fall back to the original input in that case.
          entry.parent[entry.key]=result.text;
        }
      }
    }
    if(unsafe)return {message:null,stats,blocked:true};
    if(!affected.length)return {message:filtered,stats,blocked:false};
    // Marked-up placeholders are valid in thematic/wording prose only. Altering
    // an exact name, case reference, phrase match, filter or URL creates a false query.
    const safe=own(SEMANTIC_FIELDS,tool)&&affected.every(path=>!path.includes('<key>')&&path[0]==='params'&&path[1]==='arguments'&&SEMANTIC_FIELDS[tool].has(path[2]));
    return {message:safe?filtered:null,stats,blocked:!safe};
  }
}
export function privacyNote(stats){return `Локальный pii-guard заменил обнаруженные идентификаторы (${Object.entries(stats).map(([k,v])=>`${k}: ${v}`).join(', ')}). Выдача относится к обезличенному запросу. Не считайте фильтр гарантией полного удаления персональных данных.`;}
