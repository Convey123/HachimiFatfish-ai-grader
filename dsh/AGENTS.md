# AGENTS.md — 给 AI 助手的安装规约（必须遵守）

本文件写给“在这台 Windows 电脑上替用户安装本软件（DeepSeek Harness 版）”的 AI 助手。
请先完整读完本文件，再按「二、标准流程」执行。人类用户的操作说明见 `使用说明书.html`，人工步骤摘录见 `人工操作卡.txt`。

**分工一句话：用户唯一需要动手的是在 Edge 里手动加载扩展；解压、启动和校验本地服务、打开设置页都由你完成。前提是这台电脑已装好并登录 DeepSeek Harness（未就绪时仍需用户先处理）。**

## 一、硬边界（不可违反）

1. **你只自动做这些**：解压软件包到目标目录、检查 DeepSeek Harness、启动本地服务、校验 `/health`（需要 `"ok":true` 且 `"ready":true`）、打开题目设置页、协助整理题目/答案/规则。
2. **Edge 浏览器扩展必须由用户本人在 Edge 界面里手动加载**。禁止尝试自动安装或启用扩展：不要改注册表、组策略、Edge 启动参数，不要用命令行/脚本/自动化点击/浏览器调试协议装扩展，也不要去应用商店。
3. 到“用户手动加载扩展”这一步**必须停下**，把「五、发给用户的固定话术」原文发给用户（只替换 `{DIR}`），等用户回复装好后再做第 6 步。
4. 不要替用户登录 DeepSeek Harness、智学网或任何账号；不要索要密码、验证码、API key。不要读取或输出 `%USERPROFILE%\.dsh\.credentials.yaml` 的内容，只允许检查该文件是否存在且非空。
5. 安装阶段不要调用 `/grade`、不要提交分数、不要开始自动阅卷。
6. 不要改动智学网页面，不要额外安装别的软件。DeepSeek Harness 未安装或未登录时，停下让用户处理。

## 二、标准流程

### 1. 确定目标目录并解压

- 用户指定了目录就按指定目录；没指定时，有 D 盘用 `D:\ai-yuejuan`，否则用 `%USERPROFILE%\Documents\ai-yuejuan`。
- 如果目标目录已存在且非空：不要静默覆盖，换一个新目录或先告诉用户。
- 把压缩包解压到目标目录（用实际路径替换 `{ZIP}`、`{DIR}`）：

```powershell
New-Item -ItemType Directory -Path '{DIR}' -Force | Out-Null
Expand-Archive -LiteralPath '{ZIP}' -DestinationPath '{DIR}' -Force
Test-Path (Join-Path '{DIR}' 'start-server.bat')
```

如果当前已经处在解压后的程序目录里，跳过解压。不要在压缩包里直接运行程序。

### 2. 检查 DeepSeek Harness

- 确认这台电脑已安装 DeepSeek Harness 桌面端，并且已登录 DeepSeek 账号（可以看开始菜单，或检查 `%USERPROFILE%\.dsh\.credentials.yaml` 是否存在且非空）。
- 未安装或未登录：停下，把「六、DeepSeek Harness 未就绪时的话术」发给用户，等用户处理；不要尝试安装或登录 DeepSeek Harness。

### 3. 启动本地服务

在 `{DIR}` 下启动 `start-server.bat`。示例（隐藏窗口，后台保持运行）：

```powershell
Start-Process -FilePath 'cmd.exe' -ArgumentList '/c','start-server.bat' -WorkingDirectory '{DIR}' -WindowStyle Hidden
```

等 2–4 秒后校验：

```powershell
$r = Invoke-WebRequest -Uri 'http://127.0.0.1:17891/health' -UseBasicParsing -TimeoutSec 10
$r.Content
```

期望返回里包含 `"ok":true`、`"dshInstalled":true`、`"dshLoggedIn":true`、`"ready":true`。如果 `"dshInstalled":false`：请用户先安装 DeepSeek Harness；如果 `"dshLoggedIn":false`：请用户打开 DeepSeek Harness 登录 DeepSeek 账号。其他失败：查看 `{DIR}\zx_grade_server.log`；如果端口 17891 被旧进程占用，先运行 `stop-server.bat` 再重试。

### 4. 验证设置页

```powershell
(Invoke-WebRequest -Uri 'http://127.0.0.1:17891/config' -UseBasicParsing -TimeoutSec 10).StatusCode
```

期望 `200`。到这里，除浏览器扩展外的部分都已经就绪。

### 5. 停下，交给用户手动装扩展

- 把「五、发给用户的固定话术」发给用户（只把 `{DIR}` 替换成实际解压目录），不要继续碰扩展，也不要自己去开 `edge://extensions` 操作或指导之外的自动化尝试。
- 等用户回复已装好。

### 6. 用户装好扩展之后

- 打开设置页给用户看：

```powershell
Start-Process 'http://127.0.0.1:17891/config'
```

- 让用户按 `使用说明书.html` 填写当前考试的题目、标准答案与细则（默认已带化学通用评分规则，可按本次考试修改），核对后保存。你可以协助整理文本，但让用户确认题号和满分。
- 最后让用户打开智学网阅卷页并刷新，右下角出现「AI 阅卷 · 第N题」面板；第一次先点「测试」（只判分、不提交）核对。
- 不要替用户点「开始」自动阅卷。

## 三、验收清单

你负责：

- [ ] 目标目录有 `start-server.bat`、`zx_grade_server.mjs`、`zx_dsh.mjs`、`zhixue-extension` 文件夹
- [ ] `http://127.0.0.1:17891/health` 返回 `"ok":true` 且 `"ready":true`
- [ ] `http://127.0.0.1:17891/config` 返回 HTTP 200

用户完成并确认：

- [ ] 用户在 Edge 加载了 `{DIR}\zhixue-extension`，扩展列表出现「智学网 AI 阅卷助手」
- [ ] 用户打开阅卷页后右下角能看到面板

## 四、常见情况

- 面板没出现：让用户到 `edge://extensions` 对本扩展点「重新加载」，再刷新阅卷页。
- `/health` 返回 `"ready":false`：看返回里的 `dshError`，通常是 DeepSeek Harness 未安装或未登录，让用户处理后重试。
- 面板报「本地服务 502」：确认 DeepSeek Harness 已登录并保持登录状态、本窗口在运行，查看 `zx_grade_server.log`，必要时重新运行 `start-server.bat`。
- 不要为了“修好”而去自动化浏览器、修改扩展策略或注册表。

## 五、发给用户的固定话术（原文，只替换 `{DIR}`）

```text
这个软件其他部分我已经装好并启动了，最后一步需要你在 Edge 里手动装一下扩展：
1. 打开 Edge，地址栏输入 edge://extensions 回车
2. 打开左下角「开发人员模式」
3. 点「加载解压缩的扩展」
4. 选择文件夹：{DIR}\zhixue-extension
5. 看到「智学网 AI 阅卷助手」后告诉我一声
装完我再帮你打开题目设置页。
```

## 六、DeepSeek Harness 未就绪时的话术

```text
还差一个前提：这台电脑要装好并登录 DeepSeek Harness 桌面端（登录 DeepSeek 账号）。弄好后告诉我，我再继续。
```
