// 浏览器安全校验与无障碍树（Accessibility Tree）精简格式化。
// 给模型的是带 [e1] 引用的精简结构树，既能精准定位按钮/输入框，又大幅节省上下文 token。
import { isIP } from 'node:net';
import { isPrivateAddress, urlPayload } from '../web/web.ts';

export type CdpAxValue = { type?: string; value?: unknown };
export type CdpAxProperty = { name: string; value?: CdpAxValue };
export type CdpAxNode = {
  nodeId: string;
  ignored?: boolean;
  role?: CdpAxValue;
  name?: CdpAxValue;
  value?: CdpAxValue;
  description?: CdpAxValue;
  properties?: CdpAxProperty[];
  childIds?: string[];
  backendDOMNodeId?: number;
};

export type AxRef = {
  ref: string;
  backendDOMNodeId: number;
  role: string;
  name: string;
  value?: string;
};

const INTERACTIVE_ROLES = new Set([
  'button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio',
  'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'switch', 'slider',
  'option', 'spinbutton', 'listbox', 'treeitem',
]);

const STRUCTURAL_ROLES = new Set([
  'heading', 'navigation', 'main', 'region', 'dialog', 'alertdialog', 'alert',
  'table', 'row', 'cell', 'columnheader', 'rowheader', 'list', 'listitem',
  'article', 'form', 'banner', 'contentinfo', 'complementary', 'img', 'status',
  'tabpanel', 'tablist', 'toolbar', 'menu',
]);

const SKIP_SUBTREE_ROLES = new Set(['InlineTextBox']);

function strVal(v?: CdpAxValue): string {
  if (!v || v.value === undefined || v.value === null) return '';
  return String(v.value).replace(/\s+/g, ' ').trim();
}

function propVal(node: CdpAxNode, name: string): unknown {
  return node.properties?.find((p) => p.name === name)?.value?.value;
}

/**
 * 把 CDP Accessibility.getFullAXTree 返回的扁平节点列表压成适合模型读的结构树：
 * - 给可交互节点分配顺序编号 [e1] [e2] …（映射到 backendDOMNodeId）
 * - 去掉无意义的 generic / none 容器包装，保留标题、正文、表单状态和层级缩进
 */
export function formatAxTree(nodes: CdpAxNode[], maxChars = 12_000): { text: string; refs: Map<string, AxRef>; truncated: boolean } {
  const byId = new Map<string, CdpAxNode>();
  for (const n of nodes) byId.set(n.nodeId, n);
  const refs = new Map<string, AxRef>();
  const lines: string[] = [];
  let refSeq = 0;
  let chars = 0;
  let truncated = false;

  const root = nodes[0];
  if (!root) return { text: '（页面为空）', refs, truncated: false };

  const pushLine = (line: string): boolean => {
    if (chars + line.length + 1 > maxChars) {
      truncated = true;
      return false;
    }
    lines.push(line);
    chars += line.length + 1;
    return true;
  };

  const walk = (nodeId: string, depth: number) => {
    if (truncated) return;
    const node = byId.get(nodeId);
    if (!node) return;
    const role = strVal(node.role);
    if (SKIP_SUBTREE_ROLES.has(role)) return;

    const ignored = !!node.ignored;
    const name = strVal(node.name);
    const val = strVal(node.value);
    const interactive = !ignored && INTERACTIVE_ROLES.has(role) && typeof node.backendDOMNodeId === 'number';
    const isText = !ignored && role === 'StaticText' && !!name;
    const isStructural = !ignored && STRUCTURAL_ROLES.has(role) && (!!name || role === 'dialog' || role === 'alert' || role === 'table');

    let nextDepth = depth;
    if (interactive) {
      refSeq++;
      const ref = `e${refSeq}`;
      refs.set(ref, { ref, backendDOMNodeId: node.backendDOMNodeId!, role, name, ...(val ? { value: val } : {}) });
      const flags: string[] = [];
      if (propVal(node, 'checked') === 'true' || propVal(node, 'checked') === true) flags.push('checked');
      if (propVal(node, 'selected') === true) flags.push('selected');
      if (propVal(node, 'expanded') === true) flags.push('expanded');
      if (propVal(node, 'disabled') === true) flags.push('disabled');
      if (propVal(node, 'required') === true) flags.push('required');
      const label = name ? ` "${name.slice(0, 120)}"` : '';
      const valText = val ? ` value="${val.slice(0, 80)}"` : '';
      const flagText = flags.length ? ` [${flags.join(', ')}]` : '';
      if (!pushLine(`${'  '.repeat(Math.min(depth, 8))}[${ref}] ${role}${label}${valText}${flagText}`)) return;
      nextDepth = depth + 1;
    } else if (isStructural) {
      const level = role === 'heading' ? propVal(node, 'level') : undefined;
      const roleTag = level ? `h${level}` : role;
      const label = name ? ` "${name.slice(0, 140)}"` : '';
      if (!pushLine(`${'  '.repeat(Math.min(depth, 8))}${roleTag}${label}`)) return;
      nextDepth = depth + 1;
    } else if (isText) {
      if (!pushLine(`${'  '.repeat(Math.min(depth, 8))}${name.slice(0, 240)}`)) return;
      return;
    }

    // 交互节点已经把自己的名称展示出来了，如果子节点只是重复同一段文字就不再展开噪音
    const children = node.childIds ?? [];
    if (interactive && children.length === 1) {
      const only = byId.get(children[0]);
      if (only && strVal(only.role) === 'StaticText' && strVal(only.name) === name) return;
    }
    for (const cid of children) {
      walk(cid, nextDepth);
      if (truncated) break;
    }
  };

  walk(root.nodeId, 0);
  const text = lines.join('\n') || '（页面没有可读内容）';
  return { text: truncated ? `${text}\n…（页面较长，已截断；可滚动或用 browser_inspect(mode="text") 读正文）` : text, refs, truncated };
}

