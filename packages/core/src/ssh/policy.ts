// 服务器上的命令分三类：只看（直接执行）、会改东西（按权限问用户）、红线（任何权限下都要用户输入服务器名）。
// 判断全靠这里的规则，不靠模型自觉：只看的清单很窄，拿不准的一律算「会改东西」。
// 另外：输出里的密码、密钥先打码再给模型看；私钥和系统密码文件不让读。
import { splitArgs } from '../workspace/command.ts';

export type ServerCommandClass =
  | { kind: 'read' }
  | { kind: 'write' }
  /** why：一句大白话，为什么是红线 */
  | { kind: 'redline'; why: string }
  /** 碰了私钥、系统密码文件：哪一档都不执行 */
  | { kind: 'blocked'; why: string };

export function classifyServerCommand(command: string): ServerCommandClass {
  const cmd = command.trim();
  if (!cmd) return { kind: 'write' };
  const red = redline(cmd);
  if (red) return { kind: 'redline', why: red };
  if (isReadOnly(cmd)) {
    const secret = sensitivePath(cmd);
    if (secret) return { kind: 'blocked', why: secret };
    // 通配符可能展开成私钥、密码文件（cat /etc/sha*）：不算只看，要问
    if (GLOB_NEAR_SECRETS.test(cmd)) return { kind: 'write' };
    return { kind: 'read' };
  }
  return { kind: 'write' };
}

// ---------- 私钥和系统密码文件 ----------

