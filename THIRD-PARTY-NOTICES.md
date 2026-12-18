# 第三方组件与许可

本仓库的发布压缩包内包含以下第三方组件。它们的许可不适用于本项目自身代码；本项目代码采用 MIT License（见 `LICENSE`）。

## Node.js

- 版本：v22.23.4（发布包内的 `node\node.exe`）
- 许可证：MIT 及若干第三方许可证，全文见 [`licenses/Node-LICENSE.txt`](licenses/Node-LICENSE.txt)
- 项目主页：<https://nodejs.org/>

## PDF.js

- 文件：`vendor/pdf.min.js`、`vendor/pdf.worker.min.js`（Mozilla PDF.js）
- 许可证：Apache License 2.0，全文见 [`licenses/Apache-2.0.txt`](licenses/Apache-2.0.txt)
- 项目主页：<https://github.com/mozilla/pdf.js>
- 版权声明：Copyright 2023 Mozilla Foundation（各文件头部亦保留了完整许可声明）

## 外部服务

判分功能通过用户本机已安装并登录的 DeepSeek Harness 或 WorkBuddy 访问相应模型服务；这些软件及其服务不由本项目分发，适用其各自的许可与服务条款。
