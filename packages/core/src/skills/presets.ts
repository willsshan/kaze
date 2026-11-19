// 精选技能库：改编自开源项目 affaan-m/ECC（MIT License，https://github.com/affaan-m/ECC）。
// 不默认塞进提示词浪费常驻 token，由用户按需一键安装为普通 SKILL.md（存在 Kaze/Skills/ 下，可编辑、停用、撤销或删除）。
import { estimateTokens } from '../memory/memory.ts';

export const ECC_REPO = 'https://github.com/affaan-m/ECC';

export type SkillCategory = '代码工程' | '安全与质量' | '运维与数据';

export type SkillPreset = {
  /** 稳定标识，与上游目录名一致（如 verification-loop） */
  id: string;
  /** 技能显示名，写入 SKILL.md 的 name */
  name: string;
  /** 分类 */
  category: SkillCategory;
  /** 一句话触发说明，写入 SKILL.md 的 description */
  description: string;
  /** 来源说明 */
  source: string;
  /** 上游仓库 skills/ 下的目录名 */
  upstream: string;
  /** SKILL.md 正文（已适配 Kaze 工具集） */
  body: string;
  /** 正文估算 token（调用 use_skill 时才消耗） */
  bodyTokens: number;
  /** 启用后在系统提示词里占的一行说明估算 token */
  residentTokens: number;
};

type RawPreset = Omit<SkillPreset, 'source' | 'bodyTokens' | 'residentTokens'>;

const SOURCE = 'affaan-m/ECC (MIT)';

