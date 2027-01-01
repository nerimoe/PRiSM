# 平台网关（`packages/gateway`）

平台要主动拨出去、对方才会推送的连接（小米的 MQTT 推送、店铺的 Home Assistant），都由一个常驻的 Durable Object 持有。这个对象叫平台网关，单独部署成一个 Worker（`prism-gateway`），正式和 beta 的 Worker 都绑定到它。

它是保持连接的两种办法之一，另一种是分发给店里的客户端，见下节。**网关还没有部署**。

## 两种模式：常驻和分发

平台需要有人替它保持到米家和 Home Assistant 的连接。连接怎么建、说什么、收到的是什么意思，都写在 Worker 里（`packages/server/src/gateway`）；保持一条连接只需要一份配方。能照配方做的有两种：

| 模式 | 谁保持连接 | 代价 |
| --- | --- | --- |
| `clients` 分发（默认） | 每家店在线的 Koishi Bot、PRiSM Launcher 和 HINATA IO；Home Assistant 还可以由 IoT 节点监听 | 店里没有客户端在线时，设备不是实时的 |
| `gateway` 常驻 | 平台网关这一个 Durable Object | 一直醒着，按时长计费 |

- **切换**：平台管理员在「平台管理 → 设备连接方式」里切换，对这个环境的所有店铺生效。接口是 `GET/PUT /api/v1/admin/line-host`（`{ host }`），存在 `platform_settings` 的 `lines.host`。没有绑定网关的环境不能切到常驻（`GATEWAY_NOT_BOUND`）。
- **交接**：每家店的 Hub 先从网关收回连接，再分发给客户端；反过来先交给网关，再收回客户端的任务。切换时设备会有几秒不是实时的。没通知到的店由每小时的检查补上。
- **分发模式不花时长**：切到分发时网关逐条关闭这个环境的连接，确认清空后记下 `drained`，此后平台不再调用网关，连每小时的检查也不问。网关里没有任何配方时不设 alarm、没有连接，对象会被回收。它由 beta 和正式共用，所以**两个环境都切到分发**之后才完全停止计费；切换时网关上还有别的环境的连接，页面会说明有几条。没清空时每小时再试，也可以在页面上手动重试。
- **两边交回的东西一样**，都是 `Delivery`，由 `lines.ts` 的 `readLine` 解析后交给 Hub 的 `lineHeard`。和显示无关的内容（心跳应答、用不到的属性）在这里就丢掉，不会叫醒 Hub。

客户端那一侧的消息见 [nodes-protocol.md](nodes-protocol.md) 的 `line.keep`。

## 为什么单独成一个 Worker

- **时长按账号计**。出站连接不能休眠，持有它的对象要一直醒着；一个对象醒一个月是 331,776–342,835 GB-s，账号每月含 400,000 GB-s，只够一个。正式和 beta 各放一个就超了，所以两边共用一个。
- **跨 Worker 共用是可行的**。别的 Worker 在 Durable Object 绑定里写 `script_name: "prism-gateway"`，用同一个名字取到的是同一个实例，RPC 方法可以直接调。这一点在 Cloudflare 上实测过。
- **平台的部署不打断连接**。网关重启时它持有的所有连接一起断。单独部署后，只有网关自己发布和 Cloudflare 升级运行时才会重启它，推 main、推 stable 都不会。

## 网关只做什么

网关不认识米家，也不认识 Home Assistant。Worker 交给它一份**配方**（`Recipe`，定义在 `packages/gateway/src/contract.ts`），它照着做：

| 配方里的项 | 网关做的事 |
| --- | --- |
| `transport` | 连到哪里：WebSocket 地址，或 TCP 主机、端口、是否 TLS |
| `opening` | 连上后依次说什么。每一步可以先等一帧（不匹配就算被拒绝），再发一帧 |
| `keepAlive` | 每隔多久发一帧保活 |
| `silentMs` | 多久没听到任何东西就当连接已死，重连 |
| `ignore` | 哪些帧不用交回（保活的应答） |
| `gatherMs` | 两次交回之间至少隔多久，期间听到的攒成一批 |
| `owner`、`tag` | 交给谁，以及原样带回的标记 |

它知道的协议细节只有两点：

- TCP 上可以按 MQTT 的包头把字节流切成一个个完整的包（`framing: "mqtt"`），包里说了什么它不看。
- 发出的文本帧里的 `$seq` 会换成递增的数字，因为 Home Assistant 要求每条指令的 id 比上一条大。

