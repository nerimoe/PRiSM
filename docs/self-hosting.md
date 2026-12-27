# 自托管：不依赖 Cloudflare 运行整个平台

`bun run start` 在一个 Bun 进程里运行完整平台：API、React 页面、机台与节点连接（`/io/ws`、`/node/ws`）、Bot 连接（`/integration/ws`）、后台面板与玩家页的实时推送、闹钟（节点掉线判定、闲置关机、Live Activity 刷新）和每小时的清理任务。数据在本机的 SQLite 文件里。

Worker 部署（[部署文档](deployment.md)）和自托管跑的是同一份代码：同一个 Hono 应用、同一个 `worker.fetch` 入口、同样的三个 Durable Object 类（`ShopHub`、`MachineRelay`、`LiveBilling`）。区别只在谁来承载这些类：Cloudflare 上是 Workers 运行时，自托管时是 `packages/server/src/host/` 里的宿主。

## 启动

```bash
bun install
bun run build:web        # 生成 packages/prism-web/dist，服务端会直接托管它
bun run start
```

`bun run start` 从环境变量读取配置（Bun 会自动加载工作目录下的 `.env`）。`bun run dev:local` 是同一个入口的开发模式：同样带 Durable Object 宿主和页面托管，但**不读取**下表中的平台变量，所以为 Cloudflare 部署写的 `.env` 不会改变本地开发的行为。

| 变量 | 作用 | 不设置时 |
| --- | --- | --- |
| `PORT` | 监听端口 | `8787` |
| `HOST` | 监听地址 | 所有地址 |
| `PRISM_SQLITE_PATH` | 主数据库文件 | `./prism.sqlite` |
| `PRISM_OBJECTS_SQLITE_PATH` | Durable Object 的存储与闹钟 | 主数据库旁的 `prism.objects.sqlite` |
| `PRISM_WEB_ROOT` | 构建好的前端目录 | `packages/prism-web/dist`（存在时） |
| `APP_ORIGIN` | 平台对外的地址，如 `https://prism.example.com` | `http://localhost:<端口>`，启动时告警 |
| `SESSION_SECRET` | 扫码资源页的票据签名 | 扫码页返回 503，启动时告警 |
| `URL_ENCRYPTION_KEY` | 设备密钥、卡片、Bot 凭据的加密密钥 | 相关功能返回 503，启动时告警 |
| `PRISM_TRUST_PROXY` | 设为 `1`：前面有反向代理，客户端地址和 `https` 取自 `X-Forwarded-For`／`X-Forwarded-Proto` | 以 TCP 连接的对端为准，丢弃这两个请求头 |
| `PRISM_TLS_CERT`、`PRISM_TLS_KEY` | 证书链与私钥（PEM）的路径，由进程直接提供 HTTPS | 提供 HTTP |
| `MUNET_CLIENT_ID`、`MUNET_CLIENT_SECRET` | MuNET 登录的应用凭据 | 无法登录，启动时告警（见「登录与第一个管理员」） |
| `EXTRA_ALLOWED_ORIGINS`、`APPLE_TEAM_ID`、`ANDROID_CERT_FINGERPRINTS`、`APNS_KEY_ID`、`APNS_TEAM_ID`、`APNS_PRIVATE_KEY`、`LAUNCHER_UPDATE_REPO`、`LAUNCHER_UPDATE_MIRROR_PREFIX` | 与 Worker 的同名变量含义相同 | 对应功能关闭 |

两个密钥各用一条 `openssl rand -base64 32` 生成即可。`URL_ENCRYPTION_KEY` 一旦用来保存过设备密钥就不能更换，否则已保存的密钥无法解密。

Passkey、MuNET 登录和 App Clip 都要求 HTTPS。两种做法任选其一：

- 让进程自己提供 HTTPS：设置 `PRISM_TLS_CERT` 和 `PRISM_TLS_KEY`。
- 放在 Caddy、nginx 等反向代理后面：设置 `PRISM_TRUST_PROXY=1`，代理需要转发 WebSocket 升级请求，并写入 `X-Forwarded-For` 和 `X-Forwarded-Proto`。平台取 `X-Forwarded-For` 的**最后一项**作为客户端地址（即代理亲眼看到的地址），所以代理是追加还是覆盖这个请求头都可以。没有反向代理时不要设置这个变量，否则访问者可以伪造自己的地址绕过限流。

