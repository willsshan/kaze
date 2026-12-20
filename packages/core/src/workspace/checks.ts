// 只识别能由最终退出码证明成功的前台检查。不解释任意 shell 语法。
export type Check = 'test' | 'build' | 'lint' | 'typecheck';
// 用户要求跳过检查时，带参数、管道或重定向的尝试也应拦住，不能只匹配能采信的证据。
export function attemptsCheck(command: string) {
  return /(?:^|[\s;&|()])(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|typecheck|lint|build)|node\s+(?:--test|(?:\.\/)?(?:test|check|verify)\.[cm]?js)|pytest|(?:go|cargo|mvn|\.\/mvnw)\s+test|vitest|jest|tsc|eslint)\b/i.test(
    command,
  );
}
function single(cmd: string): Check | undefined {
  if (
    !/^[a-zA-Z0-9@_./: =,+-]+$/.test(cmd) ||
    /(?:^| )(?:(?:--(?:help|version|dry-run|watch(?:All)?|listTests|list|collect-only|if-present|ignore-scripts|showConfig|passWithNoTests|no-run|workspace|workspaces|prefix|cwd|dir|filter|skipTests|testNamePattern|exec|script-shell))|-[hvVwC]|-D(?:skipTests|maven\.test\.skip)|(?:-run|-list))(?:\b|=)/i.test(
      cmd,
    )
  )
    return;
  const pm = /^(?:npm|pnpm|yarn|bun) (?:run )?(test|typecheck|lint|build)(?: |$)/.exec(cmd);
  if (pm) return pm[1] as Check;
  if (
    /^(?:(?:node --test|pytest|python3? -m pytest|go test|cargo test|mvn test|\.\/mvnw test|vitest run|jest)(?: |$)|node (?:\.\/)?(?:test|check|verify)\.[cm]?js$)/.test(
      cmd,
    )
  )
    return 'test';
  if (/^tsc --noEmit(?: |$)/.test(cmd)) return 'typecheck';
  if (/^eslint(?: |$)/.test(cmd)) return 'lint';
}

export function checkPlan(command: string) {
  if (command.length > 2048 || /[^\x20-\x7e]/.test(command)) return;
  const parts = command.trim().split(/\s*&&\s*/);
  if (parts.length > 8) return;
  const marker = parts.length > 1 ? /^echo +(?:(["']?)(OK|PASS|PASSED|SUCCESS)\1)$/i.exec(parts.at(-1)!) : null;
  if (marker) parts.pop();
  const steps: { command: string; kind: Check }[] = [];
  for (const part of parts) {
    const kind = single(part);
    if (!kind) return;
    steps.push({ command: part, kind });
  }
  return { steps, marker: marker?.[2] };
}

export function checkKind(command: string) {
  const plan = checkPlan(command);
  return plan?.steps.length === 1 ? plan.steps[0].kind : undefined;
}

/** 回显不是额外权限。只执行原始检查，在成功时由宿主追加固定标记，兼容 Windows PowerShell。 */
export function withSuccessMarker(command: string) {
  const plan = checkPlan(command);
  if (plan?.steps.length === 1 && plan.marker) return { command: plan.steps[0].command, marker: plan.marker };
}