除此之外的一切都在 Worker 里：包怎么拼、收到的包是什么意思、令牌怎么续、状态变没变、属于哪家店。这样绝大多数改动不需要重新部署网关。

## 接口

Worker 调网关（`GatewayApi`）：

- `open(id, recipe, { restart? })`：保持这条连接。同一个 `id` 已有连接且目的地没变时，连接不动，新配方只在下次重连时生效；`restart` 立即重连。令牌续期后用它更新配方，不会打断正在用的连接。
- `close(id)`：不再保持，配方一并删除。
- `send(id, frames)`：在已打开的连接上发帧。连接没打开时返回 `false`。
- `list(owner?)`：每条连接的状态、重试次数、最近一次错误。

网关调 Worker（`GatewayOwner.deliver`），一批事件按发生顺序给出：

| 事件 | 含义 | Worker 该做什么 |
| --- | --- | --- |
| `open` | 开场白说完，连接可用 | 读一次全量状态，断线期间的推送已经丢了 |
| `frame` | 听到一帧 | 解析 |
| `closed` | 已打开的连接断了，网关会自己重连 | 标记为非实时 |
| `refused` | 连不上，或开场白被拒；带上当时听到的那一帧 | 令牌被拒就续期后再 `open` |

`dropped` 大于 0 表示有帧因为积压被丢弃，同样要读一次全量。

## 行为

- **重连**：连接断开后 2 秒起重试，每次加倍，最长 5 分钟；开场白被拒时从 30 秒起，最长 15 分钟，避免拿着失效的令牌反复撞。重新 `open` 会立刻重连并清零。
- **同时建连最多 4 条**。Workers 限制同时等待应答的出站连接为 6 条，留两条给交回。
- **交回失败会重试**。Worker 正在发布或维护时 `deliver` 会失败，网关按顺序留着再给，间隔从 1 秒加倍到 30 秒。每条连接最多留 200 个事件，超出时先丢最老的帧并计入 `dropped`。
- **没有绑定对应的 `owner` 时**，听到的东西直接丢弃并记在状态里。
- **配方存在对象的存储里**，包含令牌。对象被重置后靠它自己重连。
- **看门狗 alarm**：只要还有配方，就每分钟（`WATCH_MS`，毫秒）设一次 alarm。它不访问任何外部服务，作用有两个：让对象不被回收，以及在部署或运行时重启之后把对象叫起来。**间隔不要调到 70 秒以上**：一条出站连接最多只能让对象在内存里留 15 分钟，之后 70–140 秒没有事件就会被回收，所有连接一起断（在 Cloudflare 上用没有 alarm 的对象实测过，约 15 分钟后被回收）。对象一构造就会接手所有存着的配方。没有配方时不设 alarm，对象可以休眠，不花时长。

## Worker 一侧的协议模块（`packages/server/src/gateway`）

- `mqtt.ts`：订阅者需要的那部分 MQTT 5，拼 CONNECT、SUBSCRIBE、各种确认包，读 CONNACK、SUBACK、PUBLISH。
- `mijia-line.ts`：`mijiaRecipe` 生成米家账号的配方，`readMijiaDelivery` 把网关交回的一批读成属性变化、设备上下线、令牌是否被拒、是否要读全量、欠 broker 的确认包。只订阅用得到的属性（`device/<did>/up/properties_changed/<siid>/<piid>`），带电量计量的插座不会把每次功率读数都推过来。
- `ha-line.ts`：`haRecipe` 生成 Home Assistant 的配方，`readHaDelivery` 读成实体的变化。用 `subscribe_entities` 订阅，第一条就是全量，之后只说变化，不用另外请求；平台不显示的属性在这里丢掉。
- `lines.ts`、`line-wire.ts`、`line-host.ts`：按连接选协议、与客户端之间的 JSON 格式、由谁保持连接的设置和切换。

## 部署

```
bun run --cwd packages/gateway check    # 只打包，不上传
bun run --cwd packages/gateway deploy
```

- 网关**不随 main 或 stable 自动部署**，要手动执行。每次部署都会让所有连接断开重连一次，挑闭店时段。
- Cloudflare 默认会让正在运行的对象在发布后最多再跑 300 秒旧代码，之后重置。没有关闭前的回调，所以网关里的状态都是即时写入存储的。
- 交回目标写在 `packages/gateway/wrangler.jsonc` 的 `services` 里，一个环境一条，名字是 `OWNER_<环境>`，指向该环境 Worker 导出的 `GatewayInbox`。现在只列了 beta；某个环境的 Worker 导出这个入口之后才能加进来。
- 平台默认**不**带 `script_name` 绑定：绑定指向的 Worker 不存在时，平台自己的部署会失败。构建环境里设了 `PLATFORM_GATEWAY_OWNER`（如 `beta`）才由 `scripts/generate-wrangler-config.ts` 加上 `PLATFORM_GATEWAY` 绑定，并把这个名字写进同名变量。没有绑定时只能用分发模式。

