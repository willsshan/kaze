// 用 Node 内置的 node:sqlite（自带 FTS5），不依赖原生模块，Electron 里也不用重新编译。
import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';

// node:sqlite 目前会打印 ExperimentalWarning，只屏蔽这一条。
const originalEmit = process.emitWarning;
process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
  const msg = typeof warning === 'string' ? warning : warning.message;
  if (msg.includes('SQLite is an experimental feature')) return;
  return (originalEmit as (...a: unknown[]) => void).call(process, warning, ...rest);
}) as typeof process.emitWarning;

export type DB = DatabaseSync;

// 在屏蔽警告之后再加载 node:sqlite（静态 import 会先于上面的代码执行）
const { DatabaseSync: Sqlite } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

export function openDb(path = ':memory:'): DB {
  const db = new Sqlite(path);
  if (path !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  // 删掉的对话、笔记在数据库文件里清零，不留在空闲页里
  db.exec('PRAGMA secure_delete = ON');
  return db;
}

export function tx<T>(db: DB, fn: () => T): T {
  db.exec('BEGIN');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