const RAW_PRESETS: RawPreset[] = [
  {
    id: 'verification-loop',
    name: '交付前验证闭环',
    category: '代码工程',
    upstream: 'verification-loop',
    description: '完成代码开发、修 Bug、重构或准备提交前使用，按顺序做构建、类型检查、测试、安全与改动复查',
    body: `# 交付前验证闭环

完成一段代码改动后，不要凭感觉宣布完成。用 \`run_command\` 和 \`grep\` 按顺序跑完下面 6 步（不适用项标明跳过原因，任何一步失败都先修好再继续）：

1. **构建检查**：运行项目的编译或打包命令（如 \`npm run build\`、\`cargo build\`、\`go build\`）。构建不过就立即停止修复。
2. **类型检查**：运行严格类型分析（如 \`tsc --noEmit\`、\`pyright\`、\`mypy\`），不留类型报错。
3. **代码规范**：运行项目已配置的 Lint / 格式化检查（如 ESLint、Biome、Ruff）。**禁止为了过检而修改或放宽配置文件，也不要使用 \`--no-verify\` 绕过检查。**
4. **测试回归**：先跑受影响模块的单测，再跑全量测试，确认既有功能没有回归。
5. **敏感信息与残留扫描**：用 \`grep\` 或 \`git diff\` 检查改动中是否混入硬编码密钥前缀（如 \`sk-\`、\`ghp_\`、\`AKIA\`）、临时调试输出（如多余的 \`console.log\` / \`print\`）或无关大文件。
6. **改动复查**：执行 \`git status\` 和 \`git diff --stat\`，逐文件核对是否有误改、漏处理的异常或未清理的临时代码。

## 输出格式

最后给出一份简短的验收清单：
- 构建 / 类型 / 规范 / 测试 / 安全扫描 / Diff 复查：逐项标明「通过 / 失败 / 跳过（原因）」
- 总体结论：**可以交付** 或 **需先修复（列出阻塞项）**

> 改编自 affaan-m/ECC（MIT）· skills/verification-loop`,
  },
  {
    id: 'tdd-workflow',
    name: '测试驱动开发（TDD）',
    category: '代码工程',
    upstream: 'tdd-workflow',
    description: '开发新功能、修复可复现的 Bug 或重构核心逻辑时使用，先写失败测试再做最小实现',
    body: `# 测试驱动开发（TDD）

做新功能、修 Bug 或重构核心模块时，严格按「红 → 绿 → 重构」闭环推进，步骤多时先用 \`todo_write\` 列好清单：

1. **探测测试环境**：用 \`find_files\` 和 \`read_file\` 查看项目配置与现有测试文件，沿用项目现有的测试框架、目录结构和命名习惯。
2. **明确规格与边界**：动手前先列出要覆盖的场景——正常路径、空值/边界值、错误/异常输入。
3. **RED（先写失败测试）**：
   - 在写业务实现之前，先新增或补充单元测试，清楚表达预期行为；
   - 修 Bug 时，先写一个能稳定复现该 Bug 的失败用例；
   - 用 \`run_command\` 跑测试，**确认失败原因是“预期行为未满足”**，而不是拼写或环境错误。
4. **GREEN（最小实现）**：只写让当前测试变绿所需的最小代码，立刻重跑测试确认通过；不要在这一步顺手大改无关文件。
5. **REFACTOR（安全重构）**：在测试全绿的保护下整理重复代码、优化命名，每改一小步就重跑测试。
6. **回归确认**：全部写完后运行完整测试集，汇报新增用例数量与测试结果。

## 纪律
- 不要为了“让测试通过”去删掉或放宽合理断言。
- 外部依赖（网络、第三方接口、系统时间）按项目惯例做隔离或 mock，保证测试稳定可重复。

> 改编自 affaan-m/ECC（MIT）· skills/tdd-workflow`,
  },
  {
    id: 'search-first',
    name: '先调研再动手',
    category: '代码工程',
    upstream: 'search-first',
    description: '准备新建模块、封装公共工具、选型依赖库或做跨文件改动前使用，先查现有代码、笔记与成熟方案再动笔',
    body: `# 先调研再动手

在写新抽象、建新文件或引入新依赖之前，先花一点时间调研，避免重复造轮子或和项目现有风格打架：

1. **理清目标与边界**：用一两句话明确要解决的核心问题、运行环境、性能或兼容性约束。
2. **先查当前代码库**：
   - 用 \`find_files\` 和 \`grep\` 检索项目里是否已经有相似的工具函数、组件、协议或约定；
   - 用 \`read_file\` 看依赖清单（如 \`package.json\`、\`pyproject.toml\`、\`go.mod\`），确认已有依赖能否直接满足需求。
3. **再查个人记录与外部资料**：
   - 若涉及历史方案或个人约定，用 \`search\` 查笔记和以前的对话；
   - 需要对比第三方库且可用联网搜索时，用 \`web_search\` / \`fetch_url\` 核对维护活跃度、体积、协议和已知坑点。
4. **四选一决策**：动手前先简短说明选择哪一种以及原因：
   - **直接复用**：现成函数或已装依赖就能用；
   - **扩展现有**：在已有模块上小幅增强，不另起炉灶；
   - **轻量组合**：组合 2–3 个现有积木完成；
   - **从零自写**：确实没有合适方案，或外部依赖过重，说明最小实现边界后再写。

> 改编自 affaan-m/ECC（MIT）· skills/search-first`,
  },
  {
    id: 'security-review',
    name: '代码安全审查',
    category: '安全与质量',
    upstream: 'security-review',
    description: '编写或审查登录鉴权、接口入参、SQL/命令拼接、文件读写、密钥配置或敏感数据处理代码时使用',
    body: `# 代码安全审查

针对改动范围（用 \`read_file\`、\`grep\` 或 \`git diff\` 查看）按以下 6 个安全面逐项核查，与当前改动无关的项简短注明不适用：

1. **密钥与凭据**：是否硬编码了 API Key、私钥、数据库口令或签名密钥；敏感配置是否通过环境变量/钥匙串读取；是否误将 \`.env\` 或凭据文件纳入提交。
2. **输入校验与路径安全**：所有外部入参是否做了类型、长度和枚举校验；文件读写路径是否防范 \`../\` 路径穿越、绝对路径覆盖和符号链接逃逸。
3. **注入风险**：
   - SQL 必须使用参数化查询或预编译语句，禁止字符串拼接变量；
   - 执行外部命令优先传参数数组，避免把用户输入拼进 shell 字符串；
   - 检查模板渲染、正则回溯（ReDoS）和动态代码执行风险。
4. **认证与越权**：敏感接口是否同时校验「是否登录」和「当前用户是否有权操作该资源」（防水平/垂直越权）；高危写操作是否有二次确认或防重放保护。
5. **Web 与传输边界**：动态 HTML / 富文本输出是否做了转义防 XSS；状态变更接口是否防范 CSRF；Cookie 是否按需设置 \`HttpOnly\`、\`Secure\`、\`SameSite\`。
6. **数据暴露与日志**：错误响应是否泄露内部堆栈、表结构或路径；日志里是否打出了令牌、手机号、身份证、原始凭据等敏感字段。

## 审查报告格式
按 **高危 / 中危 / 低危** 分级列出每个问题：
- 位置（\`文件路径:行号\`）
- 风险与触发方式（一句话说清怎么被利用）
- 具体修复建议（给出最小改动方向）

> 改编自 affaan-m/ECC（MIT）· skills/security-review`,
  },
  {
    id: 'api-design',
    name: '接口设计规范',
    category: '代码工程',
    upstream: 'api-design',
    description: '设计新的 HTTP/REST API、调整后端路由、定义请求响应格式或规范错误码时使用',
    body: `# 接口设计规范

设计或重构后端 API 时，先用 \`grep\` / \`read_file\` 对齐项目已有路由风格，再按以下清单把契约定清楚：

1. **资源与方法语义**：
   - 路径用清晰的名词表达资源层级，避免把动词堆满 URL（动作型操作可用明确子路径如 \`/cancel\`、\`/revert\`）；
   - \`GET\` 只读且无副作用，\`POST\` 创建或触发动作，\`PUT\` 整段替换，\`PATCH\` 局部更新，\`DELETE\` 删除。
2. **HTTP 状态码**：
   - 成功：\`200\`（查询/更新）、\`201\`（新建）、\`204\`（无返回体）；
   - 客户端错误：\`400\` / \`422\`（参数校验失败）、\`401\`（未认证）、\`403\`（无权限）、\`404\`（不存在）、\`409\`（状态冲突/重复）、\`429\`（限流）；
   - 服务端错误：\`500\` / \`503\`（不向客户端暴露内部异常细节）。
3. **统一响应与错误体**：沿用项目现有的响应包装和错误结构；错误信息对调用方友好且可定位，避免模糊的「操作失败」。
4. **集合查询**：可能持续增长的列表接口必须带分页（优先游标分页，或明确 \`limit\` 上限与默认值），过滤和排序字段走白名单。
5. **幂等与并发**：创建、扣费、状态流转等易重试接口考虑幂等保护或乐观锁/条件更新，避免重复提交产生脏数据。
6. **向后兼容**：尽量采用「只增不改」的演进策略；删字段、改类型或改含义前先确认所有调用方和前端代码。

> 改编自 affaan-m/ECC（MIT）· skills/api-design`,
  },
  {
    id: 'database-migrations',
    name: '数据库安全变更',
    category: '运维与数据',
    upstream: 'database-migrations',
    description: '修改 MySQL 或 PostgreSQL 表结构、加索引、编写迁移脚本或批量订正线上数据时使用',
    body: `# 数据库安全变更

在编写迁移脚本或通过数据库工具直接操作 MySQL / PostgreSQL 时，坚持「先查清、不锁表、可回滚」原则：

1. **先摸清现状**：
   - 先用 \`db_schema\`（或读迁移文件）看清表结构、现有索引、外键和约束，不要凭印象猜列名；
   - 核对当前是测试库还是生产库，大表先用 \`SELECT COUNT(*)\` 评估行数规模。
2. **结构变更与数据迁移分离**：
   - DDL（建表、加列、建索引）和大批量数据回填拆成独立步骤，不要塞进同一个长事务里占锁。
3. **避免线上长时间锁表**：
   - **PostgreSQL**：给大表建索引优先用 \`CREATE INDEX CONCURRENTLY\`；加非空列先加可空列，回填完数据后再加 \`CHECK (...) NOT VALID\` 并执行 \`VALIDATE CONSTRAINT\`；
   - **MySQL**：注意大表 \`ALTER TABLE\` 的锁行为，批量 \`UPDATE\` / \`DELETE\` 按主键范围分批执行并带 \`LIMIT\`，每批确认影响行数。
4. **向后兼容（扩展 → 迁移 → 收缩）**：
   - 改列名、拆表或删列时，分阶段发布：先新增兼容结构并双写/回填 → 切换应用读取新结构 → 确认稳定后再清理旧列。
5. **回滚与核验**：
   - 执行前先写好对应的回滚方案和验证 SQL；
   - 数据订正前先用 \`SELECT\` 核对精确命中行，执行后再复查关键指标。

> 改编自 affaan-m/ECC（MIT）· skills/database-migrations`,
  },
  {
    id: 'deployment-patterns',
    name: '上线与服务器变更',
    category: '运维与数据',
    upstream: 'deployment-patterns',
    description: '在服务器上部署应用、修改 Nginx/Systemd/Docker/环境变量配置或排查发布故障时使用',
    body: `# 上线与服务器变更

操作远程服务器（尤其是生产环境）或制定发布方案时，按以下节奏推进，确保每一步可验证、出问题可立刻恢复：

1. **先确认环境与基线**：
   - 先确认目标服务器是测试环境还是生产环境；
   - 用只读命令（\`server_run\`）记录变更前基线：当前运行版本/镜像、服务状态、监听端口、磁盘空间和最近错误日志。
2. **变更前备好退路**：
   - 明确本次变更的回滚办法（上一版镜像/产物路径、配置文件备份位置）；
   - 改配置文件优先用 \`server_edit_file\` 并提供 \`check_command\`（如 \`nginx -t\`、\`sshd -t\`、\`caddy validate\`），语法检查不通过会自动回滚。
3. **小步执行、逐项确认**：
   - 一次只做一个独立动作（例如先更新配置并校验，再平滑 reload，不要把改配置、重启和清缓存混在一条长命令里）；
   - 涉及环境变量、端口或数据库连接的改动，先确认依赖服务可达再切换流量。
4. **发布后健康检查**：
   - 检查进程/容器状态与重启次数；
   - 验证健康检查接口或核心业务入口返回正常；
   - 观察几分钟内的新增日志，确认无异常报错飙升或资源告警。
5. **故障优先恢复**：若发现服务不可用或报错激增，优先按回滚路径恢复现场，再分析日志定位根因。

> 改编自 affaan-m/ECC（MIT）· skills/deployment-patterns`,
  },
];

export const SKILL_PRESETS: SkillPreset[] = RAW_PRESETS.map((p) => ({
  ...p,
  source: SOURCE,
  bodyTokens: estimateTokens(p.body),
  residentTokens: estimateTokens(`- ${p.name}：${p.description}`),
}));

export function findPreset(id: string): SkillPreset | undefined {
  return SKILL_PRESETS.find((p) => p.id === id);
}