const SENSITIVE: [RegExp, string][] = [
  [/\/etc\/g?shadow\b|\/etc\/(security\/)?opasswd\b/, '系统的密码文件'],
  [/(^|[\s'"/=])id_(rsa|dsa|ecdsa|ed25519)(_sk)?(?!\.pub)\b|\.ssh\/[\w.-]*_key\b|ssh_host_\w+_key(?!\.pub)\b/, 'SSH 私钥'],
  [/privkey[\w.-]*\.pem\b|\.key\b(?!\.pub)|\.p12\b|\.pfx\b|\.jks\b|\.keystore\b/, '证书私钥'],
  [/\.(aws|azure|kube|gnupg|docker)\/|\.git-credentials\b|\.netrc\b|\.pgpass\b|\.my\.cnf\b/, '存登录凭据的文件'],
];

/** 在 /etc、.ssh、/root 这类地方用了通配符 */
const GLOB_NEAR_SECRETS = /(\/etc\/|\.ssh|\/root\b|\.aws|\.kube|\.gnupg|private|letsencrypt|\/ssl\/)[^\s;|&]*[*?[]|[*?[][^\s;|&]*(\.ssh|shadow|\.key|\.pem|private)/i;

/** 命令里提到了私钥、系统密码文件这类地方：返回是什么 */
export function sensitivePath(text: string): string | null {
  for (const [re, what] of SENSITIVE) if (re.test(text)) return what;
  return null;
}

// ---------- 打码 ----------

export const MASK = '••••••（已打码）';
// key(?![a-z])：STRIPE_KEY、APP_KEY、key: 都算，keyboard 不算
const KEYWORD = '(?:pass(?:word|wd|phrase)?|pwd|secret|token|key(?![a-z])|apikey|credentials?|salt|dsn)';
const MASKS: RegExp[] = [
  // 私钥整块
  /-----BEGIN ([A-Z0-9 ]*)PRIVATE KEY-----[\s\S]*?(-----END \1PRIVATE KEY-----|$)/g,
  // 网址里的密码：mysql://user:密码@host
  /(?<=\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@'"]+:)[^\s@/'"]+(?=@)/gi,
  // 常见格式的 Key 和 Token
  /\b(?:sk|rk|pk)-(?:live-|test-|proj-|ant-)?[A-Za-z0-9_-]{16,}\b/g,
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}\b|\bwhsec_[A-Za-z0-9]{16,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b|\bglpat-[A-Za-z0-9_-]{16,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  // 密码哈希（/etc/shadow 那种）
  /\$(?:1|2[aby]?|5|6|y|argon2(?:id|i|d)?)\$[^\s:'"]{8,}/g,
];
/** 名字像密码的配置项：PASSWORD=…、"api_key": "…"、token: … */
const ASSIGN = new RegExp(`(\\b[\\w.-]*${KEYWORD}[\\w.-]*["']?\\s*[:=]\\s*)(["']?)([^\\s"',;#}]{3,})`, 'gi');

/** 把输出里的密码、密钥、Token 换成「••••••（已打码）」；count 是打了几处 */
export function maskSecrets(text: string): { text: string; count: number } {
  let count = 0;
  let out = text;
  for (const re of MASKS) {
    out = out.replace(re, (m: string, ...g: unknown[]) => {
      count++;
      if (m.startsWith('-----BEGIN')) return `-----BEGIN ${g[0] as string}PRIVATE KEY-----\n${MASK}\n-----END ${g[0] as string}PRIVATE KEY-----`;
      return MASK;
    });
  }
  out = out.replace(ASSIGN, (m, head: string, q: string, value: string) => {
    // 已经打过码的、只是开关（yes / no / true）的不算
    if (value.startsWith('••') || /^(yes|no|true|false|on|off|none|null|\*+|required|optional|prohibit-password|without-password)$/i.test(value)) return m;
    count++;
    return `${head}${q}${MASK}`;
  });
  return { text: out, count };
}

// ---------- 只看的命令 ----------

/** 一段管道里的一条命令：参数（引号已去掉） */
type Segment = string[];

/**
 * 把命令拆成用 | && || ; 换行 连起来的几段。只认最简单的写法：
 * 有命令替换 $( ) 和反引号、子 shell、后台 &、写文件的重定向、here-doc 的，返回 null（不算只看）。
 * 允许的重定向只有丢掉输出：2>&1、>/dev/null、2>/dev/null、&>/dev/null。
 */
function segments(cmd: string): Segment[] | null {
  const out: Segment[] = [];
  let args: string[] = [];
  let cur = '';
  let any = false;
  let quote: '"' | "'" | null = null;
  const word = () => {
    if (cur || any) args.push(cur);
    cur = '';
    any = false;
  };
  const end = () => {
    word();
    if (args.length) out.push(args);
    args = [];
  };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    const next = cmd[i + 1];
    if (quote === "'") {
      if (c === "'") quote = null;
      else cur += c;
      continue;
    }
    if (c === '`') return null;
    if (c === '$' && next === '(') return null;
    if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === '\\' && next !== undefined) { cur += next; i++; }
      else cur += c;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; any = true; continue; }
    if (c === '\\') {
      if (next === undefined) return null;
      if (next !== '\n') cur += next;
      i++;
      continue;
    }
    if (/\s/.test(c) && c !== '\n') { word(); continue; }
    if (c === '\n' || c === ';') { end(); continue; }
    if (c === '|') { end(); if (next === '|') i++; continue; }
    if (c === '&') {
      if (next === '&') { end(); i++; continue; }
      // &>/dev/null
      if (next === '>') {
        word();
        const m = /^&>>?\s*\/dev\/null(?=$|[\s;|&)}])/.exec(cmd.slice(i));
        if (!m) return null;
        i += m[0].length - 1;
        continue;
      }
      return null; // 放到后台
    }
    if (c === '>' || c === '<') {
      if (c === '<') return null;
      // 前面紧挨着的数字是文件描述符：2>&1、2>/dev/null
      if (cur && !/^\d$/.test(cur)) return null;
      const m = /^>>?\s*(&[12](?=$|[\s;|&)}])|\/dev\/null(?=$|[\s;|&)}]))/.exec(cmd.slice(i));
      if (!m) return null;
      cur = '';
      any = false;
      i += m[0].length - 1;
      continue;
    }
    // ( … ) 和 { …; } 只是把几条命令括在一起，里面每一条照样检查
    if (c === '(' || c === ')' || ((c === '{' || c === '}') && !cur)) { end(); continue; }
    cur += c;
  }
  if (quote) return null;
  end();
  return out;
}

