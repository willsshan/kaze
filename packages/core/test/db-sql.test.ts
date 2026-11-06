import { describe, expect, it } from 'vitest';
import { classifySql } from '../src/databases/sql.ts';

const my = (sql: string) => classifySql(sql, 'mysql');
const pg = (sql: string) => classifySql(sql, 'postgres');

describe('SQL 分类：只看', () => {
  it('查询类的算只看', () => {
    for (const sql of [
      'SELECT * FROM orders WHERE id = 1',
      'select count(*) from orders;',
      '  -- 看看\nSELECT 1',
      'WITH t AS (SELECT 1 AS x) SELECT * FROM t',
      'SHOW TABLES',
      'DESCRIBE orders',
      'EXPLAIN SELECT * FROM orders',
      '(SELECT 1) UNION (SELECT 2)',
      "SELECT 'DELETE FROM x; DROP TABLE y'",
      'SELECT `delete` FROM t',
      "SELECT REPLACE(name, 'a', 'b'), INSERT('abc', 1, 1, 'x'), TRUNCATE(1.23, 1) FROM t",
      'SELECT * FROM t ORDER BY updated_at DESC LIMIT 10',
      'SELECT x INTO @v FROM t',
    ]) expect(my(sql), sql).toEqual({ kind: 'read' });
    for (const sql of ['SELECT * FROM "Orders"', 'SELECT $$DELETE FROM x$$', "SELECT E'it\\'s'", 'VALUES (1), (2)', 'TABLE orders', 'SHOW server_version', 'EXPLAIN (FORMAT JSON) SELECT 1', 'SELECT 1 /* DROP /* nested */ TABLE */'])
      expect(pg(sql), sql).toEqual({ kind: 'read' });
  });

  it('注释、字符串里的东西不算，但 MySQL 的 /*! */ 会被执行，要算', () => {
    expect(my('SELECT 1 /* ; DROP TABLE x */')).toEqual({ kind: 'read' });
    expect(my('SELECT 1 # ; DROP TABLE x')).toEqual({ kind: 'read' });
    expect(my('SELECT 1 /*! ; DROP TABLE x */').kind).toBe('blocked');
    // MySQL 的 -- 后面要有空格才是注释
    expect(my("SELECT 1 --1; DELETE FROM t").kind).toBe('blocked');
    expect(pg("SELECT 'a'';DROP TABLE t;'")).toEqual({ kind: 'read' });
    expect(my("SELECT 'a\\';DROP TABLE t;'")).toEqual({ kind: 'read' });
  });
});

describe('SQL 分类：不执行', () => {
  it('一次只执行一条', () => {
    const c = my('SELECT 1; SELECT 2');
    expect(c.kind).toBe('blocked');
    expect(c.kind === 'blocked' && c.why).toMatch(/2 条/);
    expect(pg('SELECT 1; COMMIT; DROP TABLE t').kind).toBe('blocked');
  });

  it('事务、会话设置、读写服务器文件、加锁都不执行', () => {
    for (const sql of ['BEGIN', 'COMMIT', 'START TRANSACTION', 'SET search_path = x', 'USE shop', "SELECT * FROM t INTO OUTFILE '/tmp/x'", "COPY t TO PROGRAM 'rm -rf /'", "LOAD DATA INFILE '/etc/passwd' INTO TABLE t", 'SELECT * FROM t FOR UPDATE', "SELECT LOAD_FILE('/etc/passwd')", 'LOCK TABLES t WRITE', "SELECT GET_LOCK('x', 10)"])
      expect(my(sql).kind, sql).toBe('blocked');
    expect(pg("SELECT pg_read_file('/etc/passwd')").kind).toBe('blocked');
    expect(pg('SELECT * FROM t FOR NO KEY UPDATE').kind).toBe('blocked');
    expect(pg("SELECT 'abc").kind).toBe('blocked');
  });
});

