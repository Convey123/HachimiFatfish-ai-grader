# 智学网 AI 阅卷助手

一个面向 **智学网主观题阅卷页** 的 Windows + Edge 辅助工具：浏览器扩展读取答题卡图片，本机服务调用大模型判分，扩展自动填分并提交，同时生成各空得分、错因分析和 Excel 数据导出。

现在提供两个并行版本：

| 版本 | 判分通道 | 需要准备 | 源码目录 |
| --- | --- | --- | --- |
| **DeepSeek Harness 版**（推荐） | 本机 DeepSeek Harness 内置的 DSH SDK 服务 | 已安装并登录 DeepSeek Harness 桌面端，无需填写 API Key | [`dsh/`](dsh/) |
| **WorkBuddy 积分版** | WorkBuddy 本机通道 | 已安装并登录 WorkBuddy 桌面端，判分消耗 WorkBuddy 积分 | [`workbuddy/`](workbuddy/) |

两版功能、设置页和扩展界面一致，按本机已安装的 AI 客户端选择其一即可。**两版使用同一个本地端口 17891，请勿同时启动。**

> AI 判分只是辅助，务必在智学网「阅卷记录」中抽查分数，必要时手动修改。错判责任由签字教师承担。

## 界面预览

<table>
<tr>
<td><img src="screenshots/panel.png" alt="阅卷面板" width="420"></td>
<td><img src="screenshots/config.png" alt="题目设置" width="420"></td>
</tr>
<tr>
<td align="center">阅卷面板：当前题号、得分、进度与问题卷</td>
<td align="center">题目设置：上传试卷/答案，核对后保存</td>
</tr>
<tr>
<td><img src="screenshots/report.png" alt="批阅报告" width="420"></td>
<td><img src="screenshots/data.png" alt="批阅数据" width="420"></td>
</tr>
<tr>
<td align="center">批阅分析报告</td>
<td align="center">各空得分与错因数据</td>
</tr>
</table>

## 功能特点

- **自动阅卷**：自动读答题卡图片 → 判分 → 填分 → 提交分数 → 等下一份；支持「测试」只判分、不提交。
- **题号防错**：开始前和每判一份前校验阅卷页当前题号，不一致会暂停，避免把别的题判错或填错分。
- **停止方式**：按页面「初评已阅量/任务量」自动停止，或手动限定份数。
- **批阅分析**：逐空平均分、得分率、零分/满分人数、错因归纳与讲评建议；可导出 Excel（总览 / 各空得分 / 错因分析 / 高频错答 / 逐份记录）。
- **问题卷**：只列出模型拿不准的题，标明份号、题号和原因（识别不清 / 判分存疑 / 依据缺失）。
- **记录管理**：设置页可打包备份记录、原图和报告，也可清理 30 天前的答题卡原图。
- **本地服务**：只监听 `127.0.0.1:17891`，不暴露到局域网；扩展只与该本地服务通信。
- **DeepSeek Harness 版隐私细节**：每次判分使用独立的临时 DSH 会话目录，调用结束即清理，不会在 DSH 会话记录里留下答题卡。

## 下载与安装

在 **GitHub Releases** 下载对应版本的压缩包（不要下载 Source code），发布说明见 [`RELEASE_NOTES.md`](RELEASE_NOTES.md)：

- `zhixue-ai-grader-dsh-v1.7.1.zip`：DeepSeek Harness 版
- `zhixue-ai-grader-workbuddy-v1.7.1.zip`：WorkBuddy 积分版

两个发布包都自带 `node\node.exe`，解压后即可运行。

### DeepSeek Harness 版

1. 安装并登录 **DeepSeek Harness 桌面端**（登录 DeepSeek 账号）。
2. 把 `zhixue-ai-grader-dsh-v1.7.1.zip` 解压到固定文件夹，例如 `D:\ai-yuejuan`，不要直接在压缩包里运行。
3. 双击 `start-server.bat`，保持黑窗口开启。打开 `http://127.0.0.1:17891/health`，看到 `"ok":true` 且 `"ready":true` 即正常。
4. Edge 打开 `edge://extensions` → 开启「开发人员模式」→「加载解压缩的扩展」→ 选择解压目录里的 `zhixue-extension` 文件夹。
5. 打开 `http://127.0.0.1:17891/config` 设置题目、标准答案与给分细则，核对后保存。
6. 打开智学网阅卷页并刷新，右下角出现面板。先点「测试」核对，再点「开始」。

