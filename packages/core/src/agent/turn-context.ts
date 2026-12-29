import { markdownTarget, writingIntent } from './writing.ts';
import { editScope, type EditScope } from './edit-scope.ts';
import type { ProjectTask } from './project-task.ts';
import { noShell as noShellPattern, type Delivery } from './delivery.ts';
import type { PushedBranch } from '../workspace/forge.ts';
import { commitOnly, gitIntent, isAddressReply, gitDestinations, localRepoAddress } from './git-intent.ts';
import { newMetrics, type TurnMetrics } from './metrics.ts';
import { LoopGuard } from './loop-guard.ts';
import { TurnSchedule } from './turn-schedule.ts';
import { splitRefs, splitResources } from './prompt.ts';
import { emptyScope, resourceScope, type ResourceScope, type ResourceSource } from './resource-scope.ts';

export type TurnContext = {
  request: string;
  scope: ResourceScope;
  officeTools: string[];
  attachmentOnly: boolean;
  officialWord?: boolean;
  formatPath?: string;
  /** 仅标记纯寒暄或纯命令咨询（用于跳过无关自动记忆，不再剥夺正常会话工具）。 */
  pureQuestion: boolean;
  /** 用户明确说「不要执行 / 只给我命令，别运行」时才禁止执行工具。 */
  noExecute: boolean;
  /** 用户明确说「不要执行任何命令」时禁止 shell，仍保留文件读写。 */
  noShell: boolean;
  skipMemory: boolean;
  /** 本机工具和数据库的只读限制。 */
  readOnly: boolean;
  /** 服务器的额外限制只来自只读任务或独立审核核实的用户指令，不从查询措辞推断。 */
  serverReadOnly: boolean;
  /** 仅用于 SQL、Redis 和 Kafka 连接的查询保护，不参与服务器审批。 */
  databaseReadOnly: boolean;
  browser: boolean;
  computer: boolean;
  gitPush: boolean;
  gitForbidden: boolean;
  standaloneGit: boolean;
  gitHeadOnly: boolean;
  addressOnly?: boolean;
  gitPushed?: PushedBranch;
  gitModified?: Set<string>;
  guard: LoopGuard;
  schedule: TurnSchedule;
  reviewed: Map<string, string>;
  localWork: boolean;
  allowed: Set<string>;
  denied?: boolean;
  metrics: TurnMetrics;
  delivery?: Delivery;
  edits?: EditScope;
  committed?: boolean;
  pushed?: boolean;
  task?: ProjectTask;
  visited: Set<string>;
  /** 兼容保留字段（仅当 noExecute 明确为真时为 true，供外部测试与审计判断）。 */
  answerOnly: boolean;
};

// 仅在用户明确禁止执行时阻断执行；日常问答、追问、续做绝不剥夺工具。
const explicitNoAction = /(?:不要|不用|无需|别)(?:再|去|帮我|替我|实际|直接|真的){0,3}(?:执行|运行|操作)|只(?:是想|想)?(?:要命令|给命令|需要命令)|只给我命令|只给出命令|只需要告诉我|just (?:explain|answer)|do not (?:run|execute)/i;
const alsoAct = /(?:并|然后|顺便|再|接着|同时|帮我|替我|给我|请你|实际|直接|and (?:then )?)(?:帮我|替我)?(?:在.{1,24}?上)?\s*(?:执行|跑一下|运行|验证|操作|部署|查一下|打开|推送|修改|实现|run|execute|deploy|verify)/i;
const pureCommandSyntax = /(?:怎么|如何|怎样).{0,24}(?:命令|指令)|(?:命令|指令).{0,16}(?:怎么写|如何写|是什么|用法)|(?:哪条|哪个|啥|什么)(?:命令|指令)|\bgit\b.{0,12}(?:怎么|如何|怎样)(?:推送|提交|拉取|合并|变基|回滚)|\b(?:docker|git|ssh|kubectl|npm)\b.{0,70}(?:用法|参数说明|示例|是什么意思|怎么用|怎么写|区别|差异|不同)|\b(?:syntax|usage) (?:for|of)\b|\bdifference between\b/i;
const needsProjectOrRemote = /结合|项目|源码|代码|仓库|文件|配置|笔记|数据库|数据表|公用表|公共表|子系统|路由|之前|上次|记住|记得|联网|搜一下|搜索|查资料|最新|\bthis (?:project|repo|file|code)\b/i;

const continuation = /^(?:好[的，, ]*)?(?:请)?(?:继续(?:吧|做|执行|检查|查看|操作|处理|梳理|排查|分析|整理|上次(?:的)?(?:任务|工作)|(?:刚才|上次|前面)?(?:没做完|未完成|剩下)(?:的|的部分)?)?|接着(?:做|查|看|处理|来)(?:(?:刚才|上次|前面)?(?:没做完|未完成|剩下)(?:的|的部分)?)?|把(?:刚才|上次|前面)?(?:没做完|未完成|剩下)(?:的|的部分)?(?:做完|继续|接上|补完)|那就执行吧?|再试(?:一)?次|再看(?:看|下)(?:它的)?(?:日志|状态)|resume(?: the task)?|continue|try again)[。！!\s]*$/i;
export const isContinuation = (text: string) => continuation.test(text);

