import type { Activity, ChangeSummary, DisplayMessage, OfficeFile } from '@kaze/core';

type Changes = ReadonlyMap<number, Pick<ChangeSummary, 'reverted'>>;
type Target = string | OfficeFile;
// undefined 保留已删除或撤销的路径，防止从正文再次拼出同一个入口。
type Candidates = ReadonlyMap<string, Target | undefined>;
export type DocumentIndex = ReadonlyMap<string, Candidates>;
export const documentExtension = /\.(?:mdx?|markdown|txt|docx?|xlsx?|pptx|pdf)$/i;

export function documentPathKey(path: string) {
  return /^[a-z]:[\\/]/i.test(path) ? path.replaceAll('\\', '/').toLowerCase() : path;
}

function* localDocuments(activities: Activity[], changes: Changes) {
  for (const a of activities) {
    if (a.kind === 'file' && !a.server && documentExtension.test(a.path)) {
      yield { path: a.path, deleted: a.isDeleted, reverted: changes.get(a.changeId)?.reverted };
    }
    if (a.kind === 'patch') for (const f of a.files) {
      if (documentExtension.test(f.path)) yield { path: f.path, deleted: f.action === 'delete', reverted: changes.get(f.changeId)?.reverted };
    }
  }
}

// 当轮交付卡只来自成功的本机改动，回复中的路径不能作为写入凭据。
export function documentOutputs(activities: Activity[], changes: Changes) {
  const files = new Map<string, string>();
  for (const { path, deleted, reverted } of localDocuments(activities, changes)) {
    if (reverted) continue;
    if (deleted) files.delete(documentPathKey(path));
    else files.set(documentPathKey(path), path);
  }
  return Array.from(files.values());
}

// 每轮只看这时已经交付的文件。没有改动的轮次共享索引，附件只存引用。
export function documentHistory(turns: DisplayMessage[], changes: Changes): DocumentIndex[] {
  let index = new Map<string, Candidates>();
  return turns.map(turn => {
    if (turn.role !== 'assistant' || !turn.activity) return index;
    const previous = index;
    function update(filename: string, key: string, target?: Target, reverted?: boolean) {
      const name = filename.toLowerCase();
      if (reverted && index.get(name)?.has(key)) return;
      if (index === previous) index = new Map(previous);
      index.set(name, new Map(index.get(name)).set(key, reverted ? undefined : target));
    }
    for (const { path, deleted, reverted } of localDocuments(turn.activity, changes)) {
      const name = path.split(/[\\/]/).at(-1)!;
      update(name, documentPathKey(path), deleted ? undefined : path, reverted);
    }
    for (const a of turn.activity) {
      if ('filename' in a) update(a.filename, 'attachment:' + a.id, a);
    }
    return index;
  });
}

/** 独立文件名只关联唯一的交付物。没有工具记录的旧回复需要明示唯一目录。 */
export function resolveDocument(index: DocumentIndex | undefined, name: string, directory?: string): Target | undefined {
  const candidates = index?.get(name.toLowerCase());
  if (directory) {
    const path = directory + '/' + name;
    const key = documentPathKey(path);
    return candidates?.has(key) ? candidates.get(key) : path;
  }
  if (!candidates) return;
  let match: Target | undefined;
  for (const candidate of candidates.values()) {
    if (!candidate) continue;
    if (match) return;
    match = candidate;
  }
  return match;
}