const READ_PROGS = new Set([
  'ls', 'll', 'pwd', 'cat', 'tac', 'head', 'wc', 'grep', 'egrep', 'fgrep', 'zgrep', 'zcat', 'rg', 'tree', 'file', 'stat', 'du', 'df',
  'free', 'uptime', 'w', 'who', 'whoami', 'id', 'groups', 'uname', 'arch', 'nproc', 'ps', 'pgrep', 'pstree', 'vmstat', 'iostat', 'mpstat',
  'pidstat', 'sar', 'lsof', 'ss', 'netstat', 'ifconfig', 'route', 'arp', 'dig', 'nslookup', 'host', 'traceroute', 'tracepath', 'mtr',
  'getent', 'last', 'lastb', 'lastlog', 'lsblk', 'blkid', 'findmnt', 'lscpu', 'lsmem', 'lspci', 'lsusb', 'lsmod', 'sensors', 'env', 'printenv',
  'locale', 'which', 'whereis', 'type', 'readlink', 'realpath', 'basename', 'dirname', 'uniq', 'cut', 'tr', 'column', 'nl', 'diff', 'cmp',
  'comm', 'xxd', 'hexdump', 'od', 'strings', 'md5sum', 'sha1sum', 'sha256sum', 'sha512sum', 'cksum', 'base64', 'jq', 'echo', 'printf',
  'true', 'false', 'test', '[', 'sleep', 'seq', 'expr', 'lsb_release', 'ulimit', 'getconf', 'numfmt', 'fold', 'fmt', 'rev', 'shuf', 'look',
  'ping', 'mount', 'swapon', 'timedatectl', 'hostnamectl', 'localectl', 'loginctl', 'dmesg', 'top', 'iotop', 'nethogs', 'iftop', 'tail', 'sort',
  'find', 'tar', 'unzip', 'zipinfo', 'gzip', 'sed', 'awk', 'curl', 'systemctl', 'service', 'journalctl', 'docker', 'podman', 'kubectl', 'pm2',
  'nginx', 'apachectl', 'apache2ctl', 'httpd', 'php', 'node', 'python', 'python3', 'java', 'go', 'ruby', 'openssl', 'certbot', 'crontab',
  'apt', 'apt-cache', 'dpkg', 'dpkg-query', 'rpm', 'yum', 'dnf', 'snap', 'git', 'ip', 'sysctl', 'date', 'hostname', 'supervisorctl', 'redis-server',
  'mysql', 'mysqld', 'psql', 'postgres', 'mongod', 'npm', 'pip', 'pip3', 'composer', 'nvidia-smi', 'yq', 'ufw', 'iptables', 'ip6tables', 'nft',
  'firewall-cmd', 'fail2ban-client', 'certbot', 'locate', 'needrestart', 'cloud-init', 'virt-what', 'systemd-detect-virt', 'systemd-analyze',
]);

/** iptables 只是列出规则 / 会改规则 */
const IPT_LIST = /^-(L|S)$|^-[a-zA-Z]*L[a-zA-Z]*$|^--list(-rules)?$/;
const IPT_CHANGE = /^-(A|D|I|R|F|X|P|N|E|Z)$|^--(append|delete|insert|replace|flush|delete-chain|policy|new-chain|rename-chain|zero)$/;
const VERSION_ARGS = /^(-v|-V|--version|version|-version)$/;
const has = (args: string[], re: RegExp) => args.some((a) => re.test(a));
/** 第一个不是选项的参数（子命令） */
const sub = (args: string[]) => args.find((a) => !a.startsWith('-'));

/** 去掉 sudo、timeout 这类只是「怎么跑」的前缀；sudo -u / -s / -i 这类会换身份进 shell 的不算 */
function unwrap(args: string[]): string[] | null {
  let a = args;
  for (;;) {
    const p = a[0];
    if (p === 'sudo') {
      let i = 1;
      while (a[i]?.startsWith('-')) {
        if (a[i] === '--') { i++; break; }
        if (!/^-n$/.test(a[i])) return null;
        i++;
      }
      a = a.slice(i);
    } else if (p === 'timeout') {
      let i = 1;
      while (a[i]?.startsWith('-')) i++;
      if (!/^\d+(\.\d+)?[smhd]?$/.test(a[i] ?? '')) return null;
      a = a.slice(i + 1);
    } else if (p === 'command' && a[1] === '-v') {
      return ['which', ...a.slice(2)];
    } else if (p === 'nice' || p === 'ionice' || p === 'command' || p === 'builtin' || p === 'time') {
      a = a.slice(1);
      while (a[0]?.startsWith('-')) a = a.slice(a[0] === '-n' ? 2 : 1);
    } else return a;
    if (!a.length) return null;
  }
}