function explicitNoExecute(text: string) {
  const withoutCheckSkip = /修复|实现|重构|修改|改成|新增|更新|编写|创建|\b(?:fix|implement|change|update|create|write)\b/i.test(text)
    ? text.replace(/(?:不要|别|不用|无需|禁止)(?:再|自动|帮我)?(?:运行|执行|跑)(?:任何|相关|单元|回归|其他)?(?:测试|验证|构建|检查|命令|脚本)|(?:do not|don't|never) (?:run|execute) (?:the |any )?(?:tests?|checks?|build|commands?|scripts?)\b/gi, '')
    : text;
  if (!explicitNoAction.test(withoutCheckSkip)) return false;
  const positiveClauses = withoutCheckSkip.split(/[，,。；;\n]/).filter((part) => !explicitNoAction.test(part)).join('，');
  if (alsoAct.test(positiveClauses)) return false;
  return true;
}

function isPureQuestion(text: string) {
  if (/^(你好|嗨|谢谢|早上好|hello|hi|thanks)[！!。\s]*$/i.test(text)) return true;
  if (explicitNoExecute(text)) return true;
  if (alsoAct.test(text) || needsProjectOrRemote.test(text)) return false;
  return pureCommandSyntax.test(text)
    || /(?:怎么|如何|怎样)(?:把代码推送|查看\s*(?:mysql|postgres|端口|日志))|(?:用法|参数说明|选项说明|是什么意思|使用示例|语法)[?？。！!]*$/i.test(text)
      && !/执行|运行|实际查看|实际检查|写入|保存/.test(text);
}

function wantsBrowser(text: string, gitPush: boolean) {
  if (/(?:别|不要|不用|禁止)(?:打开|使用|用)?(?:浏览器|网页)/.test(text)) return false;
  return /(?:打开|访问|查看|验证|测试|检查|操作|使用|用|截图|截取|切换|刷新|浏览|点击|填写).{0,16}(?:浏览器|网站|页面|站点|网址|链接|网页|https?:)|(?:浏览器|网页|网站).{0,12}(?:打开|截图|点击|标签页|测试|验证|操作)|\b(?:browse|visit|open)\s+https?:|\b(?:use|open) (?:the )?browser\b/i.test(text)
    || !gitPush && /https?:\/\//i.test(text);
}

function wantsDesktop(text: string) {
  if (/(?:别|不要|不用|禁止)(?:使用|用)?(?:电脑控制|控制电脑|computer use|操作桌面|截图)/i.test(text)) return false;
  return /电脑控制|控制电脑|操作桌面|桌面应用|(?:查看|看看|看下|截取|截个|点击|操作|切换|读取).{0,12}(?:屏幕|桌面窗口|当前窗口|电脑桌面)|(?:屏幕|桌面)截图|(?:打开|操作|切换到|启动|用).{0,6}(?:微信|钉钉|飞书|访达|系统设置|本机应用)|computer[ _-]?use|\b(?:my screen|desktop app)\b/i.test(text);
}

function wantsReadOnly(text: string, edits?: EditScope) {
  // 排除具体文件限制（如「不要改 b.ts」）以及不相关对象的「不要改代理/公共表不用改」。
  const clauses = text.split(/[，,。；;\n]/).filter((part) => !editScope(part)?.exclude.length);
  const filtered = clauses.join('，');
  if (/只读|只看不改|只给方案|不要动手|\bread[ -]?only\b/i.test(filtered)) return true;
  if (/(?:不要|不用|别|不许|禁止|无需)(?:再|去|做任何)?(?:修改|改动?|写入|动代码|写代码|改代码|改文件)|先(?:不要|别)(?:修改|改|动|写)|don't (?:edit|modify|change)(?: the)? (?:code|files?)/i.test(filtered)) {
    // 若同时明确要求写入/修改/生成文档，说明否定的是局部对象（如「公共表不用改，把业务表写入文档」），不是整轮只读。
    const hasPositiveWrite = /(?:修改|改成|改为|写入|新建|创建|生成|整理成|汇总成|形成.{0,12}规范|写到.{0,12}(?:文档|文件))/.test(
      filtered.replace(/(?:不要|不用|别|不许|禁止|无需)[^，,。；;\n]*/g, ''),
    );
    return !hasPositiveWrite;
  }
  return false;
}

export function createTurn(request: string, source: ResourceSource, previous?: TurnContext): TurnContext {
  const { refs, text: raw } = splitRefs(request);
  const input = splitResources(raw);
  const text = input.text.trim();
  const unpinned = !input.servers.length && !input.databases.length && !refs.length;
  const formatPath = !input.servers.length && !input.databases.length ? markdownTarget(text, refs) : undefined;
  const writing = formatPath ? undefined : writingIntent(text);
  const instruction = writing?.instruction ?? text;
  const resume = unpinned && isContinuation(text);
  const addressOnly = unpinned && isAddressReply(text);
  const addressReply = addressOnly && previous?.gitPush && previous.standaloneGit && !previous.gitPushed && !previous.denied
    && !previous.guard.stop && !localRepoAddress.test(previous.request) && !gitDestinations(previous.request).remotes.length;
  const canFollowPrevious = !!previous && !previous.denied && !previous.noExecute && !(previous.gitPushed && previous.standaloneGit);
  const follow = (resume || addressReply) && canFollowPrevious ? previous : undefined;
  const consultText = writing?.standalone ? instruction.replace(/(?:使用)?示例[?？。！!]*$/, '') : instruction;
  const noExecute = !refs.length && (resume ? !!previous?.noExecute : explicitNoExecute(consultText));
  const pureQuestion = !refs.length && (resume ? !!previous?.pureQuestion : isPureQuestion(consultText));
  const noShell = !resume && noShellPattern.test(instruction);
  const git = gitIntent(instruction);
  const gitForbidden = git.forbidden;
  const gitPush = !noExecute && !pureQuestion && !gitForbidden && (follow?.gitPush ?? git.requested);
  const localWork = !!refs.length || !!follow?.localWork || /本地|本机|工作区|当前项目|项目文件|项目|目录|子系统|路由|构建|打包|编译|上传|下载|部署|代码|源码|模块|实现|开发|\blocal\b|\bbuild\b/i.test(text);
  const standaloneGit = !noExecute && !pureQuestion && !gitForbidden && (follow?.standaloneGit ?? (!input.servers.length && !input.databases.length
    && (gitPush ? git.standalone : !refs.length && commitOnly(text))));
  const topicOnly = writing?.topicOnly && !input.servers.length && !input.databases.length;
  const scope = noExecute || standaloneGit || topicOnly || formatPath
    ? emptyScope() : resourceScope({ ...input, text: instruction }, source, follow?.scope);
  const edits = follow?.edits ?? editScope(instruction);
  const readOnly = !!follow?.readOnly || wantsReadOnly(git.remaining, edits);
  const databaseWrite = /修改|更改|改动|改一下|改成|写入|设为|更新|删除|清理|重启|启动|停止|关闭|部署|发布|上传|下载|安装|迁移|执行|运行|修复|解决|恢复|创建|新建|建表|插入|新增|同步|备份|\b(?:restart|deploy|upload|download|update|delete|insert|write|run|fix|alter|create|drop)\b/i;
  const uiFollow = !input.servers.length && !input.databases.length && /^(?:再|然后|继续)?(?:点击|点一下|滚动|切换标签|切换窗口|往下翻|输入|双击|选择|按下)/.test(text);
  const goal = addressReply ? previous!.request + '\n' + text : follow?.request ?? text;
  return {
    request: goal,
    schedule: new TurnSchedule(goal, scope),
    skipMemory: follow?.skipMemory ?? /(?:别|不要|不用|禁止|无需)(?:再)?(?:使用|用|读取|参考|结合|考虑|查阅|查|带)(?:我的|以前的|之前的|历史|长期|个人)?(?:记忆|情况|偏好|旧对话)|(?:不用|不带|忽略)(?:我的|历史|个人)?记忆|(?:without|ignore|do not use) (?:my )?memor(?:y|ies)/i.test(text),
    formatPath: follow?.formatPath ?? formatPath,
    officialWord: follow?.officialWord ?? writing?.official,
    officeTools: follow?.officeTools ?? writing?.tools ?? [],
    attachmentOnly: follow?.attachmentOnly ?? (!!writing?.standalone && unpinned),
    scope,
    edits,
    pureQuestion,
    noExecute,
    noShell,
    answerOnly: noExecute,
    gitPush,
    gitForbidden,
    standaloneGit,
    readOnly,
    localWork,
    gitHeadOnly: follow?.gitHeadOnly ?? git.headOnly,
    addressOnly: addressOnly && !addressReply,
    gitPushed: follow?.gitPushed,
    guard: new LoopGuard(),
    reviewed: new Map(),
    browser: !noExecute && !standaloneGit && !addressOnly && (follow?.browser ?? (wantsBrowser(instruction, gitPush) || uiFollow && !!previous?.browser)),
    computer: !noExecute && !standaloneGit && (follow?.computer ?? (wantsDesktop(instruction) || uiFollow && !!previous?.computer)),
    serverReadOnly: !!follow?.serverReadOnly,
    databaseReadOnly: follow?.databaseReadOnly ?? !databaseWrite.test(instruction),
    allowed: new Set(),
    visited: new Set(),
    metrics: newMetrics(),
  };
}