网关被不同版本的 Worker 同时调用，所以契约只能加不能改：先部署能同时接受新旧两种调用的网关，再发 beta，再发正式，旧的等正式也升完再删。类不要改名或删除。

### 第一次部署的顺序

网关要绑定平台的 `GatewayInbox`，平台又要绑定网关，所以分三步：

1. 先发平台（它导出 `GatewayInbox`，还没有网关绑定）。
2. 再发网关。它的 `services` 里只能列已经导出 `GatewayInbox` 的环境，现在是 beta（`OWNER_BETA`）；加正式时加一条 `OWNER_<名字>`。
3. 在平台的构建变量里设 `PLATFORM_GATEWAY_OWNER`（与 `OWNER_` 后面的名字相同，小写），重新发平台。然后由平台管理员切到常驻模式。

要试网关的新代码而不影响正式，得另外部署一个 Worker 让 beta 临时绑过去：同一个 Worker 里的所有实例跑的是同一份代码，换个实例名字没有用。那个 Worker 醒着的时候同样计时长，用完要关。

## 请求数

| 来源 | 计不计 Durable Object 请求 |
| --- | --- |
| 小米从 TCP 推来的数据 | 不计 |
| 网关发出的保活、订阅 | 不计 |
| Home Assistant 从出站 WebSocket 推来的消息 | 文档没有说清，最坏按 20 条计 1 次 |
| 看门狗 alarm | 计，每分钟 1 次，一个月约 4.4 万 |
| Worker 调网关 | 计，只在配置变动和令牌续期时发生 |

网关交回给 Worker 走的是服务绑定，不是对 Durable Object 的调用。Worker 读完之后，和设备无关的内容不会去调 `ShopHub`。

## 验证过的和没验证的

验证过：

- 在 Cloudflare 上：两个 Worker 通过 `script_name` 拿到同一个实例并调通 RPC；Durable Object 能连上 `cn-ha.mqtt.io.mi.com:8883`，用假令牌收到的应答（CONNACK，原因 `0x87`）和从本机连完全一样。
- 在本地的 Workers 运行时里（`wrangler dev`）：TCP 和 WebSocket 两种连接、跨读取的包重组、被拒后换配方、`$seq` 编号、带字节帧的交回、重启后不靠任何调用只靠 alarm 重连。
- 用真实的米家账号（中国大陆区），从本机用 `Keeper` 连：只订阅开关属性，0 级订阅全部获准；插座开关一次各推来一条，没有夹带功率读数；连接保持了 15 分钟，其中 14 分钟没有推送。
- 用同一个账号，从 Cloudflare 的 Durable Object 里用网关的拨号代码连：登录和订阅都获准；每分钟一次 alarm，对象 110 分钟没有被回收（前 20 分钟没有任何调用），连接没有断；108 分钟没有推送之后开关一次插座，两条推送都送到。
- 令牌续期：访问令牌 3 天有效，续期时访问令牌和续期令牌都会换新，两个都要存；刚续期后旧的访问令牌仍能调接口。
- 单元测试：`packages/gateway/test/keeper.test.ts` 和 `packages/server/test/gateway-lines.test.ts`，对着本地真实的 TCP 和 WebSocket 服务跑。

没验证：

- 米家设备上下线消息的取值；令牌真正过期时的表现。
- 用配方连接真实的 Home Assistant（订阅方式与 HINATA IO 一直在用的相同）。
- 分发模式下由真实的启动器或 HINATA IO 连接真实的米家账号；两边已用平台生成的配方在本机对跑过。
- 网关在 Cloudflare 上连续保持连接几天。
- 一个对象能挂多少条连接。

## 还没做的

1. 两种模式都在 beta 上验证后，删掉只认 Home Assistant 的旧监听协议（`ha.watch`），以及「非实时时现场去问」这条读取路径。
2. 平台已能把配方交给声明 `line.keep` 的 IoT 节点，IoT 固件还没有实现，仍只会旧的 Home Assistant 监听。
3. Bun 自部署：`Keeper` 和 `dial-standard.ts` 已经能在 Bun 上跑，但还没有接进对象宿主，所以自部署时只能用分发模式。
