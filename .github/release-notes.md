## 这个版本的新东西

- **GitHub / GitLab PR & CI 远程全链路闭环**：标题栏 Git 胶囊新增关联 `#PR编号` 与实时 CI 状态指示点；升级双栏 `Git · PR · CI · Review` 工作台，支持一键推送分支创建 PR/MR（或让 Kaze 总结改动提 PR）、直接预览失败的 Actions / GitLab CI 日志并一键唤起 Kaze 定位修复、查看带代码行坐标的 Review 评论并在面板内或交给 Kaze 修改回复，以及支持独立 Git Worktree 环境下安全合并上线（`Squash / Merge / Rebase`）。
- **新增 5 个原生 PR / CI 协同工具**：内置 `pr_view`、`ci_logs`（只读并发，在规划模式与只读子 Agent 中同样可用）以及受审批门禁保护的 `pr_create`、`pr_comment`、`pr_merge`，打通从本地 Worktree 编码到合并上线的最后一公里。

## 下载

| 系统 | 文件 |
|---|---|
| macOS（Apple 芯片） | `Kaze-*-arm64.dmg` |
| Windows 10 / 11（64 位） | `Kaze-Setup-*-x64.exe` |

## 第一次打开

安装包还没有签名，系统会拦一下：

- **macOS**：打开 dmg，把 Kaze 拖进「应用程序」。第一次打开如果提示「无法验证开发者」，到「系统设置 → 隐私与安全性」里点「仍要打开」。
- **Windows**：出现「Windows 已保护你的电脑」时，点「更多信息 → 仍要运行」。手动升级前先在右下角托盘里右键 Kaze 选「退出」，再安装。

打开后按引导连接一家模型服务（填 API Key）、选择笔记文件夹就能用。

两个安装包都在 GitHub 的 macOS 和 Windows 机器上真的装上、打开测过。
