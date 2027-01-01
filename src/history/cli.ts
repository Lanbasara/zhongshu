import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { isAbsolute, normalize } from 'node:path';
import { parseArgs } from 'node:util';
import { help } from './help.ts';

const numberOptions = ['from','until','start','size','count','limit','before','after'];
const options = {
  ...Object.fromEntries([...numberOptions,'workspace','archive','role'].map(k => [k,{type:'string' as const}])),
  stdin:{type:'boolean'}, json:{type:'boolean'},
} as const;

async function line() {
  let data = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    data += chunk;
    if (Buffer.byteLength(data) > 4096) throw Error();
    if (data.includes('\n')) break;
  }
  const value: unknown = JSON.parse(data);
  if (!Array.isArray(value)) throw Error();
  return value;
}

async function command(args: string[]) {
  // Positions are opaque base64url. Even a leading "-" belongs to the position.
  const [action,ref] = args;
  const needsRef = ['locate','read','around','after','trace','more'].includes(action ?? '');
  const {values,tokens} = parseArgs({args:args.slice(needsRef ? 2 : 1),options,tokens:true});
  const flags: string[] = tokens.filter(t => t.kind === 'option').map(t => t.name);
  if (new Set(flags).size !== flags.length) throw Error();
  if (!action || !needsRef && !['list','find','doctor'].includes(action) ||
      ['find','locate'].includes(action) !== !!values.stdin) throw Error();
  if (needsRef && (!ref || !/^[a-zA-Z0-9_-]{16}$/.test(ref))) throw Error();
  const input: Record<string,unknown> = { action, v:1, format:values.json ? 'json' : 'text' };
  if (needsRef) input[action === 'more' ? 'cursor' : 'at'] = ref;
  else if (!flags.includes('workspace')) input.cwd = process.cwd();
  for (const [name,value] of Object.entries(values)) {
    if (typeof value !== 'string') continue;
    if (numberOptions.includes(name)) {
      if (!/^\d{1,16}$/.test(value) || !Number.isSafeInteger(Number(value))) throw Error();
      input[name] = Number(value);
    } else input[name] = value;
  }
  if (values.stdin) input.terms = await line();
  if (Buffer.byteLength(JSON.stringify(input)) > 4096) throw Error();
  return input;
}

async function credentials() {
  const url = process.env.ZHONGSHU_HISTORY_URL ?? 'http://127.0.0.1:3100';
  const path = process.env.ZHONGSHU_HISTORY_TOKEN_FILE ?? '/links/sichen-token';
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(url) || Number(new URL(url).port) < 1024 ||
      !isAbsolute(path) || normalize(path) !== path) throw Error();
  const file = await open(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.mode & 0o077 || stat.size > 1024 ||
        process.getuid && stat.uid !== process.getuid()) throw Error();
    const token = (await file.readFile('utf8')).trim();
    if (!/^[a-zA-Z0-9._~+/=-]{24,512}$/.test(token)) throw Error();
    return {url,token};
  } finally { await file.close(); }
}

const tips = {
  invalid:'请检查参数和标准输入，运行 zhongshu history --help。',
  denied:'检查回环地址、私有令牌文件与工作台工具认证。',
  offline:'工具连接失败，请检查 agentTools 服务。',
  incompatible:'History 工具缺失或协议不兼容，请一起更新服务与命令。',
};
export async function main(argv: string[]) {
  const json = argv.includes('--json');
  function fail(code: keyof typeof tips) {
    console.log(json ? JSON.stringify({v:1,action:'error',status:'error',items:[],stop:[code],next:tips[code]}) : tips[code]);
    return code === 'denied' ? 3 : code === 'offline' ? 5 : 2;
  }
  if (argv[0] !== 'history') return fail('invalid');
  if (argv.length === 1 || argv[1] === '--help' || argv[1] === 'help') {
    console.log(json ? JSON.stringify({v:1,action:'help',next:help}) : help);
    return 0;
  }
  if (argv[1] === '--version') {
    try {
      const {version,revision} = JSON.parse(await readFile(new URL('./version.json',import.meta.url),'utf8'));
      console.log(json ? JSON.stringify({v:1,version,revision}) : `zhongshu history ${version} (${revision}) v1`);
      return 0;
    } catch { return fail('incompatible'); }
  }
  const input = await command(argv.slice(1)).catch(() => null);
  if (!input) return fail('invalid');
  const auth = await credentials().catch(() => null);
  if (!auth) return fail('denied');
  try {
    const response = await fetch(auth.url + '/mcp', {
      method:'POST', redirect:'error', signal:AbortSignal.timeout(8000),
      headers:{'content-type':'application/json', authorization:'Bearer ' + auth.token},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'history',arguments:input}}),
    });
    if ([401,403].includes(response.status)) return fail('denied');
    if (!response.ok) return fail('offline');
    const size = Number(response.headers.get('content-length'));
    if (!(size > 0 && size <= 32768)) return fail('incompatible');
    const rpc = await response.json() as {id?:unknown;result?:{content?:{text?:unknown}[];_meta?:{exit?:unknown}}};
    const text = rpc.result?.content?.[0]?.text;
    const exit = rpc.result?._meta?.exit;
    if (rpc.id !== 1 || typeof text !== 'string' || /[\p{Cc}]/u.test(text.replaceAll('\n','')) ||
        typeof exit !== 'number' || ![0,2,3,4,5].includes(exit) || json && JSON.parse(text)?.v !== 1) return fail('incompatible');
    console.log(text);
    return exit;
  } catch { return fail('offline'); }
}