日志每条一行 JSON 写到标准输出和标准错误，字段与 Worker 上相同（见[部署文档](deployment.md)的日志一节）。

收到 SIGINT 或 SIGTERM 时进程先断开所有连接、等各对象把由此触发的工作做完（节点标记为离线），再退出。

## 只能运行一个进程

每个 Durable Object 在进程内存里只有一个实例，连接也挂在这个实例上。同一份数据库上不能同时运行两个进程：它们各有一套对象，会互相看不到对方的连接，并各自触发同一个闹钟。需要更高可用性时请使用 Cloudflare 部署。

## 数据文件与备份

- `prism.sqlite`：全部业务数据，与 D1 的内容等价。表结构由仓库的 `migrations/` 建出，见下一节。
- `prism.objects.sqlite`（及运行时的 `-wal`、`-shm`）：各对象的存储和闹钟。里面是运行时状态：哪个节点在监听 Home Assistant、闲置关机的倒计时、Live Activity 的刷新计划、Bot 请求的去重记录。

两个文件都要备份，并且在进程停止后复制（或使用 SQLite 的在线备份）。只恢复了主数据库时平台仍能启动，节点和 Bot 重连后连接状态会重新建立，但进行中的倒计时（闲置关机、Live Activity 刷新）会丢失。

## 表结构与升级

主数据库的表结构来自 `migrations/` 里的 D1 迁移，与 Cloudflare 上是同一套文件。每次启动时（`bun run start` 和 `bun run dev:local` 都是），`packages/server/src/host/migrations.ts` 先做这一步：

- **新库**（文件不存在或里面没有表）：按文件名顺序应用全部迁移。
- **已有的库**：只应用台账表 `d1_migrations` 里没有记录的文件。这张表就是 Wrangler 和部署流程用的那张，所以从 D1 导出的库会从它原来的位置接着升级。
- 每个文件连同它的台账记录在一个事务里执行，执行时外键约束开启（与 D1 相同）。某个文件失败时它不留下任何改动，进程报出文件名并退出，修好后再启动会从这个文件继续。

所以升级就是停进程、换代码、再启动。升级前先备份两个数据文件：迁移不能回退。

有表但没有 `d1_migrations` 的库不是由迁移建出来的（例如这项功能之前由 `dev:local` 建的开发库）。这种库不会被改动，启动时会有一条告警，部分功能会因为缺表而报错；开发库删掉重建即可。

迁移之后，`initializeLocalDatabase` 再补上只有本地运行时使用的表。`bun run dev:local` 还会在库里没有平台管理员时建一个占位的 `admin` 用户（没有登录身份，谁也登录不了它），并在没有代码为 `default` 的店铺时建这个店铺（方案为每小时 30 元、封顶 180 元），供开发和测试使用。`bun run start` 不建这两样，见下一节。

## 登录与第一个管理员

账号只能通过 MuNET 登录创建（Passkey 要先有账号才能绑定），所以自托管必须配置 `MUNET_CLIENT_ID` 和 `MUNET_CLIENT_SECRET`，MuNET 应用的回调地址是 `<APP_ORIGIN>/callback`。没有配置时启动会告警，任何人都无法登录。

和 Cloudflare 上一样，**第一个登录的账号成为平台管理员**，之后登录的都是普通用户。登录后在后台新建店铺（任何登录用户都可以开店，开店的人是店主）。`bun run start` 因此不建占位管理员和默认店铺：库里只要已经有一个用户，第一个真实登录的人就只会是普通用户，没有人能管理平台。

这条规则有测试覆盖（`local-migrations.test.ts`，直接调用登录完成后写库的那一步）；在自托管的进程上走一遍真实的 MuNET 登录尚未做过。

## 从 Cloudflare 迁移过来