describe('SQL 分类：会改数据', () => {
  it('带条件的增删改：能试跑，给出会改到的行', () => {
    const u = my("UPDATE orders SET status = 'paid' WHERE id = 3");
    expect(u).toMatchObject({ kind: 'write', op: 'UPDATE orders', dml: true, tables: ['orders'], preview: 'SELECT * FROM orders WHERE id = 3' });
    const d = pg('DELETE FROM public.orders o WHERE o.created_at < now() - interval \'1 year\' RETURNING id');
    expect(d).toMatchObject({ kind: 'write', op: 'DELETE public.orders', dml: true, returning: true, preview: "SELECT * FROM public.orders o WHERE o.created_at < now() - interval '1 year'" });
    expect(my('DELETE FROM logs WHERE level = 1 ORDER BY id LIMIT 100')).toMatchObject({ kind: 'write', preview: 'SELECT * FROM logs WHERE level = 1 ORDER BY id LIMIT 100' });
    expect(my("INSERT INTO users (name) VALUES ('a'), ('b')")).toMatchObject({ kind: 'write', op: 'INSERT users', dml: true, preview: null });
    expect(my('REPLACE INTO t VALUES (1)')).toMatchObject({ kind: 'write', dml: true });
    // 多表的认不出会改到哪几行，照样算改数据
    expect(pg('UPDATE a SET x = b.x FROM b WHERE a.id = b.id')).toMatchObject({ kind: 'write', preview: null });
  });

  it('WITH 里藏着改数据、EXPLAIN ANALYZE 真的会执行：都不算只看', () => {
    expect(pg('WITH d AS (DELETE FROM t WHERE id = 1 RETURNING *) SELECT * FROM d')).toMatchObject({ kind: 'write', op: 'DELETE t' });
    expect(pg('EXPLAIN ANALYZE DELETE FROM t').kind).toBe('redline');
    expect(pg('EXPLAIN ANALYZE SELECT 1')).toEqual({ kind: 'read' });
    expect(pg('SELECT * INTO backup FROM t')).toMatchObject({ kind: 'write', op: 'SELECT INTO' });
  });

  it('认不出的不算只看', () => {
    expect(my('FROBNICATE t').kind).toBe('write');
    expect(pg('VACUUM t')).toMatchObject({ kind: 'write', noTxn: true });
    expect(pg('CREATE INDEX CONCURRENTLY i ON t (x)')).toMatchObject({ kind: 'write', noTxn: true });
    expect(my('CREATE TABLE t (id int)')).toMatchObject({ kind: 'write', op: 'CREATE TABLE', dml: false });
  });
});

describe('SQL 分类：红线', () => {
  it('没条件、条件永远成立的 UPDATE / DELETE', () => {
    for (const sql of ['DELETE FROM orders', "UPDATE users SET role = 'admin'", 'DELETE FROM t WHERE 1=1', 'DELETE FROM t WHERE TRUE', 'UPDATE t SET x = 1 WHERE id = 3 OR 1 = 1', 'DELETE FROM t WHERE (1)', 'DELETE FROM t WHERE id = id', "DELETE FROM t WHERE name LIKE '%'", 'DELETE FROM t WHERE 1 <> 2', 'DELETE FROM t WHERE x = 1 OR (2 = 2)']) {
      const c = my(sql);
      expect(c.kind, sql).toBe('redline');
    }
    expect(my('DELETE FROM t WHERE id = 1 AND 1 = 1').kind).toBe('write');
    expect(my('DELETE FROM t WHERE a = b').kind).toBe('write');
  });

  it('删表、清表、改表结构、改权限、存储过程', () => {
    for (const sql of ['DROP TABLE orders', 'TRUNCATE orders', 'ALTER TABLE t ADD COLUMN x int', 'GRANT ALL ON *.* TO u', 'CREATE USER u', 'CALL cleanup()', 'RENAME TABLE a TO b', 'DROP DATABASE shop'])
      expect(my(sql).kind, sql).toBe('redline');
    expect(pg("SELECT pg_terminate_backend(123)").kind).toBe('redline');
    expect(pg('CREATE EXTENSION dblink').kind).toBe('redline');
    expect(pg('DROP INDEX CONCURRENTLY i')).toMatchObject({ kind: 'redline', noTxn: true });
  });
});
