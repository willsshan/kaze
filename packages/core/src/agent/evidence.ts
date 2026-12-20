import type { TurnContext } from './turn-context.ts';

const checks = [
  ['test', '测试', /(?:测试|tests?|pytest|vitest|npm test)/i],
  ['build', '构建', /(?:构建|编译|打包|\bbuild\b)/i],
  ['typecheck', '类型检查', /(?:类型检查|type[ -]?check|tsc)/i],
  ['lint', 'Lint', /\b(?:eslint|lint)\b/i],
] as const;
const success = /(?:通过|成功)(?!修改|编辑|设置|使用|调用|检查文件)|全绿|零失败|\b(?:passed|succeeded|successful|green)\b/i;
const hypothetical =
  /^(?:如果|若|假如|当|例如|示例|之前|上次|预计|计划|将|建议|等待|if\b|when\b|example\b|previously\b)|[?？]|(?:未|不|没|并非|不能|无法|尚未|没有|暂未|并未)(?:能|全部|确认|成功|运行|执行|曾|完全|已)?(?:测试|构建|通过|成功|修改|提交|推送)|\b(?:not|never|would|could|should|didn't|haven't|hasn't|will)\b/i;
const edit =
  /(?:已(?:经)?|成功)(?:完成)?(?:修改|改动|更新|新建|创建|写入|编辑|删除|修复)|\b(?:edited|modified|updated|created|deleted)\b/i;
// 函数调用和展开表达式（Math.min(...)、...new Set）不是文件路径。
const filename = /(?<![\w@.-])(?:[\w@.-]+[\\/])*[\w@-][\w@.-]*\.[a-z][a-z0-9_-]*\b(?!\()/gi;

// 只核对明确的结果陈述。逐句保留说明、代码示例和有证据的部分。原始工具输出不拼入回复。
export function auditAnswer(text: string, turn: TurnContext): string | undefined {
  const d = turn.delivery;
  if (turn.answerOnly || (!d && !turn.standaloneGit && !turn.gitPush)) return;
  const missing = new Set<string>();
  const answer = text
    .split(/(\x60{3}[\s\S]*?(?:\x60{3}|$)|~{3}[\s\S]*?(?:~{3}|$))/)
    .map((section, i) => {
      if (i % 2) return section;
      return section.replace(/(?:[^。，,\n！？!?；;.]|\.(?!\s|$))+[。，,！？!?；;.]?/g, (original) => {
        const line = original
          .replace(/[*\x60#]/g, '')
          .trim()
          .replace(/^[-•]\s*/, '');
        if (!line || line.startsWith('>') || hypothetical.test(line)) return original;
        const absent: string[] = [];
        if (success.test(line) && !/^通过(?:运行|执行|添加|调整|替换|编写)/.test(line)) {
          for (const [kind, label, pattern] of checks) {
            if (pattern.test(line) && !d?.hasCheck(kind)) absent.push(label + '结果');
          }
        }
        if (/已(?:经)?(?:成功)?推送|推送(?:已)?成功|\b(?:pushed|push succeeded)\b/i.test(line) && !turn.pushed)
          absent.push('Git 推送');
        if (/已(?:经)?(?:成功)?提交(?:代码|更改|改动|到|了|[，。！\s]|$)|提交成功|\bcommitted\b/i.test(line) && !turn.committed)
          absent.push('Git 提交');
        if (edit.test(line) && !/(?:已创建|已更新|已删除)(?:分支|仓库|任务|计划|待办)/.test(line)) {
          const files = original.match(filename) ?? [];
          if (files.length) {
            for (const path of files) {
              const status = turn.gitModified?.has(path) && line.replace(/^\|\s*/, '').startsWith(path)
                && /^[\s：:|（(—-]*已修改/.test(line.slice(line.indexOf(path) + path.length));
              if (!status && !d?.hasFile(path, /删除|deleted/i.test(line))) absent.push(path + ' 的改动');
            }
          } else if (!d?.hasFile()) absent.push('文件改动');
        }
        if (d?.unfinished && /^(?:已全部完成|全部完成|任务已完成|已完成所有|全部已完成|all done|task completed)/i.test(line))
          absent.push('全部任务完成');
        if (!absent.length) return original;
        for (const label of absent) missing.add(label);
        return '';
      });
    })
    .join('')
    .trim();
  if (!missing.size) return;
  return [answer, '本轮没有足够的执行记录确认以下结果：' + [...missing].join('、') + '。'].filter(Boolean).join('\n\n');
}