完整说明见 [`dsh/使用说明书.html`](dsh/使用说明书.html)，给 AI 助手的安装规约见 [`dsh/AGENTS.md`](dsh/AGENTS.md)。

### WorkBuddy 积分版

1. 安装、登录并运行 **WorkBuddy 桌面端**。
2. 把 `zhixue-ai-grader-workbuddy-v1.7.1.zip` 解压到固定文件夹，例如 `D:\ai-yuejuan`。
3. 双击 `start-server.bat`，打开 `http://127.0.0.1:17891/health`，看到 `"ok":true` 即正常。
4. 在 Edge 的 `edge://extensions` 中手动「加载解压缩的扩展」，选择 `zhixue-extension` 文件夹。
5. 打开 `http://127.0.0.1:17891/config` 设置题目并保存，再刷新智学网阅卷页，先「测试」再「开始」。

完整说明见 [`workbuddy/使用说明书.html`](workbuddy/使用说明书.html)，给 AI 助手的安装规约见 [`workbuddy/AGENTS.md`](workbuddy/AGENTS.md)。

## 工作原理与数据说明

- 本地服务（`zx_grade_server.mjs`）运行在 Windows 上，通过 Edge 扩展与智学网阅卷页配合，只监听 `127.0.0.1:17891`。
- 判分所需的答题卡图片、题目原文、标准答案和评分规则会发送到对应版本的模型服务（DeepSeek 账号对应的模型服务或 WorkBuddy 的模型服务）进行处理，**不是本地离线推理**，因此需要联网和有效登录。
- 判分记录、答题卡原图和报告保存在解压目录的 `zx_records.jsonl`、`zx_records\`、`zx_reports\` 中；可在设置页备份，或删除这些文件自行清理。
- 本项目自身不收集遥测数据；DeepSeek Harness 版的 DSH 会话日志上传与 OTel 遥测插件已关闭，每次调用使用独立临时目录并在结束后删除。
- 请遵守所在学校和智学网的使用规定，不要将学生答题卡、成绩数据用于未经授权的用途。

## 常见问题

- **右下角没有面板**：确认本地服务正在运行；到 `edge://extensions` 对本扩展点「重新加载」，再刷新阅卷页。
- **面板报「本地服务 502」**：确认黑窗口在运行且 DeepSeek Harness 已登录（或 WorkBuddy 已登录运行），查看同目录 `zx_grade_server.log`；必要时双击 `stop-server.bat` 后重新启动。
- **`/health` 显示 `ready:false`**：看 `dshError` 或日志。DeepSeek Harness 版通常是未安装、未登录或登录失效。
- **图片链接过期**：答题卡图片链接约 3 分钟过期，按 F5 刷新阅卷页后立刻点「测试」或「开始」。
- **想看每一份再决定是否提交**：只用「测试」按钮，不点「开始」。

## 仓库结构

```text
.
├─ dsh/                    DeepSeek Harness 版源码（发布时生成 zip）
├─ workbuddy/              WorkBuddy 积分版源码（发布时生成 zip）
├─ screenshots/            README 截图
├─ licenses/               随发布包分发的第三方许可证（Node.js、PDF.js）
├─ dist/                   本地生成的两个发布 zip（不提交到 Git）
├─ README.md
├─ RELEASE_NOTES.md
├─ THIRD-PARTY-NOTICES.md
└─ LICENSE
```

源码运行需要 Node.js 22 及以上版本；发布压缩包已自带 `node\node.exe`。

```powershell
# 在 dsh 或 workbuddy 目录下
node .\zx_grade_server.mjs
```

## 版本与许可

- 当前版本：v1.7.1（DeepSeek Harness 版与 WorkBuddy 积分版并行）。
- 本项目采用 [MIT License](LICENSE)。
- 随发布包分发的第三方组件见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。

## 说明

- 只支持 Windows + Edge 浏览器。
- 默认带化学通用评分规则，其他学科可自行填写题目、答案与给分细则。
- 本工具与智学网、DeepSeek、WorkBuddy 官方无隶属关系。
