## 这个版本的新东西

- **修复自建 GitLab（`glab`）自定义域名识别与登录校验**：支持不含 `gitlab` 关键字的自建域名（如 `git.example.com`），自动结合 `glab-cli/config.yml`、`.gitlab-ci.yml` 与 `glab auth status` 输出识别平台；兼容默认 `gitlab.com` 未登录导致 `glab auth status` 返回非零退出码以及旧版 `glab` 不支持 `--hostname` 的情况，并为所有 `glab` 操作自动透传 `GITLAB_HOST`。
- **优化「重新检测」刷新与诊断反馈**：点击 Git / PR 面板中的「重新检测」时强制刷新 `PATH` 并扫描 macOS / Linux / Windows 常见 `glab` / `gh` 安装路径（中途安装后无需重启 Kaze），新增检测中状态、上次检测时间与详细 CLI 诊断提示。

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
