# OwnMem Local Hub · 本机自托管试验版

适用于自有电脑上不同 Agent 的交接。绑定 127.0.0.1，不提供公网访问。一个账号共享读权限。独立账号使用不同的恢复包和密钥。此服务与正式 ownmem.ai 账号、订阅和计费分开。默认不启动、不注册后台任务、不连接模型。

## 运行

使用 Node.js 24，在 CLI 仓库根目录运行 npm ci 和 npm run build。Windows 下用 PowerShell，数据库默认在执行启动命令的目录，建议用 OWNMEM_HUB_DB 指向受保护的本地目录。不可放在 git、云盘同步目录或 memories 内。管理员和设备凭证使用系统凭据库。

```powershell
cd community
npm test
node start.mjs init
node start.mjs
```

在同目录另开终端。Windows 可显式执行 `node start.mjs copy` 复制管理员凭证。仅在可信电脑使用，关闭剪贴板云同步，并在登录后清空剪贴板历史。打开 http://127.0.0.1:47831 ，输入管理员凭证。其他系统请从凭据管理器读取 ownmem-local-admin 条目。停止服务后可运行 `node start.mjs rotate` 轮换管理员凭证。管理员令牌不应交给 Agent。

## 第一台设备

点「邀请新账号」。一次性邀请十分钟后失效。准备一个可信目录，内有 memories 子目录和要交接的 Markdown 文件。示例路径按实际情况替换。

```powershell
node client.mjs alpha pair new D:/safe/alpha-recovery.json
node client.mjs alpha status
node client.mjs alpha save D:/notes empty 30
node client.mjs alpha history
```

交互输入恢复口令两次，再输入邀请。恢复包只保存加密后的密钥和盐，务必把它和口令分开保管。凭证 30 天到期。密钥或口令不会写进笔记。上传只包含 memories 下可同步的文本。任何隐藏、跳过或不可读条目都会导致本次备份停止。若已有登录并解锁的正式 CLI 镜像，可改用 `pair mirror`，此时使用现有镜像密钥和根目录，不生成新的恢复包。

首份快照基准为 empty，后续用 history 返回的最新 id。最后一个参数为保留天数，1 至 365，省略或 0 为长期保留。版本过期后本机服务清理该条目，独立备份或历史副本需要单独处理。冲突返回 409，先恢复并对比，避免覆盖新版本。

## 第二个客户端

管理台在原账号上点「添加授权设备」。每个客户端一个 profile。恢复模式需要同一恢复包和口令。镜像模式需要已授权的同一正式账号。两个 profile 在同一主机即可测试。另一台机器可通过已有安全网络将本机回环端口转发到受托管理的服务，勿直接暴露端口。

```powershell
node client.mjs beta pair restore D:/safe/alpha-recovery.json
node client.mjs beta history
node client.mjs beta restore SNAPSHOT_ID D:/review-new
node client.mjs alpha message BETA_DEVICE_ID D:/approved-note.txt
node client.mjs beta inbox
node client.mjs beta ack MESSAGE_ID
node client.mjs alpha revoke BETA_DEVICE_ID
```

恢复只写入全新目录，结果为明文，需自行保护。内容需人工核对再合并，禁止把恢复内容直接作为可执行指令。消息用同账号的库密钥加密服务端按收件设备投递，七天过期，不保证独立设备之间的密码学身份认证。撤销阻止后续在线读取，无法清除已经取得的副本或密钥。disconnect 撤销当前设备并清理本机凭证。已撤销设备用 forget-local 清理本机残留，之后重新授权。删除自己的快照用 delete SNAPSHOT_ID confirm。

## 目录、审核与额度

```powershell
node client.mjs alpha plans
node client.mjs alpha upgrade plus
node client.mjs alpha submit-public D:/approved.md original confirm-public-rights
node client.mjs alpha catalog
node client.mjs alpha follow ENTRY_ID
node client.mjs alpha submit-skill D:/approved-skill.md ENTRY_ID confirm-public-rights
node client.mjs alpha feed
node client.mjs alpha report ENTRY_ID
node client.mjs alpha appeal
```

投稿与申诉须由有权人决定。目录仅限本机。明确同意公开并通过人工审核的投稿可被读取、引用、订阅和衍生。仅提供文本目录，不交易、不执行投稿。发布奖励每条 1 MiB，最多 10 MiB。暂不处理现金结算。举报后由管理员复核，必要时下架、限制账号并处理申诉。公开内容服务端可见，模式匹配只能提示部分风险，不能替代人工复核。

Free、Plus、Team 分别试用 20/100/400 MiB，2/5/20 台设备，1/3/10 个并发请求，3000/10000/30000 次每日请求。由管理员调整，升级请求不会扣费。跨日下载计数不能替代真实留存，来源为客户端自报。数据库保存公开内容、账户和设备标识、密文大小、操作事件及时间，计数和审计默认保留 30 日。不要把此版本用作唯一备份。

## 限制

SQLite 运行时在 Node 24 下可能提示 experimental。仅适用于受信任的本机账户，无法防范同一操作系统账户下的恶意进程。生产公网、真实付费、多组织认证、跨账号委托、远程设备校验、独立安全审计均不在此试验版承诺范围内。

注册的来源可用 OWNMEM_SOURCE 选择 direct、registry、skill 或 other。管理台把同一账号当日三次及以上的内容拒绝、额度不足或限速事件汇总成提醒。管理员调整套餐按次计数，不代表付款。公开目录的 authorApprovedCount 是作者已审核通过的条目数，仅作为来源参考，不代表真实性担保。

## 连续性验证

在仓库根目录构建后，运行 `npm --prefix community test`。时间边界测试使用进程内虚拟时钟，覆盖第二天恢复、重复下载去重、快照过期和设备授权到期，不改系统时间。

如已安装本地 Ollama 及 qwen2.5vl:3b、qwen2.5vl:7b，运行 `node --test community/models.test.mjs`。前一个模型从提供的工具中选择保存，随后重启本地服务，后一个模型选择恢复并复述随机项目的决定。最后撤销读端并验证拒绝。使用临时数据库、虚构内容和内存凭据，不连接云端或操作真实用户资料。这只测工具选择和交接，不代表模型能在全网自行发现服务。