1. 导出 D1：`wrangler d1 export <数据库名> --remote --output prism.sql`，再导入 SQLite：`sqlite3 prism.sqlite < prism.sql`。导出里带有 `d1_migrations`，启动时只会应用导出之后新增的迁移。账号、管理员和店铺都随导出带过来，`bun run start` 不会往里添加任何账号或店铺。
2. `SESSION_SECRET` 和 `URL_ENCRYPTION_KEY` 使用与 Worker **相同**的值，否则已保存的设备密钥解不开、已发出的票据失效。
3. `APP_ORIGIN` 保持原域名并把域名解析指到新机器，机台、节点和 Bot 就不需要改配置；它们断线后会自动重连。
4. Durable Object 的存储不需要迁移：它在新机器上从空开始，连接建立后自行恢复。

「由全部 D1 迁移建出的库能被本地运行时打开并提供服务」和「从台账停下的位置接着升级」有测试覆盖（`packages/server/test/local-serve-objects.test.ts`、`packages/server/test/local-migrations.test.ts`）；用真实导出的数据走完整流程尚未演练过，正式切换前请先在副本上试一次。

## 与 Workers 的差别

宿主实现了三个类用到的全部运行时接口，下面是行为上仍有差别的地方：

- **限流**是进程内存里的固定窗口计数，重启后清零（Workers 上是 Rate Limiting binding）。
- **定时任务**：每小时第 17 分钟执行一次 `worker.scheduled`（与 Worker 的 cron 相同），另外每分钟扫一次到期的调价计划。
- **部署闸门**（`/__prism_deploy`、维护页）用不到：升级就是停进程、换代码、再启动，启动时应用新增的迁移（见「表结构与升级」）。部署流程里的数据转换步骤（`utc-pricing-data-v1` 等）不会执行：新库不需要，从 D1 导出的库在 Cloudflare 上已经转换过。
- **Live Activity 推送**需要用 HTTP/2 访问 APNs，尚未在 Bun 下验证过。
- **宿主没有提供的接口**访问时直接抛错，而不是悄悄表现得不一样：`ctx.storage.sql`、存储事务（`transaction`／`transactionSync`）、`storage.kv`。现有三个类都不使用它们；新代码如果用到，需要先在 `host/object-storage.ts` 里补上。

## 宿主如何保持与 Workers 一致

实现在 `packages/server/src/host/`：`object-host.ts`（对象的生命周期、调用、闹钟）、`object-storage.ts`（存储）、`web-socket.ts`（`WebSocketPair` 与真实连接的对接）、`static-assets.ts`（前端文件）。`local-server.ts` 的 `createLocalServer` 把它们接到 `Bun.serve` 上。

- **存储的「读—改—写」不会被打断。** Workers 靠输入闸门保证：对象在等存储时不接收新事件。宿主的做法是让每个事件（一次调用、一次 `fetch`、一条 WebSocket 消息、一次闹钟）都从事件循环新的一轮开始，而存储和本地数据库都是同步的 SQLite，在同一轮里就返回。所以只等待存储和数据库的代码会一口气跑完，别的事件插不进来；只有在等定时器、网络或另一个对象时才会交错，这和 Workers 相同。
- **跨对象调用传的是副本。** 参数和返回值都经过结构化克隆；只有声明在类上的方法能被调用，`fetch`、`alarm`、WebSocket 处理函数和实例字段不行。
- **空闲的对象会被丢弃再重建。** 没有进行中的事件约 10 秒后，实例从内存里移除，下一个事件到来时重新构造；它接受的 WebSocket 和上面的附件保留。这就是这些类本来要应对的休眠，也让内存占用不随对象数量无限增长。自动应答（`setWebSocketAutoResponse`）不会唤醒对象。
- **闹钟至少执行一次。** 闹钟在处理函数跑完之前一直留在磁盘上；处理函数抛错时按 2 秒起、每次翻倍重试，最多 6 次；进程停机期间到期的闹钟在启动后立即执行。同一个对象的闹钟不会并发执行。
- **WebSocket 的升级。** Bun 的 `Response` 会丢掉对象返回的 `webSocket` 字段，宿主用 `AsyncLocalStorage` 记下「这个请求要升级到哪一端」，`Bun.serve` 拿到 `101` 后完成升级，对象在升级前发出的消息会先送达。

这些行为由 `packages/server/test/object-host.test.ts`（宿主本身）和 `packages/server/test/local-serve-objects.test.ts`（真实端口上的真实连接）覆盖。
