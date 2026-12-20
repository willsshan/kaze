import type { AgentTool } from '@earendil-works/pi-agent-core';
import { Type } from 'typebox';
import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { ApprovalRequest } from '../agent/approvals.ts';
import { gitDestinations } from '../agent/git-intent.ts';
import { failureKind } from '../agent/loop-guard.ts';
import type { PushedBranch } from './forge.ts';
import type { Workspace } from './workspace.ts';
import { git, gitCommit, gitStatus } from './git.ts';

const branch = Type.Optional(Type.String({ description: '目标分支，默认当前分支。新仓库默认 main。' }));
const destination = {
  remote: Type.Optional(Type.String({ description: '远端名，默认 origin' })),
  url: Type.Optional(Type.String({ description: '仅填用户明确指定的无凭据仓库地址，不得猜测' })),
};
const message = Type.String({ minLength: 1, maxLength: 4000 });
const paths = Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description: '明确选择的改动文件，相对路径，不支持目录和通配符' });
const specs = [
  ['git_status', '检查当前项目 Git 状态、分支、远端名和改动清单，不联网', {}],
  ['git_init', '在当前非仓库项目初始化 Git', { branch }],
  ['git_remote', '添加指定远端，不修改已有地址', { ...destination, url: Type.String() }],
  ['git_commit', '只提交所选文件，保留其他暂存项', { paths, message }],
  ['git_pull', '仅快进拉取当前分支已配置的上游', {}],
  ['git_push', '推送当前 HEAD 到指定远端，不提交、不强推', { ...destination, branch }],
  ['git_publish', '发布当前项目，按需初始化、添加远端、提交所选文件并推送。已有提交可省略 paths 和 message', {
    ...destination, branch, paths: Type.Optional(paths), message: Type.Optional(message),
  }],
] as const;

type Input = { remote?: string; url?: string; branch?: string; paths?: string[]; message?: string };
type Context = {
  workspace: Workspace;
  request: () => string;
  onCommitted?: () => void;
  onPushed?: (result: PushedBranch) => void;
  confirm: (req: ApprovalRequest, signal?: AbortSignal) => Promise<boolean>;
};

class Blocked extends Error {}
function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Blocked(reason);
}

