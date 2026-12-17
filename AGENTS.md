# AGENTS.md

## 技术栈

Node.js 24+、npm、原生 HTML/CSS/JavaScript、Node 内置 SQLite、FFmpeg 和 ffprobe。

## 目录

- `public/` 存放用户工作台、管理后台和浏览器录音、字幕、词表模块。
- `server/` 存放 HTTP 服务、转写队列、SQLite、实时识别和统计。
- `test/` 存放回归测试及样本。新增测试入口后将它接入 `npm test`。
- `deploy/` 存放 Nginx 和 systemd 配置。
- `docs/` 存放功能地图和纠错台账。

## 验证

先运行 `npm ci`，再运行 `npm run verify`。本地启动用 `npm start`，默认端口 8080。天翼 AI 的服务端配置见 `.env.example`，原有转写使用 `SILICONFLOW_TRANSCRIPTION_API_KEY`。

PR 附验证命令和输出。界面改动附操作路径和截图，数据改动附读回结果。

## 协作

- 一个 PR 聚焦一项改动，说明沿用仓库的 PR 模板。作者交付自测证据，由另一人或另一个 agent 复验。
- 涉及用户流程的改动同步更新 [功能地图](docs/功能地图.md)。
- 被打回的问题记入 [纠错台账](docs/纠错台账.md)。同类问题第二次出现时，为真实失败建立可复现的机器检查或调整架构，并在台账中链接检查。
