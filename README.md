# agent-bridge

在 Telegram 里使用 **OpenAI Codex** 和 **Claude Code**：手机发消息，电脑上的 agent 干活，进度、工具调用和结果都以普通消息发回来。

- Codex / Claude Code 随时切换，各自保留会话；每个聊天或话题独立会话
- 按钮菜单操作，支持语音、图片、文件输入，生成的文件自动发回
- 🆕 新会话 → 嘉立创EDA工程：一键用默认提示词开工（原理图 + PCB，检查 DRC/DFM）
- 只有白名单里的 Telegram 用户能使用

## 让 agent 帮你安装

把下面这段话复制给 Claude Code 或 Codex：

```text
请帮我安装 agent-bridge（https://github.com/keeqin/agent-bridge）：
1. 确认 Node.js ≥ 22，然后 git clone 仓库，进入目录运行 npm install && npm run build。
2. 复制 .env.example 为 .env，问我要 Telegram bot token（在 @BotFather 创建）和我的 Telegram 用户 ID（可以问 @userinfobot），填到 TELEGRAM_BOT_TOKEN 和 TELEGRAM_ALLOWED_USER_IDS。
3. 问我是否使用 Claude Code；如果是，设置 ENABLE_CLAUDE_PROVIDER=true 并确认 claude 已登录。Codex 需确认 codex 已登录（或之后在 Telegram 里发 /login）。
4. 用 npm start 启动，告诉我去 Telegram 给 bot 发 /start 测试。如果我要开机自启，参考 launchd/ 目录配置。
```

## 手动安装

```bash
git clone https://github.com/keeqin/agent-bridge.git && cd agent-bridge
npm install && npm run build
cp .env.example .env   # 填 TELEGRAM_BOT_TOKEN 和 TELEGRAM_ALLOWED_USER_IDS
npm start
```

需要 Node.js 22+，以及已登录的 Codex CLI 和/或 Claude Code。全部配置项见 [.env.example](.env.example)，也可以用 `docker compose up --build` 运行。

## 安全

白名单里的人可以在你的电脑上运行 coding agent。只把自己的用户 ID 加进去，保管好 bot token，优先用默认的 `workspace-write` 沙盒。

## 开发

```bash
npm run dev     # tsx 直接运行
npm test        # vitest
```

## 致谢与许可

基于 [TeleCode](https://github.com/anthonytrance/TeleCode)（源自 Benedict Evert 的 [TeleCodex](https://github.com/benedict2310/telecodex)）。MIT 许可，见 [LICENSE](LICENSE)。
