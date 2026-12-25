import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import { Bridge, validateToken } from './bridge.js';
import { PRIVACY_MODES,guardConfig } from './privacy.js';

const PACKAGE = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const ENDPOINTS = Object.freeze({free:'https://mcp.amazingcat.net/mcp',pro:'https://mcp.amazingcat.net/pro/mcp'});
const HELP = `AmazingCat MCP ${PACKAGE.version}
Локальный stdio-клиент Кота — поиск судебной практики и законов РФ.
Usage: amazingcat-mcp [--plan free|pro] [--timeout 1..900] [--privacy direct|pii-guard]
Credentials: set AMAZINGCAT_TOKEN in the environment (never on the command line).
Default: free, timeout 180 seconds, privacy direct. HTTPS endpoints only.
Получить ключ: https://mcp.amazingcat.net/
`;

export function parseArgs(args, env) {
  let plan = env.AMAZINGCAT_PLAN || 'free';
  let timeout = env.AMAZINGCAT_TIMEOUT || '180';
  let privacy = env.AMAZINGCAT_PRIVACY || 'direct';
  for (let i=0; i<args.length; i++) {
    const arg=args[i];
    if (arg==='--help' || arg==='-h') return {mode:'help'};
    if (arg==='--version' || arg==='-V') return {mode:'version'};
    if (arg==='--plan') {plan=args[++i]; continue;}
    if (arg==='--timeout') {timeout=args[++i]; continue;}
    if (arg==='--privacy') {privacy=args[++i]; continue;}
    throw new Error('Неизвестный параметр. См. --help.');
  }
  if (!Object.hasOwn(ENDPOINTS,plan)) throw new Error('AMAZINGCAT_PLAN должен быть free или pro.');
  if (!/^\d+$/.test(timeout||'') || Number(timeout)<1 || Number(timeout)>900) throw new Error('Таймаут должен быть целым числом от 1 до 900 секунд.');
  if (!PRIVACY_MODES.includes(privacy)) throw new Error('AMAZINGCAT_PRIVACY должен быть direct или pii-guard.');
  const token=validateToken(env.AMAZINGCAT_TOKEN);
  return {mode:'run',url:ENDPOINTS[plan],token,timeoutMs:Number(timeout)*1000,privacy,guardOptions:privacy==='pii-guard'?guardConfig(env):undefined};
}

// Shared CLI entry point; tests inject local streams and a simulated upstream.
export async function runStdio({url,token,timeoutMs,privacy='direct',guardOptions,input=process.stdin,output=process.stdout,err=process.stderr,fetchImpl=globalThis.fetch}) {
  const rl=createInterface({input,crlfDelay:Infinity,terminal:false});
  const bridge=new Bridge({url,token,timeoutMs,privacy,guardOptions,fetchImpl,write:message=>output.write(JSON.stringify(message)+'\n'),log:message=>err.write(message+'\n')});
  let closing=null,interrupted=false;
  const closeBridge=()=>{closing??=bridge.close();return closing;};
  const signalHandler=()=>{interrupted=true;rl.close();void closeBridge();};
  process.once('SIGINT',signalHandler); process.once('SIGTERM',signalHandler);
  const inflight=new Set();
  let normalEOF=false;
  try {
    for await(const line of rl) {
      if(!line.trim()) continue;
      if (line.length>64*1024*1024) {bridge.invalidInput();continue;}
      let message;
      try {message=JSON.parse(line);} catch {bridge.invalidInput();continue;}
      if(message?.method==='initialize'||message?.method==='notifications/initialized') {
        await bridge.dispatch(message);
      } else {
        const task=bridge.dispatch(message);inflight.add(task);
        void task.catch(()=>{}).finally(()=>inflight.delete(task));
      }
    }
    normalEOF=true;
    // On a normal stdin EOF let already accepted requests finish before closing
    // the bridge; signals still abort immediately through signalHandler().
    if(!interrupted) await Promise.allSettled(inflight);
  } finally {
    await closeBridge();
    if(!normalEOF||interrupted) await Promise.allSettled(inflight);
    rl.close();
    process.removeListener('SIGINT',signalHandler);process.removeListener('SIGTERM',signalHandler);
  }
}

export async function main(args=process.argv.slice(2),env=process.env) {
  try {
    const config=parseArgs(args,env);
    if(config.mode==='help') {process.stdout.write(HELP);return;}
    if(config.mode==='version') {process.stdout.write(PACKAGE.version+'\n');return;}
    await runStdio(config);
  } catch(error) {
    // Only configuration errors are intentionally user-visible. Never print env, response bodies, or request data.
    process.stderr.write('AmazingCat MCP: '+(error instanceof Error && ['AMAZINGCAT_PLAN должен быть free или pro.','Таймаут должен быть целым числом от 1 до 900 секунд.','Неизвестный параметр. См. --help.','AMAZINGCAT_PRIVACY должен быть direct или pii-guard.','Недопустимый локальный порт PII Guard.','Недопустимый ключ PII Guard.','Укажите AMAZINGCAT_TOKEN.','Недопустимый формат AMAZINGCAT_TOKEN.'].includes(error.message)?error.message:'Не удалось запустить клиент. Проверьте конфигурацию.')+'\n');
    process.exitCode=1;
  }
}