export type UrlCheck =
  | { ok: true; url: string; host: string; confirmReason?: string }
  | { ok: false; error: string };

const METADATA_HOSTS = new Set(['169.254.169.254', '169.254.170.2', 'metadata.google.internal', 'metadata.goog']);
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/**
 * 浏览器地址安全检查：
 * - 只允许 http / https（禁止 file://、chrome://、javascript:、data: 等）
 * - 云厂商元数据地址（169.254.169.254 等）一律禁止
 * - localhost / 127.0.0.1 允许（方便调试本地网页），但非本机的内网地址和带大段参数的地址需要用户确认
 */
export function checkBrowserUrl(raw: string): UrlCheck {
  const input = raw.trim();
  const normalized = /^https?:\/\//i.test(input) ? input : /^[a-z][a-z0-9+.-]*:/i.test(input) ? input : `https://${input}`;
  let u: URL;
  try {
    u = new URL(normalized);
  } catch {
    return { ok: false, error: `不是合法的网址：${raw}` };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, error: `浏览器只支持打开 http 或 https 网址（不允许 ${u.protocol}）` };
  }
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (METADATA_HOSTS.has(host)) return { ok: false, error: '禁止访问云主机元数据地址' };
  const payload = urlPayload(u.href);
  if (payload) return { ok: true, url: u.href, host: u.host, confirmReason: payload };
  if (!LOCAL_HOSTS.has(host) && isIP(host) && isPrivateAddress(host)) {
    return { ok: true, url: u.href, host: u.host, confirmReason: '这是内网地址，请确认是你主动让 Kaze 访问的' };
  }
  return { ok: true, url: u.href, host: u.host };
}

const SENSITIVE_BUTTON_RE = /(支付|付款|下单|购买|结算|转账|充值|删除|清空|注销|卸载|发布|发表|提交|发送|确认授权|授权|登录|登入|退出登录|\b(pay|checkout|purchase|buy|order|transfer|delete|remove|destroy|publish|post|submit|send|authorize|approve|login|sign\s*in)\b)/i;
const SENSITIVE_INPUT_RE = /(密码|口令|验证码|银行卡|信用卡|cvv|password|passcode|otp|token|secret|api\s*key)/i;

/**
 * 判断一步浏览器交互是不是敏感操作（即使在「替我审批」模式下也要弹窗请用户确认）：
 * - eval 执行任意页面脚本
 * - 在密码 / 验证码 / 密钥类输入框输入内容
 * - 点击支付 / 删除 / 提交 / 发布 / 发送 / 登录 / 授权类按钮
 */
export function isSensitiveBrowserAction(action: string, target?: { role?: string; name?: string; selector?: string }): string | null {
  if (action === 'eval') return '在网页里执行自定义脚本';
  const label = `${target?.name ?? ''} ${target?.selector ?? ''}`.trim();
  if (action === 'type' && SENSITIVE_INPUT_RE.test(label)) return `向敏感输入框（${target?.name || target?.selector}）输入内容`;
  if ((action === 'click' || action === 'press') && label && SENSITIVE_BUTTON_RE.test(label)) {
    return `触发可能产生实际影响的操作「${(target?.name || target?.selector || '').slice(0, 40)}」`;
  }
  return null;
}
