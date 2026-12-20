/** 仓库地址只作推送目标。允许 Markdown 包裹和中英文句末标点。 */
export function gitDestinations(text: string) {
  const remotes = new Set<string>();
  const pages = new Set<string>();
  for (const match of text.matchAll(/(?:https?:\/\/|ssh:\/\/|git@)[^\s，。；）)<>"'\x60\]]+/gi)) {
    const prefix = text.slice(Math.max(0, match.index - 60), match.index);
    // 同一句中可以同时指定代码仓库和验收网页，浏览器的目标不能用作 Git 远端。
    const page = /(?:打开|浏览|访问|验收|验证|测试网页|\b(?:open|visit|browse|verify)\b)[^，。；,;\n]{0,24}$/i.test(prefix)
      && !/(?:推送|推到|上传到|git push|\bpush\b)[^，。；,;\n]{0,15}$/i.test(prefix);
    (page ? pages : remotes).add(match[0].replace(/[,.;]+$/, ''));
  }
  // 即使模型省略 url，用户在原文里给出的本机裸仓库地址也必须参与冲突检查。
  for (const match of text.matchAll(/(?:^|推送到|推到|仓库|[\s，,：<"'“\x60])((?:\/(?!\/)|[A-Za-z]:[\\/])[^\s;|&，。；<>"'”\x60]+?\.git)(?=$|[\s，。；,;>"'”\x60])/gi))
    remotes.add(match[1]);
  for (const match of text.matchAll(/["'“\x60]((?:\/(?!\/)|[A-Za-z]:[\\/])[^"'”\x60\r\n]+\.git)["'”\x60]/gi))
    remotes.add(match[1]);
  return { remotes: [...remotes], pages: [...pages] };
}

// 对话里单独补发本机裸仓库路径，只接受完整绝对路径。相对路径、普通文件和混入指令的文本不匹配。
export const localRepoAddress = /(?:^|\s)(?:\/(?!\/)|[A-Za-z]:[\\/])[^\s;|&]+\.git(?=\s|$)/i;

export function isAddressReply(text: string) {
  if (localRepoAddress.exec(text)?.[0].trim() === text) return true;
  const addresses = gitDestinations(text).remotes;
  if (addresses.length !== 1) return false;
  const rest = text.replace(addresses[0], '').replace(/[\s<>"'\x60，。,.;；]/g, '');
  if (!rest) return /^(?:git@|ssh:\/\/)|\.git$|^https:\/\/(?:github\.com|gitee\.com|(?:gitlab|git|gitea)\.[\w.-]+)\/[^/]+\/[^/]+\/?$/i.test(addresses[0]);
  return /^(?:(?:仓库|远端|远程仓库|repo|remote)(?:地址|链接)?|地址)?(?:是|为|[:：])?$/i.test(rest);
}

const push = /git\s+(?:push|publish)\b|^(?:请|帮我|请帮我)?(?:推送|push\b)(?:一下|上去|到|吧|$)|推送.{0,32}(仓库|代码|分支|git|https?:|已有提交|当前提交)|(?:仓库|代码|分支|项目|git|提交).{0,32}(?:推(?:送|到|上去|一下)|\bpush\b)|\bpush\b.{0,32}(?:branch|repo|code|origin|github|gitlab|commit)|只推(?:送)?(?:已有|当前|\s*HEAD)/i;
const uploadRepo = /上传(?:代码|项目|源码)?(?:到|至|上)?\s*(?:github|gitlab|gitee|git\s*仓库|远程仓库|https?:\/\/[^\s，。]+\.git\b)/i;
const noPush = /(?:不(?:要|用|许)|别|禁止|无需)(?:再|去)?\s*(?:git\s*)?(?:push\b|推送|推到|推上去)|\b(?:do not|don't|never)\s+(?:git\s+)?push\b/i;
const noCommit = /(?:不(?:要|用|许)|别|禁止|无需)(?:再|去)?\s*(?:提交|(?:git\s+)?commit\b|(?:修改|改动|改)(?:代码|文件|工作区))|\b(?:do not|don't|without)\s+(?:git\s+)?commit(?:ting)?\b/gi;
const onlyHead = /只(?:要|需|需要)?\s*(?:推送?|(?:git\s+)?push)\s*(?:已有|当前|现有|已提交|HEAD)|\b(?:only push|push only)\b/i;
const otherWork = /部署|上传|验收|打开|访问|(?:创建|发起|提|开)\s*(?:PR|MR|合并请求)|(?:修改|修复|实现|构建|测试).{0,30}(?:再|并|后|然后)(?:推|\s*push)|(?:and|then) (?:open|deploy|create a PR)|(?:build|fix|test).{0,60}(?:and|then) push/i;

/** 独立的本地提交只收窄可用工具，不据此开放任何新的写权限。 */
export function commitOnly(text: string) {
  return /^(?:请|帮我|请帮我)?\s*(?:git commit\b|提交(?:代码|文件|更改|改动))/i.test(text)
    && !/检查|修改|修复|实现|运行|测试|构建|编译|部署|打开|浏览|登录|服务器|数据库|推送|上传|拉取|创建|生成|然后|接着|\b(?:and|then|run|test|build|push)\b/i.test(text);
}

export function gitIntent(text: string) {
  const requested = push.test(text) || uploadRepo.test(text) || onlyHead.test(text);
  if (!requested) return { requested, standalone: false, headOnly: false, forbidden: false, remaining: text };
  // 路径中的“部署”等字样，以及“不改代理”这类局部要求，不能改变任务类型或锁死已明确要求的推送。
  let remaining = text.replace(uploadRepo, '推送').replace(/(?:https?:\/\/|ssh:\/\/|git@)[^\s，。；]+/gi, ' ')
    .replace(/(?:不要|不用|别|禁止|无需)(?:再|去)?(?:打开|使用|部署|上传|验收|(?:修改|改动?|设置|配置)\s*(?:代理|(?:git\s*)?全局配置|git\s*配置))/gi, '');
  const forbidden = noPush.test(remaining);
  const standalone = !otherWork.test(remaining);
  const withoutCommit = remaining.replace(noCommit, '');
  const headOnly = onlyHead.test(remaining) || withoutCommit !== remaining;
  if (standalone && headOnly) remaining = withoutCommit;
  return { requested, standalone, headOnly, forbidden, remaining };
}
