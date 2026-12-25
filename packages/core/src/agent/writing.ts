// 把明确标出的题目和实际操作分开。题目中的“如何”“查询”“清单”不等于咨询或资源授权。
const compose = /生成|写[一份成为个篇封]|撰写|编写|拟一|起草|制作|做[一份个成为]|创建|新建|给我一|整理[成为]|转换[成为]|输出|导出|另存|转[成为]|排版|改[成为]|\b(?:write|create|make|generate|export|draft|convert)\b/i;
const formats = [
  ['create_word', /\b(?:word|docx)\b/i],
  ['create_excel', /\b(?:excel|xlsx)\b|电子表格|工作簿/i],
  ['create_ppt', /\b(?:pptx?|powerpoint)(?![a-z_])|演示文稿|幻灯片/i],
  ['create_pdf', /\bpdf\b/i],
] as const;
export const officeTool = /^create_(?:word|excel|ppt|pdf)$/;
export function officeTools(text: string) {
  return formats.filter(([, pattern]) => pattern.test(text)).map(([name]) => name);
}
const material = /公文|红头(?:文件|通知)|文档|文章|材料|范文|模板|报告|方案|说明书|清单|手册|教程|指南|提纲|演讲稿|总结|计划书|[.](?:md|txt)\b|\b(?:markdown|pdf|excel|pptx?)\b/i;
const sourceRequest = /读取|列出|查询|查一下|检查|查看|获取|采集|统计|登录|连接到|访问|执行|扫描|上传|下载到|部署到|重启|备份到|保存的|已配置|已添加|当前|实际|真实|我的|我们|所有|全部|每台|每个|服务器上|[从在到].{0,16}(?:服务器|数据库)|删除|清理|运行|修改|更新|同步|停止|启动|修复|排查|\b(?:my|our|saved|actual|query|fetch|connect|inspect|check|from)\b/i;
const extraWork = /再帮|顺便|然后|接着|执行|安装|开发|测试|推送|发给|发送|提交|根据|基于|结合|参考|保存到|写入|放到|目录|路径|文件夹|项目|笔记|工作区|附件|记忆|搜索|联网|最新|网页|图表|代码|脚本|插件|https?:|[\\/]|\b(?:html|markdown)\b/i;

export function writingIntent(text: string) {
  if (!compose.test(text) || !(officeTools(text).length || material.test(text))) return;
  const instruction = text.replace(/(?:主题|题目|标题)\s*(?:是|为|叫|[:：])\s*[^，,。；;\n]+?(?=的\s*(?:word|docx|excel|xlsx|pptx?|powerpoint|pdf|电子表格|工作簿|演示文稿|幻灯片)|[，,。；;\n]|$)/gi, '指定题目');
  if (!compose.test(instruction) || /(?:不要|不用|无需|禁止|别)\s*(?:生成|创建|导出|写|做|转|用)/.test(instruction)) return;
  if (/^(?:怎么|如何|怎样)(?:生成|创建|导出|写|制作|做|排版)/.test(instruction.trim()) && !/帮我|给我|请你/.test(instruction)) return;
  // 文档格式也可能只是输入格式或开发对象，不能把写脚本、读文档当成生成附件。
  if (/(?:写|创建|新建).{0,30}(?:代码|脚本|程序)|实现.{0,20}(?:功能|工具)/.test(instruction)) return;
  if (/(?:读取|解析|导入|打开).{0,20}\b(?:word|docx|excel|xlsx|pptx?|pdf)\b/i.test(instruction)
      && !/(?:导出|转成|生成|另存为).{0,8}\b(?:word|docx|excel|xlsx|pptx?|pdf)\b/i.test(instruction)) return;
  const targets = officeTools(instruction);
  // “把 Excel 转成 PDF”中的 Excel 是输入，保留读取原文件的能力。
  const conversion = /(?:转为|转成|转换为|转换成|另存为|导出为|\bconvert\b.+?\bto\b)(.+)/i.exec(instruction);
  const outputs = conversion ? officeTools(conversion[1]) : [];
  const official = /红头(?:公文|文件|通知)|公文/.test(instruction) && !/(?:不用|不要|无需|去掉)红头/.test(instruction);
  // 明确的输出格式优先。只有公文写作在省略格式时默认生成 Word。
  const tools = outputs.length ? outputs : targets.length ? targets
    : official && !/纯文本|只要正文|直接回复|不要附件|markdown|\.md\b/i.test(instruction) ? ['create_word'] : [];
  const topicOnly = !sourceRequest.test(instruction);
  // 只需一份附件时不读取项目、记忆或外部资源。引用、指定路径及复合任务保留正常分派。
  return { instruction, tools, topicOnly, official: official && tools.includes('create_word'), standalone: tools.length > 0 && topicOnly
    && !(conversion && targets.length > outputs.length) && !extraWork.test(instruction) };
}

/** 单文件排版只用本地文件工具。多文件、另存、转换格式以及要求额外操作的任务保留正常分派。 */
export function markdownTarget(text: string, refs: string[]) {
  if (!/排版|格式化|整理(?:一下)?格式|\breformat\b/i.test(text)) return;
  const paths = [...refs];
  const target = /["“'\x60]([^"”'\x60\r\n]+\.(?:mdx?|markdown))["”'\x60]|(?:[a-z]:[\\/]|(?<![\w.:/\\])~?\/)[^"'<>|，。；\r\n]+?\.(?:mdx?|markdown)\b|(?<![\w./\\])(?:\.{1,2}[\\/])?(?:[\w.-]+[\\/])*[\w.-]+\.(?:mdx?|markdown)\b/gi;
  const rest = text.replace(target, (full, quoted) => {
    paths.push(quoted ?? full);
    return '文件';
  });
  if (paths.length !== 1 || !/\.(mdx?|markdown)$/i.test(paths[0])) return;
  if (/https?:|另存|副本|备份|转换|转成|转为|导出|保存到|写入到|根据|参考|对照|项目中|所有|批量|顺便|然后|提交|推送|联网|发送|命令|脚本|服务器上|远程|工具|技能/i.test(rest) || officeTools(rest).length) return;
  return paths[0];
}
