import { dbTargets, type ResourceScope } from './resource-scope.ts';
import type { Delivery } from './delivery.ts';

const selectOne = /^\s*select\s+1\s*;?\s*$/i;
function probeOnly(request: string, scope: ResourceScope) {
  const targets = dbTargets(scope, 'db_query');
  if (!targets.length || scope.lookup) return false;
  const text = targets.reduce((s, db) => s.replaceAll(db.name, ' '), request);
  // 只识别连通性和明确的常量探测。保留用户点名的业务查询、结构检查和诊断任务。
  if (
    /表结构|有哪些表|版本|连接数|连接池|慢查询|排查|诊断|监控|延迟分布|重复|多次|\d+\s*次|\b(?:from|show|describe|update|insert|delete|schema|version|diagnose)\b/i.test(
      text,
    )
  )
    return false;
  if (/\bselect\b/i.test(text)) return !/\bselect\b/i.test(text.replace(/\bselect\s+1\s*;?\s*$/i, ''));
  return (
    /连接(?:是否)?(?:状态|正常|可用|成功|通畅)|连通性|能否连上|能连上吗|探活|连接测试|测试.{0,12}连接|\b(?:ping|connectivity|connection status)\b/i.test(
      text,
    ) && !/(?:然后|并且|再查|同时|并查看|接着|以及|\band\b).{1,}/i.test(text)
  );
}

const explicitCommands =
  /命令|终端|脚本|执行|运行|测试|构建|编译|部署|安装依赖|十六进制|二进制|权限|隐藏文件|\b(?:shell|bash|powershell|git|wc|xxd|od|ls|cat|run|test|build|hex)\b/i;
const fileEdit = /修改|更改|改成|改为|更新|替换|新增|追加|写入|新建|调整|启用|禁用|\b(?:edit|change|update|replace|append)\b/i;
const textResource = /配置|端口|文档|文本|文件内容|换行|格式|\.(?:md|ini|txt|json|csv|toml|ya?ml|conf|properties)\b/i;
const trace = /追踪|追溯|跟踪|调用链|定位|查找|查明|从哪|在哪里|\b(?:trace|locate|find references)\b/i;

// 每次用户输入重新创建。只调度本轮可见的工具，绝不替模型发起调用或跳过审核。
export class TurnSchedule {
  readonly probe: boolean;
  readonly textEdit: boolean;
  readonly traceCode: boolean;
  private probes = new Set<string>();
  private reads = new Set<string>();
  private searches = 0;

  constructor(request: string, scope: ResourceScope) {
    this.probe = probeOnly(request, scope);
    this.traceCode = !scope.requested && trace.test(request);
    this.textEdit = !scope.requested && fileEdit.test(request) && textResource.test(request) && !explicitCommands.test(request);
  }

  checkProbe(id: string, sql: string) {
    if (!selectOne.test(sql)) return '本轮只检查连接，请使用 SELECT 1，不要读取元数据或业务表。';
    if (this.probes.has(id)) return '此连接本轮已发起探测，请按原结果汇报，不再重复请求。';
    // 分派前占位，避免同批并行调用在前一个完成前穿透。
    this.probes.add(id);
  }

  hint(allowed: Set<string>) {
    if (this.probe && allowed.has('db_query'))
      return '\n只检查连通性。每个指定的 SQL 连接仅用 db_query 执行一次 SELECT 1。按实际成功或失败逐个汇报，禁止推测其他状态。';
    if (this.traceCode && allowed.has('grep'))
      return '\n有明确的路径、标识符或字符串时，先用一次 grep 精确匹配含边界的完整目标，context 设为 2。沿已找到的相对导入直接 read_file，不要先列目录或并行猜路径。证据足够即回答。';
    if (this.textEdit && allowed.has('edit_file'))
      return '\n纯文本修改先并行读取相关配置和文档，再按原文修改所有目标，最后核对改动。文件工具已提供格式和换行信息，无需用命令浏览、检查 Git 或重复统计字节。';
    return '';
  }

  next(name: string, args: unknown, delivery: Delivery | undefined, output: string) {
    if (!this.textEdit && !this.traceCode) return;
    if (name === 'read_file') this.reads.add(String((args as { path: string }).path));
    if (this.traceCode) {
      if (name === 'grep' && /^\d+ 个文件里搜到/.test(output) && ++this.searches === 1)
        return '沿匹配点的引用直接读取对应定义，避免重新全局搜索已定位的符号。';
      if (name === 'read_file' && this.reads.size === 2) return '核对用户要求的证据，已有答案则直接总结，有缺项仅补缺项。';
    }
    if (!this.textEdit || !delivery) return;
    if (name === 'read_file' && !delivery.count && this.reads.size === 1)
      return '已提供文件格式。读齐相关文件后直接编辑，保留未要求改变的内容。';
    if (name === 'edit_file' || name === 'write_file' || name === 'apply_patch') {
      const missing = delivery.remainingTargets();
      if (missing.length) return '还未记录到指定文件的修改：' + missing.join('、') + '。检查是否需要继续处理。';
    }
  }
}
