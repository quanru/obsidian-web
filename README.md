# Obsidian Web

`vault-ui` 提供一个由 AI 客户端内置浏览器打开的本机 URL。页面直接加载用户本机 Obsidian 安装中的原版前端。浏览器兼容层提供编辑器启动、文件读写和插件加载所需的部分 Electron、Node 接口。Node 服务只监听 `127.0.0.1`，编辑直接写回选定的笔记库。

## 安装

需要 Node.js 22.16 或更新版本、npm 和本机 Obsidian 1.14.4 的 ASAR。准备脚本解包本机文件并构建兼容层，首次运行需要从 npm 取得构建依赖。以下命令从仓库根目录执行。运行时缓存默认在 `~/.local/share/vault-ui`，可用 `VAULT_UI_HOME` 指定其他目录。

```sh
./prepare.sh "$HOME/Library/Application Support/obsidian/obsidian-1.14.4.asar"
mkdir -p "$HOME/.local/bin" "$HOME/.workbuddy/skills"
ln -s "$PWD/vault-ui.mjs" "$HOME/.local/bin/vault-ui"
ln -s "$PWD/skill/vault-ui" "$HOME/.workbuddy/skills/vault-ui"
```

如果本机安装了开发资源闸门，CLI 会使用它启动服务。使用前可运行 `node --test request-url.test.cjs` 检查联网兼容层。

## 使用

在 WorkBuddy 打开笔记库目录，输入「用 vault-ui 在旁边打开会议/项目周会.md」。Skill 读取 CLI 返回的 URL，请求 WorkBuddy 的内置浏览器打开。同一个 URL 也可交给其他支持本机网页的 AI 客户端。

```sh
vault-ui open --vault "/path/to/Notes" --file "会议/项目周会.md" --json
vault-ui stop --vault "/path/to/Notes"
```

省略 `--file` 可打开整个库。重复打开同一个库会复用服务。首次载入已有社区插件的库时，Obsidian 会按原流程询问是否信任该库。服务跨对话运行，使用 `stop` 关闭。前台启动可用 `serve --vault <目录>`。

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