function validUrl(value: string) {
  if (/[\x00-\x1f?#]/.test(value)) return false;
  if (isAbsolute(value)) return true;
  if (/^git@[\w.-]+:[\w./-]+$/.test(value)) return true;
  try {
    const u = new URL(value);
    return !u.password && (u.protocol === 'https:' && !u.username || u.protocol === 'ssh:' && (!u.username || u.username === 'git'));
  } catch { return false; }
}

const reasons = {
  auth: '认证或仓库权限不足，请检查该远端的访问权限。',
  network: '无法连接指定远端，请检查地址和网络。',
  diverged: '远端有不同提交，无法快进。需要先确认如何处理分叉。',
};

/** 所有参数使用 execFile 单独传递。诊断不向模型回传可能含凭据的原始 Git 错误。 */
export function gitTools(ctx: Context): AgentTool[] {
  const ws = ctx.workspace;
  const root = ws.root;
  return specs.map(([name, description, schema]) => ({
    name, description, label: description, parameters: Type.Object(schema, { additionalProperties: false }), executionMode: 'sequential',
    async execute(_, rawInput, signal) {
      const input = rawInput as Input;
      const steps: string[] = [];
      let stage = '检查项目';
      const result = (text: string, details: Record<string, unknown> = {}) => ({
        content: [{ type: 'text' as const, text: [...steps, text].join('\n') }], details,
      });
      const run = (args: string[], timeout?: number) => git(root, args, timeout, undefined, signal);
      const required = async (args: string[], timeout?: number) => {
        const r = await run(args, timeout);
        if (!r.ok) throw new Error(r.stderr);
        return r.stdout.trim();
      };
      const repo = async () => {
        const top = await run(['rev-parse', '--show-toplevel']);
        // Windows 临时目录可能使用 RUNNER~1 这样的短路径，Git 返回的则是长路径。
        // 两端都由系统解析为最终路径，仍要求绑定的目录就是仓库根目录。
        if (top.ok) check(realpathSync.native(top.stdout.trim()) === realpathSync.native(root), '工作文件夹是其他仓库的子目录，请绑定仓库根目录。');
        else check(!existsSync(join(root, '.git')) && /not a git repository/i.test(top.stderr), '无法确认仓库状态。');
        return top.ok;
      };
      const head = async () => (await run(['rev-parse', '--verify', 'HEAD'])).stdout.trim();
      const currentBranch = async () => (await run(['symbolic-ref', '--short', 'HEAD'])).stdout.trim();
      let remoteState: string | undefined;
      const verifyRemotes = async () => {
        if (remoteState !== undefined)
          check(remoteState === await required(['remote', '-v']), '审批期间远端地址已变化，请重新确认。');
      };
      const approve = async (command: string) => {
        const sha = await head();
        const ref = await currentBranch();
        const ok = await ctx.confirm({ kind: 'command', command, cwd: '.', reason: description, prefix: name, once: 'git', why: stage }, signal);
        check(ok && !signal?.aborted, '操作未获授权或已取消。');
        check(await repo() && sha === await head() && ref === await currentBranch(), '审批期间仓库状态已变化，请重新确认。');
        await verifyRemotes();
      };
      try {
        check(!ws.computer && realpathSync(root) === root, '需要绑定有效的项目根目录。');
        const exists = await repo();
        const request = ctx.request();
        const urls = gitDestinations(request).remotes;
        // 远端名必须由用户单独点名，不能从仓库路径或工具自己生成的参数推断。
        const instruction = urls.reduce((text, addr) => text.replaceAll(addr, ' '), request);
        const namedRemotes = [...instruction.matchAll(/(?:git\s+remote\s+add|git\s+push|远端(?:名为|名|为)?|remote|添加名为|新增名为|推送到|推到|push to)\s+([\w.-]+)/gi)]
          .map(match => match[1]);
        if (name === 'git_status') {
          if (!exists) return result('当前项目尚未初始化 Git。');
          const { branch, upstream, ahead, behind, files } = await gitStatus(root, false);
          const remotes = await required(['remote']);
          // 只提供匹配结果，不把可能带凭据的地址或 .git/config 送入模型。
          let originMatches: boolean | undefined;
          if (urls.length === 1 && remotes.split('\n').includes('origin')) {
            const push = await required(['remote', 'get-url', '--push', '--all', 'origin']);
            originMatches = validUrl(push) && push === urls[0];
          }
          return result(JSON.stringify({ branch, upstream, ahead, behind, remotes, originMatches,
            warning: originMatches === false ? 'origin 与指定地址不一致。未明确点名其他远端时请立即停止并询问用户。' : undefined,
            total: files.length, files: files.slice(0, 200) }), {
            destinationConflict: originMatches === false && !namedRemotes.some(id => id !== 'origin'),
            modifiedPaths: files.filter(file => file.status === 'M').slice(0, 200).map(file => file.path),
          });
        }
        const publish = name === 'git_publish';
        const pushing = publish || name === 'git_push';
        const committing = name === 'git_commit' || publish && !!(input.paths || input.message);
        if (committing) {
          check(input.message?.trim() && input.paths?.length, '提交需要明确的文件清单和说明。');
          for (const path of input.paths) {
            check(!isAbsolute(path) && !/(^|[\\/])(\.\.?|\.git|\.ssh|\.env(?:\..*)?|id_rsa|id_ed25519)([\\/]|$)|\.(pem|key|p12|pfx)$|[\x00-\x1f]/i.test(path),
              '提交清单包含无效路径或可能的密钥文件，请重新选择。');
            const file = ws.resolve(path);
            check(file.rel === path && (exists || existsSync(file.abs)), '请核对要提交的项目文件。');
          }
        }
        const local = exists ? await currentBranch() : '';
        const tracking = local ? (await run(['config', '--get', 'branch.' + local + '.remote'])).stdout.trim() : '';
        const defaultRemote = tracking && tracking !== '.' && !input.url && !/\borigin\b/.test(request) ? tracking : 'origin';
        const remote = input.remote ?? defaultRemote;
        check(/^[\w][\w.-]*$/.test(remote), '远端名称无效。');
        const target = input.branch ?? (exists ? local : 'main');
        check(target && target !== 'HEAD' && !target.startsWith('-') && (await run(['check-ref-format', 'refs/heads/' + target])).ok, '请确认有效的分支名，不能使用分离的 HEAD。');
        if (pushing && input.branch && target !== (exists ? local : 'main')) {
          check(request.split(/[^\w./-]+/).includes(target), '目标分支与当前分支不同，请用户明确指定。');
        }
        if (name !== 'git_pull') {
          check(urls.length <= 1, '提供了多个可能的仓库地址，请明确本次推送目标。');
          check(urls.every(validUrl), '远端必须是无凭据的有效仓库地址。');
        }
        if (input.url !== undefined) check(validUrl(input.url) && (urls.includes(input.url) || isAbsolute(input.url) && request.split(/\s+/).includes(input.url)), '远端必须是用户明确指定的无凭据地址。');
        const remoteUrl = async (id: string, push: boolean) => {
          const value = await required(['remote', 'get-url', '--all', ...(push ? ['--push'] : []), id]);
          check(validUrl(value), '远端地址含凭据、存在多个目标或协议不受支持，请检查远端。');
          return value;
        };
        const intent = urls[0] ?? input.url;
        const named = namedRemotes.includes(remote);
        const conflict = '现有远端与用户指定地址不一致。请确认要使用的远端，未自动切换仓库或覆盖地址。';
        const guardDestination = async () => {
          remoteState = await required(['remote', '-v']);
          const names = (await required(['remote'])).split('\n').filter(Boolean);
          if (intent) {
            const primary = names.includes('origin') ? 'origin' : tracking && names.includes(tracking) ? tracking : names[0];
            const selected = names.includes(remote) ? remote : undefined;
            if (primary && (!named || remote === primary)) {
              check(await remoteUrl(primary, true) === intent, conflict);
              check(selected || remote === primary, conflict);
            }
            if (selected) check(await remoteUrl(selected, true) === intent, conflict);
          }
          await verifyRemotes();
        };
        if (exists && name !== 'git_pull' && (intent || pushing || name === 'git_remote')) await guardDestination();
        check(remote === defaultRemote || named, '请明确指定目标远端，不能自行切换仓库。');
        if (!exists) {
          check(name === 'git_init' || publish && committing && input.url, '请先初始化 Git。首次发布需要仓库地址、提交说明和文件清单。');
          stage = '初始化当前项目';
          const ok = await ctx.confirm({ kind: 'command', command: 'git init -b ' + target, cwd: '.', prefix: name, once: 'git', reason: description, why: stage }, signal);
          check(ok && !signal?.aborted && !await repo(), '未获授权或目录状态已变化。');
          await required(['init', '-b', target]);
          steps.push('已初始化 ' + target);
          await guardDestination();
        }
        if (name === 'git_init') return result(exists ? '已有 Git 仓库，未重新初始化。' : '初始化完成。');
        check(!exists || local, '请先切换到本地分支。');
        if (name === 'git_pull') {
          stage = '快进拉取';
          const ref = local;
          const id = (await run(['config', '--get', 'branch.' + ref + '.remote'])).stdout.trim();
          const merge = (await run(['config', '--get', 'branch.' + ref + '.merge'])).stdout.trim();
          check(/^[\w][\w.-]*$/.test(id) && merge.startsWith('refs/heads/'), '没有可拉取的上游分支。');
          const url = await remoteUrl(id, false);
          await approve('git pull --ff-only ' + url + ' ' + merge);
          check(url === await remoteUrl(id, false), '远端已变化。');
          await required(['pull', '--ff-only', '--no-rebase', '--no-autostash', '--no-recurse-submodules', '--', id, merge], 90_000);
          return result('已快进同步 ' + id + '/' + merge.slice(11));
        }
        let url = '';
        if (pushing || name === 'git_remote') {
          const known = (await required(['remote'])).split('\n').includes(remote);
          if (!known) {
            check(input.url && (publish || name === 'git_remote'), '远端不存在，请确认地址后添加远端。');
            stage = '添加远端';
            await approve('git remote add ' + remote + ' ' + input.url);
            await required(['remote', 'add', '--', remote, input.url]);
            steps.push('已添加远端 ' + remote);
            await guardDestination();
          }
          url = await remoteUrl(remote, true);
          check((!input.url || input.url === url) && (!urls.length || urls.includes(url)), '远端与用户指定地址不一致，未覆盖原配置。');
          check((await run(['config', '--bool', 'remote.' + remote + '.mirror'])).stdout.trim() !== 'true', '禁止镜像推送。');
          if (!pushing) return result('已确认远端 ' + remote);
        }
        if (committing) {
          stage = '提交所选文件';
          await approve('git commit --only -m ' + JSON.stringify(input.message) + ' -- ' + JSON.stringify(input.paths));
          const commit = await gitCommit(root, input.message!, input.paths!);
          ctx.onCommitted?.();
          steps.push('已提交 ' + commit.sha);
        }
        if (!pushing) return result('提交完成。');
        stage = '推送到指定远端';
        const sha = await head();
        check(sha, '当前没有提交可推送。');
        const ref = 'HEAD:refs/heads/' + target;
        await approve('git push ' + remote + ' ' + ref + '\n' + url + '\n' + sha);
        check(sha === await head() && url === await remoteUrl(remote, true), '提交或推送地址已变化。');
        check((await run(['config', '--bool', 'remote.' + remote + '.mirror'])).stdout.trim() !== 'true', '禁止镜像推送。');
        const setUpstream = !tracking && (!exists || target === local);
        await required(['push', '--no-follow-tags', '--recurse-submodules=no', ...(setUpstream ? ['-u'] : []), '--', remote, ref], 90_000);
        ctx.onPushed?.({ remote, url, branch: target, sha });
        return result('已推送 ' + sha.slice(0, 12) + ' 到 ' + remote + '/' + target, { pushed: true });
      } catch (e) {
        const raw = (e as Error).message;
        const kind = failureKind(raw);
        const why = e instanceof Blocked ? raw : kind ? reasons[kind] : /identity unknown|tell me who you are/i.test(raw) ? '缺少 Git 提交身份，请配置后再试。' : 'Git 操作失败，请检查当前仓库和分支状态。';
        return result(stage + '未完成。' + why, { failed: true, kind: kind ?? 'git', terminal: true });
      }
    },
  }));
}