function readOnlySegment(seg: Segment): boolean {
  // 前面带环境变量（LD_PRELOAD=… ls）能让任何程序干别的事
  if (/^[A-Za-z_]\w*=/.test(seg[0] ?? '')) return false;
  const args = unwrap(seg);
  if (!args?.length) return false;
  let prog = args[0];
  if (prog.includes('/')) {
    if (!/^\/(usr\/)?(s?bin)\/[\w.+-]+$/.test(prog)) return false;
    prog = prog.split('/').pop()!;
  }
  const rest = args.slice(1);
  if (!READ_PROGS.has(prog)) return false;
  if (rest.length === 1 && VERSION_ARGS.test(rest[0])) return true;
  const s = sub(rest);
  switch (prog) {
    case 'tail': return !has(rest, /^(-f|-F|--follow.*|--retry)$|^-\w*[fF]/);
    case 'sort': return !has(rest, /^(-o|--output)/);
    case 'find': return !has(rest, /^-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/);
    case 'tar': return (/^-?[tvzjJfa]*t[tvzjJfa]*$/.test(rest[0] ?? '') || has(rest, /^(--list|-t)$/)) && !has(rest, /^-\w*[cxruA]|^--(create|extract|get|append|update|delete|to-command|checkpoint-action|use-compress-program)/);
    case 'unzip': return has(rest, /^-(l|v|Z|t)$/);
    case 'gzip': return has(rest, /^-(l|t)$/) && rest.every((a) => !/^-\w*[dcfk]/.test(a) || /^-(l|t)$/.test(a));
    case 'sed':
      // 只认按行号或匹配打印：sed -n '10,20p'、sed -n '/error/p'
      return rest[0] === '-n' && rest.length >= 2 && /^(\d+|\$)(,(\d+|\$))?p$|^\/[^/]*\/(,\/[^/]*\/)?p$/.test(rest[1]);
    case 'awk': {
      const prog = rest.find((a) => !a.startsWith('-')) ?? '';
      return !has(rest, /^-f|^--file|^-i|^--include|^-E/) && !/system|getline|>|\||close\(|fflush|ENVIRON|printf?\s*\(?[^;}]*>/.test(prog);
    }
    case 'curl':
      return !has(rest, /^(-o|-O|--output|--remote-name.*|-d|--data.*|-F|--form.*|-T|--upload-file|--json|-K|--config|-c|--cookie-jar|-D|--dump-header|--create-dirs)$|^-\w*[oOdFTKcD]/) &&
        !rest.some((a, k) => /^(-X|--request)$/.test(a) && !/^(GET|HEAD)$/i.test(rest[k + 1] ?? ''));
    case 'date': return !has(rest, /^(-s|--set)/) && !rest.some((a) => /^\d{4,}/.test(a));
    case 'hostname': return rest.every((a) => a.startsWith('-') && !/^-(F|-file|b|-boot)$/.test(a));
    case 'dmesg': return !has(rest, /^(-c|-C|--clear|--read-clear|-n|--console-level|-D|-E)$/);
    case 'top': return has(rest, /^-\w*b/);
    case 'ping': return has(rest, /^-c$|^-c\d+$/);
    case 'mount': return rest.every((a, k) => a === '-l' || a === '-t' || rest[k - 1] === '-t');
    case 'swapon': return rest.every((a) => /^(-s|--show|--summary)$/.test(a));
    case 'timedatectl': case 'hostnamectl': case 'localectl': return !s || s === 'status' || s === 'show' || s === 'list-timezones';
    case 'loginctl': return !s || /^(list-|show-|session-status|user-status|seat-status)/.test(s);
    case 'sysctl': return !rest.some((a) => /^-w$|^--write$|=/.test(a)) && !has(rest, /^-p|^--load|^--system/);
    case 'ip': return !has(rest, /^(add|del|delete|change|replace|set|flush|append|prepend|exec|save|restore|monitor|netns)$/);
    case 'route': case 'arp': return !has(rest, /^(add|del|-d|-s|-f)$/);
    case 'ifconfig': return rest.length <= 2 && !has(rest, /^(up|down|add|del|inet|netmask|mtu|hw)$/);
    case 'systemctl': {
      const verb = s ?? 'list-units';
      return /^(status|is-active|is-enabled|is-failed|is-system-running|list-units|list-unit-files|list-timers|list-sockets|list-dependencies|list-jobs|list-machines|show|cat|get-default|help)$/.test(verb);
    }
    case 'service': return rest.length === 2 && rest[1] === 'status' || has(rest, /^--status-all$/);
    case 'supervisorctl': return /^(status|avail|pid|tail|version|help)$/.test(s ?? 'status') && !has(rest, /^-f$/);
    case 'journalctl': return !has(rest, /^(-f|--follow|--vacuum.*|--rotate|--flush|--sync|--relinquish-var|--smart-relinquish-var|--setup-keys|--update-catalog)$|^-\w*f/);
    case 'docker': case 'podman': {
      if (!s) return false;
      if (s === 'compose' || s === 'container' || s === 'image' || s === 'network' || s === 'volume' || s === 'system') {
        const s2 = sub(rest.slice(rest.indexOf(s) + 1)) ?? '';
        if (s === 'system') return s2 === 'df' || s2 === 'info';
        return /^(ps|ls|list|logs|top|inspect|images|config|port|version)$/.test(s2) && !has(rest, /^(-f|--follow)$/);
      }
      if (/^(ps|images|inspect|top|port|version|info|history|diff|search)$/.test(s)) return true;
      if (s === 'logs') return !has(rest, /^(-f|--follow)$|^-\w*f/);
      if (s === 'stats') return has(rest, /^--no-stream$/);
      return false;
    }
    case 'kubectl':
      if (!s || !/^(get|describe|logs|top|version|cluster-info|api-resources|api-versions|explain|events)$/.test(s)) return false;
      return !has(rest, /^(-f|--follow|-w|--watch.*)$/);
    case 'pm2': return /^(list|ls|status|l|show|describe|info|jlist|prettylist|env|ping|report)$/.test(s ?? '') || (s === 'logs' && has(rest, /^--nostream$/));
    case 'nginx': return rest.length > 0 && rest.every((a) => /^-(t|T|v|V|q|tq|qt)$/.test(a) || a === '-c' || /\.conf$/.test(a));
    case 'apachectl': case 'apache2ctl': case 'httpd': return rest.length > 0 && rest.every((a) => /^(-t|-S|-M|-v|-V|-l|-L|configtest|-D|DUMP_\w+)$/.test(a));
    case 'php': return rest.length > 0 && rest.every((a) => /^(-v|-m|-i|--ini|--version)$/.test(a));
    case 'node': case 'python': case 'python3': case 'java': case 'ruby': case 'redis-server': case 'mysqld': case 'postgres': case 'mongod': case 'mysql': case 'psql':
      return false; // 只有上面的「程序 --version」算只看
    case 'go': return s === 'version' || s === 'env';
    case 'npm': case 'pip': case 'pip3': case 'composer':
      return /^(list|ls|show|freeze|outdated|view|info)$/.test(s ?? '') && !has(rest, /^(-o|--output|--prefix|--target)/);
    case 'openssl': return /^(x509|s_client|version|verify|crl|ciphers|req)$/.test(s ?? '') && (s !== 'req' || has(rest, /^-noout$/)) && !has(rest, /^(-out|-keyout|-new|-newkey)$/);
    case 'certbot': return s === 'certificates' || s === 'plugins' || s === '--version';
    case 'crontab': return rest.length === 1 && rest[0] === '-l' || rest.length === 3 && rest[0] === '-l' && rest[1] === '-u' || rest[0] === '-u' && rest[2] === '-l';
    case 'apt': return s === 'list' || s === 'show' || s === 'search' || s === 'policy';
    case 'apt-cache': return /^(policy|show|search|depends|rdepends|madison|showpkg|stats)$/.test(s ?? '');
    case 'dpkg': return has(rest, /^(-l|-L|-s|-S|-p|--list|--listfiles|--status|--search|--print-architecture|--get-selections)$/) && !has(rest, /^(-i|-r|-P|--install|--remove|--purge|--configure|--set-selections)$/);
    case 'dpkg-query': return true;
    case 'rpm': return has(rest, /^-q\w*$|^--query$/) && !has(rest, /^-(i|U|F|e)\w*$|^--(install|upgrade|freshen|erase|import|rebuilddb|initdb)$/);
    case 'yum': case 'dnf': return /^(list|info|search|provides|repolist|check-update|history)$/.test(s ?? '') && !(s === 'history' && has(rest, /^(undo|redo|rollback)$/));
    case 'snap': return /^(list|info|find|version|services|changes)$/.test(s ?? '');
    case 'git': return !!s && /^(status|log|diff|show|branch|remote|tag|rev-parse|describe|ls-files|blame|shortlog|config)$/.test(s) &&
      !(s === 'config' && !has(rest, /^(--get|--get-all|--list|-l|--get-regexp)$/)) &&
      !(s === 'branch' && has(rest, /^(-d|-D|-m|-M|-c|-C|--delete|--move|--copy|--set-upstream-to|-u|--unset-upstream|--edit-description|-f|--force)$/)) &&
      !(s === 'remote' && has(rest, /^(add|remove|rm|rename|set-url|set-head|prune|update)$/)) &&
      !(s === 'tag' && rest.some((a) => !a.startsWith('-') && a !== 'tag') && !has(rest, /^(-l|--list|-n\d*)$/)) &&
      !has(rest, /^--(output|ext-diff)/);
    case 'yq': return !has(rest, /^(-i|--inplace)/);
    case 'ufw': return s === 'status' || s === 'app' && rest.includes('list') || s === 'show';
    case 'iptables': case 'ip6tables': return has(rest, IPT_LIST) && !has(rest, IPT_CHANGE);
    case 'nft': return s === 'list';
    case 'firewall-cmd': return rest.length > 0 && rest.every((a) => /^--(list-\w+|state|get-\w+|query-\w+|info-\w+|zone=[\w-]+|permanent)$/.test(a));
    case 'fail2ban-client': return s === 'status' || s === 'ping' || s === 'version' || s === 'get';
    case 'needrestart': return has(rest, /^-b$/);
    case 'cloud-init': return s === 'status' || s === 'query' || s === 'version';
    case 'systemd-analyze': return !s || /^(blame|time|critical-chain|security|verify|calendar|timespan)$/.test(s);
    case 'echo': case 'printf': return true;
    default: return true;
  }
}

/** 整条命令都只是看：每一段都在只看的清单里，没有写文件的重定向、命令替换、后台运行 */
export function isReadOnly(command: string): boolean {
  const segs = segments(command.trim());
  return !!segs?.length && segs.every(readOnlySegment);
}

// ---------- 红线 ----------

/** 粗略拆词，同时记下每个词是不是一条命令的开头（; && | ( ` $( 之后）。引号里的整体算一个词 */
function words(cmd: string): { word: string; head: boolean }[] {
  const out: { word: string; head: boolean }[] = [];
  let cur = '';
  let quote: string | null = null;
  let head = true;
  const push = () => {
    if (cur) { out.push({ word: cur, head }); head = false; }
    cur = '';
  };
  for (const c of cmd) {
    if (quote) {
      if (c === quote) quote = null;
      else cur += c;
    } else if (c === '"' || c === "'") quote = c;
    else if (/[;&|\n\r(`{}]/.test(c)) { push(); head = true; }
    else if (/\s/.test(c) || c === ')') push();
    else cur += c;
  }
  push();
  return out;
}

const WRAP = new Set(['sudo', 'doas', 'env', 'nohup', 'time', 'command', 'exec', 'nice', 'ionice', 'xargs', 'timeout', 'stdbuf', 'builtin', 'chroot', 'setsid', 'unbuffer', 'watch']);
/** 顶层目录或整个系统：/、/etc、/var、/home、~ 之类 */
const TOP = /^(\/+|~\/?|\/\*|\/[^/\s]+\/?\*?|\$HOME\/?|\.\.?\/?|\*)$/;

const DB_DANGER = /\bdrop\s+(database|schema|table|user|role)\b|\btruncate\s+(table\s+)?\w|\bdelete\s+from\s+[\w."`]+\s*(;|$|"|')|\bdropdb\b|\bdropuser\b|\bflushall\b|\bflushdb\b|\.drop(Database)?\(\s*\)|db\.dropDatabase|\bmysqladmin\b[^\n]*\bdrop\b/i;

/**
 * 红线：返回为什么（一句大白话）；不是红线返回 null。
 * 规则宁可多拦：红线只是多一步输入服务器名，漏掉的代价大得多。
 */
export function redline(command: string): string | null {
  const cmd = command.trim();
  if (/(curl|wget|fetch)\b[^\n|;]*\|\s*(sudo\s+(-\S+\s+)*)?(ba|z|da|k|fi)?sh\b|\b(ba|z|da)?sh\s+<\(\s*(curl|wget)|\b(ba|z|da)?sh\s+-c\s+["']?\$\(\s*(curl|wget)/.test(cmd)) return '会从网上下载一段程序直接运行';
  if (/\|\s*(sudo\s+(-\S+\s+)*)?(ba|z|da|k)?sh\b(?!\S)|\|\s*(sudo\s+)?(python3?|perl|ruby|node|php)\s*(-\s*)?($|[;&|])|\beval\b/.test(cmd)) return '会把一段文字当命令执行，看不出到底会做什么';
  if (/:\s*\(\s*\)\s*\{/.test(cmd)) return '会让服务器卡死';
  if (/>\s*\/dev\/(sd|nvme|vd|xvd|hd|mmcblk|disk)/.test(cmd)) return '会直接写磁盘，数据会全部丢失';
  if (DB_DANGER.test(cmd)) return '会删除数据库或里面的数据';
  if (/(>|\btee\b|\bsed\s+-i|\bcp\b|\bmv\b|\bln\b|\bchmod\b|\bchown\b|\brm\b|\bnano\b|\bvi\b|\bvim\b|\btruncate\b)[^\n;|&]*(\/etc\/ssh\/|sshd_config|authorized_keys)/.test(cmd)) return '会改 SSH 登录设置，改错了就连不上服务器';
  if (/(>|\btee\b|\bsed\s+-i|\bcp\b|\bmv\b|\bln\b|\brm\b|\bnano\b|\bvi\b|\bvim\b|\btruncate\b)[^\n;|&]*\/etc\/(passwd|shadow|group|gshadow|sudoers)/.test(cmd)) return '会改账号、密码或管理员权限';
  const ws = words(cmd);
  for (let i = 0; i < ws.length; i++) {
    if (!ws[i].head) continue;
    let j = i;
    let prog = '';
    while (j < ws.length) {
      const w = ws[j].word;
      const name = w.split('/').pop()!.toLowerCase();
      if (/^[A-Za-z_]\w*=/.test(w) || WRAP.has(name) || (j > i && w.startsWith('-')) || (j > i && ws[j - 1].word === 'timeout' && /^\d/.test(w))) { j++; continue; }
      prog = name;
      break;
    }
    if (!prog) continue;
    const rest: string[] = [];
    for (let k = j + 1; k < ws.length && !ws[k].head; k++) rest.push(ws[k].word);
    const why = redlineProg(prog, rest);
    if (why) return why;
  }
  return null;
}

function redlineProg(prog: string, rest: string[]): string | null {
  const flag = (re: RegExp) => rest.some((a) => re.test(a));
  const s = sub(rest);
  // sh -c "…"、su -c "…"：里面那条也要看
  if (/^(ba|z|da|k)?sh$|^su$/.test(prog)) {
    const k = rest.indexOf('-c');
    if (k >= 0 && rest[k + 1]) return redline(rest[k + 1]);
    if (prog === 'su') return null;
    return null;
  }
  if (prog === 'ssh') return null;
  if (/^(mkfs|mke2fs|newfs|mkdosfs|mkntfs)(\.|$)/.test(prog)) return '会格式化磁盘，上面的数据全部丢失';
  switch (prog) {
    case 'rm': case 'unlink': case 'rmdir':
      if (prog === 'rm' && flag(/^-\w*[rR]|^--recursive$/)) return '会删除整个文件夹，删了找不回来';
      if (rest.some((a) => !a.startsWith('-') && (TOP.test(a) || a.includes('*')))) return '会删除大量文件，删了找不回来';
      return null;
    case 'shred': case 'wipefs': case 'mkswap': case 'fdisk': case 'sfdisk': case 'gdisk': case 'sgdisk': case 'parted': case 'cfdisk':
    case 'lvremove': case 'vgremove': case 'pvremove': case 'mdadm': case 'cryptsetup': case 'blkdiscard':
      return '会动磁盘，数据可能全部丢失';
    case 'dd': return flag(/^of=/) ? '会直接写磁盘或文件，数据可能全部丢失' : null;
    case 'zpool': case 'zfs': return s === 'destroy' ? '会删除整个存储池，数据全部丢失' : null;
    case 'shutdown': case 'reboot': case 'halt': case 'poweroff': case 'kexec': return '会关机或重启服务器，网站和服务会中断';
    case 'init': case 'telinit': return flag(/^[06sS1]$/) ? '会关机或重启服务器，网站和服务会中断' : null;
    case 'systemctl':
      if (/^(reboot|poweroff|halt|kexec|rescue|emergency|isolate|soft-reboot|default)$/.test(s ?? '')) return '会关机、重启或切换服务器的运行状态';
      if (/^(stop|restart|disable|mask|kill|reload|try-restart|reload-or-restart|edit)$/.test(s ?? '') && flag(/^(ssh|sshd|openssh-server)(\.service|\.socket)?$/)) return '会动 SSH 服务，弄不好就连不上服务器';
      if (/^(stop|disable|mask|kill)$/.test(s ?? '') && flag(/^(networking|network|NetworkManager|systemd-networkd|firewalld|ufw)(\.service)?$/)) return '会停掉网络或防火墙服务，可能连不上服务器';
      return null;
    case 'service':
      if (/^(ssh|sshd)$/.test(rest[0] ?? '') && /^(stop|restart|reload)$/.test(rest[1] ?? '')) return '会动 SSH 服务，弄不好就连不上服务器';
      if (/^(networking|network)$/.test(rest[0] ?? '') && /^(stop|restart)$/.test(rest[1] ?? '')) return '会重启网络，可能连不上服务器';
      return null;
    case 'iptables': case 'ip6tables': case 'iptables-restore': case 'ip6tables-restore': case 'iptables-legacy': case 'ebtables': case 'arptables':
      return prog.startsWith('ip') && !prog.includes('restore') && flag(IPT_LIST) && !flag(IPT_CHANGE) ? null : '会改防火墙，改错了可能连不上服务器';
    case 'nft': return s === 'list' ? null : '会改防火墙，改错了可能连不上服务器';
    case 'ufw': return /^(status|show|app)$/.test(s ?? 'status') ? null : '会改防火墙，改错了可能连不上服务器';
    case 'firewall-cmd': return rest.every((a) => /^--(list-\w+|state|get-\w+|query-\w+|info-\w+|zone=[\w-]+)$/.test(a)) ? null : '会改防火墙，改错了可能连不上服务器';
    case 'ip': return flag(/^(flush|del|delete)$/) || (flag(/^link$/) && flag(/^down$/)) ? '会改网络设置，可能连不上服务器' : null;
    case 'ifconfig': case 'ifdown': case 'nmcli': return prog === 'ifdown' || flag(/^down$/) || (prog === 'nmcli' && flag(/^(down|delete|disconnect|off)$/)) ? '会断开网络，可能连不上服务器' : null;
    case 'passwd': case 'chpasswd': case 'useradd': case 'userdel': case 'usermod': case 'adduser': case 'deluser': case 'groupdel': case 'gpasswd':
    case 'visudo': case 'chage': case 'newusers': case 'vipw': case 'pwck':
      return '会改账号、密码或管理员权限';
    case 'chmod': case 'chown': case 'chgrp': case 'setfacl':
      if (flag(/^-\w*R|^--recursive$/)) return '会批量改文件权限，可能让网站或系统用不了';
      if (rest.some((a) => !a.startsWith('-') && /^\/+(etc|usr|bin|sbin|lib|var|boot|root|home)?\/?$/.test(a))) return '会改系统目录的权限';
      return null;
    case 'mv':
      return rest.some((a) => !a.startsWith('-') && TOP.test(a) && a !== '.' && a !== './') ? '会移动系统目录，服务器可能起不来' : null;
    case 'find': return flag(/^-delete$/) || (flag(/^-(exec|execdir|ok)$/) && flag(/^(rm|shred|unlink)$/)) ? '会批量删除文件，删了找不回来' : null;
    case 'crontab': return flag(/^-r$/) ? '会清空全部定时任务' : null;
    case 'kill': return flag(/^-1$/) || (flag(/^-(9|KILL|SIGKILL)$/) && flag(/^1$/)) ? '会结束服务器上所有程序' : null;
    case 'killall5': case 'pkill': return prog === 'killall5' || flag(/^-u$/) && !flag(/^-0$/) ? '会结束一大批程序' : null;
    case 'docker': case 'podman':
      if (s === 'system' && flag(/^prune$/)) return '会清掉没在用的容器、镜像和数据';
      if (s === 'volume' && flag(/^(rm|prune|remove)$/)) return '会删除容器里存的数据';
      if (s === 'compose' && flag(/^down$/) && flag(/^(-v|--volumes)$/)) return '会删除容器和里面存的数据';
      if ((s === 'rm' || (s === 'container' && flag(/^rm$/))) && flag(/^(-v|--volumes|-fv|-vf)$/)) return '会删除容器和里面存的数据';
      return null;
    case 'kubectl': return /^(delete|drain|cordon|replace|scale)$/.test(s ?? '') && (s !== 'scale' || flag(/^--replicas=0$/)) ? '会删除或停掉线上的服务' : null;
    case 'apt': case 'apt-get': case 'yum': case 'dnf': case 'zypper':
      return flag(/^(remove|purge|autoremove|erase|dist-upgrade|full-upgrade|distro-sync)$/) && (flag(/^(openssh-server|ssh|sudo|systemd|libc6|glibc|kernel.*|linux-image.*|python3|apt|dpkg|yum|dnf|bash|coreutils)$/) || flag(/^(dist-upgrade|full-upgrade|distro-sync)$/))
        ? '会卸载或大升级系统核心组件，服务器可能起不来' : null;
    case 'do-release-upgrade': return '会升级整个系统版本，服务器可能起不来';
    case 'git': return s === 'push' && flag(/^(-f|--force|--force-with-lease|--mirror|--delete)$/) ? '会强制覆盖远端仓库的内容' : s === 'clean' && flag(/^-\w*[fdx]/) ? '会删掉没被 git 管的文件' : null;
    case 'certbot': return s === 'delete' || s === 'revoke' ? '会删除或吊销 HTTPS 证书，网站会打不开' : null;
    case 'mysql': case 'psql': case 'mongo': case 'mongosh': case 'redis-cli': case 'sqlite3':
      return rest.some((a) => DB_DANGER.test(a)) ? '会删除数据库或里面的数据' : null;
  }
  return null;
}

/** 「本次对话内不再询问」记住的范围：程序和子命令（sudo 也算进去，sudo 的和不带 sudo 的分开记） */
export function serverCommandPrefix(command: string): string {
  const args = splitArgs(command.trim());
  const sudo = args[0] === 'sudo' ? 'sudo ' : '';
  const a = sudo ? args.slice(1).filter((x, i) => i > 0 || !x.startsWith('-')) : args;
  const first = a[0] ?? '';
  const second = a[1];
  return `${sudo}${second && /^[a-z][\w:-]*$/i.test(second) ? `${first} ${second}` : first}`;
}
