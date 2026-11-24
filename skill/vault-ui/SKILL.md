---
name: vault-ui
description: 用户要求在当前 AI 客户端内打开 Obsidian 原版编辑器、浏览本地 Obsidian 笔记库或编辑指定 Markdown 笔记时使用。
---

以当前项目目录或用户指定的目录作为 vault。用户指定笔记时，用相对库根目录的文件名调用 CLI，保留空格和中文。用户要求先整理内容时，先保存 Markdown，再打开它。

```sh
"$HOME/.local/bin/vault-ui" connect --vault "$vault" --file "$file" --json
```

只打开库时省略 `--file`。读取成功输出里的 `url`。在 WorkBuddy 里，用内置 `present_files` 把这个 HTTP URL 作为 files 中的唯一项目，cwd 传 vault 的绝对路径；按当前工具 schema 填写说明。其他客户端可用内置浏览器打开这个 URL。回复时附上可点击链接。没有内置预览能力时直接给链接。不要生成静态 HTML 或启动系统浏览器。

服务尚未启动时，把 `connect` 返回的完整终端命令放在代码块里，请用户在系统终端运行后回到当前对话。WorkBuddy 只执行 `connect`，也不要在聊天任务里代为运行 `open` 或 `serve`。如果 CLI 提示无法读取资源或笔记，或用户反馈侧栏一直空白，请提示用户先保存仍可编辑的笔记，再从系统终端对同一个库运行 `vault-ui stop` 和 `vault-ui open`。服务由系统终端启动后，重新用 `connect` 获取链接并打开侧栏。

用户要求停止时，运行 `"$HOME/.local/bin/vault-ui" stop --vault "$vault"`。重新整理面板中编辑过的内容前，先从磁盘重读文件。
