# v1.7.1 — DeepSeek Harness 版 / WorkBuddy 版并行发布

智学网 AI 阅卷助手首次开源发布。仓库同时提供两个版本，功能、设置页与扩展界面一致，按本机已安装的 AI 客户端二选一。

## 发布包

| 文件 | 版本 | 判分通道 | 前置条件 |
| --- | --- | --- | --- |
| `zhixue-ai-grader-dsh-v1.7.1.zip` | DeepSeek Harness 版（推荐） | 本机 DeepSeek Harness 的 DSH SDK 服务 | 安装并登录 DeepSeek Harness 桌面端 |
| `zhixue-ai-grader-workbuddy-v1.7.1.zip` | WorkBuddy 积分版 | WorkBuddy 本机通道 | 安装并登录 WorkBuddy 桌面端 |

两个压缩包都自带 `node\node.exe`（Node.js 22.23.4）和第三方许可证，解压后即可运行。两版使用同一个本地端口 `17891`，请勿同时启动。

## 主要功能

- 自动读取答题卡图片 → 判分 → 填分 → 提交 → 等下一份；支持仅判分不提交的「测试」。
- 题号防错、自动/手动停止方式、问题卷、批阅分析报告、Excel 导出、记录备份与清理。
- DeepSeek Harness 版每次判分使用独立临时 DSH 会话目录，结束后立即清理；DSH 会话日志上传与 OTel 遥测已关闭。

## 安装（两个版本步骤相同）

1. 解压对应 zip 到固定目录（例如 `D:\ai-yuejuan`），不要直接在压缩包内运行。
2. 双击 `start-server.bat`，保持窗口开启；打开 `http://127.0.0.1:17891/health` 确认 `"ok":true`（DSH 版还需 `"ready":true`）。
3. Edge 打开 `edge://extensions` → 开启「开发人员模式」→「加载解压缩的扩展」→ 选择目录中的 `zhixue-extension` 文件夹。
4. 打开 `http://127.0.0.1:17891/config` 填写题目、标准答案和给分细则，核对后保存。
5. 打开智学网阅卷页并刷新，出现右下角面板。先点「测试」核对，再点「开始」。

## 校验（SHA-256）

```text
19549166a89b31b558353704d644febc315be006af6b794ce30dfa60207398fb  zhixue-ai-grader-dsh-v1.7.1.zip
42a7254275481c6e442f9573f97529ac75c0e5eab159502827c82b34ce2c6fc8  zhixue-ai-grader-workbuddy-v1.7.1.zip
```

Windows 可用 `Get-FileHash .\zhixue-ai-grader-dsh-v1.7.1.zip -Algorithm SHA256` 核对。

## 已知限制与提醒

- 仅支持 Windows + Edge。
- 判分不是本地离线推理：答题卡图片、题目、答案和评分规则会发送到对应版本的模型服务，需要联网和有效登录。
- 本项目与智学网、DeepSeek、WorkBuddy 官方无隶属关系；请遵守所在学校和智学网的使用规定。AI 判分仅供参考，务必在阅卷记录中抽查分数。
- 扩展必须由用户本人在 Edge 中手动加载；本项目不会自动安装或启用扩展。
