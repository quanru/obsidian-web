# Obsidian Web

`vault-ui` 提供一个由 AI 客户端内置浏览器打开的本机 URL。页面直接加载用户本机 Obsidian 安装中的原版前端。浏览器兼容层提供编辑器启动、文件读写和插件加载所需的部分 Electron、Node 接口。Node 服务只监听 `127.0.0.1`，编辑直接写回选定的笔记库。

## 安装

需要 Node.js 22.16 或更新版本、npm 和已安装的 WorkBuddy。macOS 用户请先安装或更新本机 Obsidian 到 1.14.4，再从仓库根目录运行：

```sh
./install.mjs
```

安装会读取本机 Obsidian 的 ASAR、准备运行时，并把 CLI 和 Skill 分别链接到 `~/.local/bin/vault-ui` 和 `~/.workbuddy/skills/vault-ui`。首次准备会从 npm 获取构建依赖。安装完成后保留这个仓库目录，再打开 WorkBuddy 的新对话。终端里可直接调用 `~/.local/bin/vault-ui`。

可以把其他位置的本机 ASAR 路径传给 `./install.mjs`。运行时默认放在 `~/.local/share/vault-ui`，可用 `VAULT_UI_HOME` 指定。安装验收可以用 `VAULT_UI_BIN_DIR` 和 `VAULT_UI_WORKBUDDY_SKILL_DIR` 指定隔离的链接目录。重复安装会复用指向当前工程的入口，已被其他文件占用的位置会报出具体路径。

安装只准备本机文件。CLI 首次打开笔记时才启动服务。如果本机安装了开发资源闸门，CLI 会使用它启动服务。可运行 `node --test request-url.test.cjs markdown-write.test.cjs` 检查联网兼容层和保存冲突保护。

## 使用

在 WorkBuddy 打开笔记库目录，输入「用 vault-ui 在旁边打开会议/项目周会.md」。如果服务尚未运行，WorkBuddy 会给出当前库的启动命令。把它复制到系统终端运行一次，再回到对话请 WorkBuddy 打开。之后 WorkBuddy 通过 `vault-ui connect` 复用正在运行的服务，在内置浏览器中打开笔记。同一个 URL 也可交给其他支持本机网页的 AI 客户端。

```sh
vault-ui open --vault "/path/to/Notes" --file "会议/项目周会.md" --json
vault-ui stop --vault "/path/to/Notes"
```

省略 `--file` 可打开整个库。系统终端中的 `open` 会启动或复用该库的服务。`connect` 只连接并检查已在运行的服务。首次载入已有社区插件的库时，Obsidian 会按原流程询问是否信任该库。服务跨对话运行，使用 `stop` 关闭。前台启动可用 `serve --vault <目录>`。

如果 WorkBuddy 提示服务无法读取文件，或侧栏打开后一直空白，请先保存这个库里仍可编辑的笔记，再在 macOS 系统终端运行上面的 `stop` 和 `open` 命令。把 `open` 返回的 URL 交给 WorkBuddy 在侧栏打开。部分 WorkBuddy 环境中，从对话启动的后台进程会在对话任务结束后失去文件访问。CLI 会在返回 URL 前检查前端资源及指定笔记是否可读。

## 同时编辑与恢复

当浏览器保存一篇读过的 Markdown 笔记时，服务会核对本次保存依据的文件版本。若此时磁盘内容已经改变，原文件会保留，网页改动另存到运行时目录的 `sessions/<会话>/conflicts/`。Obsidian 的保存提示会显示恢复副本的绝对路径。可打开副本，取回需要的段落后再合并。

这项检查覆盖浏览器发出的已读取笔记保存请求。原生 Obsidian 和外部写入工具仍各自管理保存。多人或多工具同时写同一个文件时，应保留版本历史。

## 插件联网

内嵌版通过本机服务实现 Obsidian 的 `requestUrl`。默认允许 LifeOS 主备服务域名，支持原样返回 HTTP 状态、响应头和二进制正文。连接自定义 CalDAV 或其他插件服务时，可在启动命令中通过 `VAULT_UI_NETWORK_ORIGINS` 添加以逗号分隔的来源。已运行的服务继续使用启动时的来源配置。

```sh
VAULT_UI_NETWORK_ORIGINS=https://calendar.example.com vault-ui open --vault "/path/to/Notes" --json
```

配置只接受来源，包含协议、主机和可选端口。HTTP 仅用于本机回环地址。请求使用显式传入的认证头，不携带浏览器 Cookie，并只跟随同源重定向。

## MVP 范围

- 支持真实库的同步、Promise 和回调式文件调用。文件变更按一秒间隔检测，支持监听子目录。AI 和用户同时编辑同一文件时没有自动合并。
- 纯文本粘贴使用浏览器剪贴板，权限取决于内置浏览器。
- Obsidian 的设置等弹窗在面板内显示。原生子窗口、系统钥匙串、外部进程和 Electron 原生模块暂未接入。
- 只加载可信的库和插件。页面可读写选中的库，符号链接跳过。
- 运行环境取用户本机安装文件。请按 Obsidian 的分发条款使用这些文件。当前准备脚本面向 macOS 和 Linux。
