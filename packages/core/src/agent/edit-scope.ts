/** 只把明确的文件限制用于收窄权限。普通文件引用、目录说明不能扩大可写范围。 */
export type EditScope = { only: string[]; exclude: string[] };
const file =
  /^(?:[\x60"“]([^\x60"”\r\n]+)[\x60"”]|((?:\.?[\/\\])?(?:[\p{L}\d_@.-]+[\/\\])*[\p{L}\d_@.-]+?\.[a-z0-9_-]+|(?:[\w@.-]+[\/\\])+|Dockerfile|Makefile))(?=$|[\s,，。；、和与的并但不])/iu;
const directive =
  /(?:只(?:允许|能|可|需要|要)?|仅(?:允许|限|可)?|不要|不能|禁止|别|不许|不)(?:去|再)?(?:修改|更改|改动|更新|编辑|改|动|碰|写入)|\b(?:only|do not|don't|never)\s+(?:edit|modify|change|update|touch)\b|\b(?:edit|modify|change|update|touch)\s+only\b/giu;
export function editScope(text: string): EditScope | undefined {
  const scope: EditScope = { only: [], exclude: [] };
  for (const match of text.matchAll(directive)) {
    const list = /(?:^只|^仅|only)/i.test(match[0]) ? scope.only : scope.exclude;
    let rest = text.slice(match.index! + match[0].length).replace(/^\s*(?:以下文件|文件|这几个文件)?[：:]?\s*/, '');
    while (rest) {
      const m = file.exec(rest);
      if (!m) break;
      const path = (m[1] ?? m[2]).replaceAll('\\', '/').replace(/^\.\//, '');
      if (!path || path.split('/').includes('..')) break;
      list.push(path);
      rest = rest.slice(m[0].length);
      const separator = /^\s*(?:、|和|与|,|，|and\b)\s*/i.exec(rest);
      if (!separator) break;
      rest = rest.slice(separator[0].length);
    }
  }
  return scope.only.length || scope.exclude.length ? scope : undefined;
}

export function outsideScope(scope: EditScope, relative: string, absolute: string) {
  const matches = (path: string) =>
    [relative, absolute].some((raw) => {
      const normal = raw.replaceAll('\\', '/');
      const left = process.platform === 'win32' ? normal.toLowerCase() : normal;
      const right = process.platform === 'win32' ? path.toLowerCase() : path;
      return right.endsWith('/') ? left.startsWith(right) : left === right;
    });
  return scope.exclude.some(matches) || (!!scope.only.length && !scope.only.some(matches));
}

// 精确文件限制下没有可证明只写这些路径的通用命令或外部连接。
export const fileTools = new Set([
  'ask_user', 'todo_write', 'list_files', 'find_files', 'grep', 'read_file', 'edit_file', 'write_file', 'apply_patch', 'lsp_diagnostics', 'git_status',
]);
