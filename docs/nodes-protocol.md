# 节点协议（HINATA IO / PRiSM Launcher / Agent / IoT 控制器 / Koishi Bot）

PRiSM 将所有直连现场软硬件统一抽象为**店铺级边缘节点（`shop_nodes`）**，遵循「哑终端 + 服务端单一真相源」原则，且协议与具体硬件芯片解耦（`iot` 节点可用 ESP32、树莓派、RP2040 等任意实现该协议的硬件，芯片型号仅通过 `node.hello` 的 `model` 字段上报展示）：

- **节点本地只保存连接地址与独立节点令牌**（`Authorization: Bearer <token>`），不需要在客户端或固件里手写机台映射、引脚列表、BLE 信标编号或 Home Assistant 凭据。
- **所有客户端说同一种话：JSON-RPC 2.0**（`packages/server/src/hardware/node-protocol.ts`）。报到 `node.hello`、心跳 `node.heartbeat`、配置 `node.setConfig`、命令与回复、替平台保持连接 `line.*` 完全一样，区别只在各自多出来的方法。`agent` 是与 Launcher 并列的 LocalSystem 服务，只装在 kiosk 机台，见「PRiSM Agent」一节。Koishi Bot 服务整家店，不是 `shop_nodes` 里的节点，连接和令牌仍是它自己的，见 [3.8](#38-koishi-bot)。
- **旧客户端照常能用**：HINATA IO 1.2.12 和 Koishi 插件 0.9.0 及更早的版本各有自己的旧格式，见下面的「新旧格式」。
- **业务能力与节点解耦**：机台资源在 `device_capabilities` 中通过 `nodeId` 绑定节点（支持 1:0、1:1、1:N），所有控制命令经 `DeviceBus`（`packages/server/src/resources/capabilities/runtime.ts`）执行并留痕。

---

## 1. WebSocket 入口与鉴权

| 路径 | 用途 |
| --- | --- |
| `wss://<域名>/node/ws` | 所有边缘节点的统一入口（推荐用于 Launcher、IoT 控制器及新部署 IO） |
| `wss://<域名>/io/ws` | 等价兼容别名，保留给既有 HINATA IO 客户端 |

- 握手请求必须带 `Upgrade: websocket` 和 `Authorization: Bearer <node-token>`。
- URL 不携带 `shopId`、`nodeId` 或 `role`；网关（`packages/server/src/gateway/machine-relay-gateway.ts`）通过 token 的 SHA-256 哈希查询 `shop_nodes`（并兼容尚未迁移的旧 `hinata_io` 能力行），权威解析出 `(shopId, nodeId, kind, channel)` 后转发至该节点专属的 `MachineRelay` Durable Object。
- **返回 `401` / `403`**：表示令牌无效或节点已停用，客户端应停止重连并等待管理员更新令牌（Launcher 保持游戏进程不退出）。
- **返回 `5xx` 或网络断开**：指数退避重连（建议 2s → 上限 60s）。
- `wrangler.jsonc` 的 `assets.run_worker_first` 需同时包含 `/io/*` 与 `/node/*`。

### 新旧格式

**一条连接从第一条消息到最后一条只有一种格式**，在握手时就定下来：

1. 客户端在握手请求里带 `X-PRiSM-Node-Protocol: 1`。
2. 支持的平台在 `101` 响应里回同一个头，此后双方只收发节点协议。
3. 请求里没有这个头，平台按旧格式收发；响应里没有这个头，说明平台较旧或对面是外部中继。

Launcher、Agent 和 IoT 控制器从来只有节点协议，不需要带。

| 客户端 | 什么时候带 | 平台没有回这个头 |
| --- | --- | --- |
| HINATA IO 1.2.13 起 | 用设备令牌直连且没有 `remotePassword` | 整条连接用旧格式，行为与 1.2.12 相同 |
| Koishi 插件 0.10.0 起 | 总是 | 不支持旧平台：报到 15 秒没有回应就在日志里提示平台版本过旧 |

平台内部只有一套逻辑，新旧只在收发两端转换：HINATA IO 在 `node-protocol.ts`（`parseIoMessage`、`encodeNodeAction`、`encodeNodeConfig`、`encodeNodeLines`），Bot 在 `durable-objects/shop-hub-bot.ts`（`parseBotRpc`、`encodeBotFrame`）。用的哪一种记在连接的附件里，休眠后不会丢。现场的旧版都升级后，可以删掉这些旧格式。

---

## 2. 商户端管理 API

挂在 `/api/v1/merchant` 下（需要 `admin` 或该店设备管理权限）：

### 节点管理（`packages/server/src/routes/platform/merchant-nodes.ts`）
- `GET /nodes?shopId=<id>&kind=<hinata_io|launcher|iot>`：列出店铺节点、在线态（读各节点中继存在 `node_presence` 里的最近状态，不逐个询问节点，见 [外部入口与机器软件接入指南](integrations-and-machines.md)）、版本/型号、当前运行程序及各资源绑定关系（含 IoT 节点已占用 GPIO 引脚）。
- `POST /nodes` / `PATCH /nodes/:id` / `DELETE /nodes/:id?shopId=<id>`：底层节点管理接口（支持脚本/自动化调用；日常商家后台直接在资源页管理，无需单独硬件中心）。
- `GET /beacons?shopId=<id>`：返回店铺启用中的 BLE 信标池（`{ nodeId, nodeName, resourceId, beaconId, txPower, rssiThreshold }`）。

### 资源能力与管理接口（`packages/server/src/routes/platform/merchant-resources.ts`）
所有设备统一通过「资源 + 能力」管理，不再设独立硬件节点中心：
- `POST/PATCH /machines` 支持：
  - `hinata_io`：直连模式自动维护 `io_<machineId>` 节点，提供读卡与卡簿上报。
  - `host`（启动器）：自动维护 `ln_<machineId>` 节点（`rotateHostToken: true` 一次性签发/轮换令牌与 `launcher.json`），管理可切换游戏/程序列表与默认启动项，保存后即时推送 `node.setConfig`。
  - `iot`（IoT 控制器）：自动维护 `iot_<machineId>` 节点（`rotateIotToken: true` 一次性签发/轮换令牌），自动分配 `beaconId` 并始终启用蓝牙近场信标广播与常驻 Home Assistant 监听（不对店铺暴露开关）。移除 `iot` 能力或删除该资源时若仍有其它资源引用其 GPIO 或蓝牙信标，返回 `409 NODE_IN_USE`。
  - `keys`（机台按键）：统一配置最多 16 个按键，每个按键支持二选一：
    - `mode: "keyboard"`：Windows 键盘 VK 码，执行时**优先走 PRiSM Launcher，离线或未配置时自动回落 HINATA IO**。
    - `mode: "gpio"`：指向本资源或店内任意带 `iot` 能力资源的 GPIO 输出引脚（`0..255`）、脉宽与电平极性，保存时校验跨全店引脚冲突并自动推送至对应控制器。
  - `coin`（投币，依赖 `keys`）：指定 `keys` 中的一个按钮作为投币触发，配置直连 IO 的投币上限与刷卡后自动投币；仅当选中的投币按钮为 `gpio` 模式时支持挂接可选的 GPIO 硬件回报输入（`feedbackNodeId`、`feedbackPin`、`feedbackEdge`、`feedbackDebounceMs`、`feedbackSignal`）。
  - `locationOverride`（位置校验覆盖）：可选 `inherit`（跟随店铺）、`require`（强制校验，可选限定特定 IoT 控制器及近/标准/远感应距离覆盖；旧版 `ble` / `gps` 读取时自动归一化为 `require`）或 `none`（不校验位置）。定位方式按「资源限定在线信标 → 全店在线信标池 → 店铺 GPS 围栏」自动选择，无在线信标时自动回退 GPS。
  - **能力冲突、依赖与二维码链接规则**：`bot` 与所有其它能力冲突；`iot` 与 `table`/`door`/`climate` 冲突；`coin` 依赖 `keys`。`bot` 与 `iot` 声明无需玩家链接——纯 `bot` 或纯 `iot` 资源自动无二维码且不可被玩家扫码，而挂了任意玩家侧能力（例如 `iot + keys + coin`）或无能力的资源保有二维码。
- 店铺级位置校验（`GET/PUT /api/v1/shops/:code/settings`）：入场（`checkinGeo`）、离场（`checkoutGeo`）与资源操作默认（`machineGeo`）独立开关，搭配默认蓝牙感应距离（`locationRssiThreshold`：近 `-65` / 标准 `-75` / 远 `-85` dBm）；IoT 节点在线状态写入 `device_state`（`capability='iot', key='link'`），`GET /api/v1/merchant/beacons` 返回每个信标的 `online` 状态，信标上下线自动刷新玩家页。
- 主机快捷接口（命令经 `DeviceBus` 审计）：
  - `GET /machines/:id/host`
  - `GET /machines/:id/host/download`（静默轮询当前/指定远程下载任务进度，不写入审计表）
  - `GET /machines/:id/host/archive`（静默轮询当前/指定压缩包解包任务进度，不写入审计表）
  - `PUT /machines/:id/host/config`
  - `POST /machines/:id/host/commands`

### 商户网页端入口（`packages/prism-web/src/ui/merchant/`）
- **统一资源页（`Resources.tsx`、`resource/ResourceWorkspace.tsx` & `ResourceEditor.tsx`）**：所有设备平铺为资源，无独立硬件中心。
  - 「基本信息」包含「位置校验」（跟随店铺并显示当前继承状态 / 强制校验位置，可选限定特定 IoT 控制器与近/标准/远感应距离覆盖 / 不校验位置）。
  - 「添加能力」自动标出冲突项并禁用，添加「投币」时自动一并启用「机台按键」。
  - `HINATA IO` 与 `IoT 控制器` 在对应能力面板内联签发/轮换令牌，一次性展示配置片段；`启动器` 在资源页的「Windows」里通过安装流程（`HostInstallWizard.tsx`）安装，添加能力时的「手动部署」保留令牌签发与 `launcher.json`；`IoT 控制器` 面板不暴露 HA 监听/蓝牙信标开关与底层射频参数，仅展示连接状态、自动分配的信标编号与全店 GPIO 引脚占用清单。
- **一个资源的页面（`resource/ResourceWorkspace.tsx`）**：每个游戏一项（启动、停止、投币、刷卡、按键、文字输入、截屏和它自己的设置），`HostControls.tsx` 提供「Windows」（连接状态、安装与更新、维护模式、临时按键、截屏、二次确认重启/关机、任务记录）、「文件」「下载」「命令行」，`resource/KioskPane.tsx` 提供 kiosk；「停止」和「重开」都不影响维护模式；维护模式开启期间每个游戏页和「Windows」顶部都显示「维护模式已开启」横幅，点其中的「结束维护」解除；截屏的小图按图片自己的比例显示，点击后在当前页全屏放大（`ZoomPicture.tsx`），再点一下或按 Esc 关闭；资源列表上的`HaWatchers.tsx` 同步显示 IoT 控制器监听器。
- **独立「设置 → 位置校验」（`LocationSettings.tsx`）**：聚合展示当前生效定位方式（在线蓝牙信标优先 / 无在线信标自动回退 GPS）、入场/离场/资源操作三个独立开关、蓝牙信标池在线状态与默认感应距离、GPS 地图与围栏半径（不展示时区）、以及已单独覆盖定位的资源列表（支持一键恢复跟随店铺）。

---

## 3. 协议内容（JSON-RPC 2.0）

### 3.1 连接握手与心跳（节点 → 平台）

连上后立即发送一次 `node.hello`。`features` 列出平台需要先知道的能力，目前有 `line.keep`（见 3.6）和 Bot 的 `chat.command`；它只说明客户端会什么，**能做什么仍由令牌决定**，声明不会带来权限。`model` 可填任意硬件型号如 `esp32-s3`、`rpi-zero-2w`、`windows-x64`）：

```json
{
  "jsonrpc": "2.0",
  "method": "node.hello",
  "params": {
    "version": "1.0.0",
    "model": "esp32-s3"
  }
}
```

每 **60 秒**发送一次 `node.heartbeat`（平台收到任何入站消息均刷新活性，超过 **150 秒**无消息判定离线）：

```json
{
  "jsonrpc": "2.0",
  "method": "node.heartbeat",
  "params": {
    "program": "music",
    "uptime_s": 3600,
    "ha": [
      { "term": 4, "connection": "ha_1", "connected": true, "error": null }
    ]
  }
}
```

- `program`：Launcher 填写当前运行程序名（无则为 `null`）。Launcher 每执行完一个指令立即补发一次心跳。平台在 `program` 或 `maintenance` 变化时通知该机台的扫码页；`host.switch` / `host.stop` 成功时不等心跳，直接记下结果。下发给 Launcher 的程序列表只有 `name` 与 `path`（玩家可见的名称、操作和开放范围留在平台，见 [`identity-groups.md`](identity-groups.md)）。
- `ha`：IoT 节点参与 Home Assistant 监听时上报各 HA 连接健康状态；无当前任务时发空数组 `[]`，服务端会按需重新分配。

### 3.2 配置推送（平台 → 节点）

节点上线后以及后台配置变化时，服务端推送 `node.setConfig`（通知，无 `id`）。节点可持久化到本地缓存/NVS 用于断网冷启动。

**Launcher 收到的 `params`：**
```json
{
  "default": "music",
  "programs": [
    { "name": "music", "path": "D:\\Games\\Music\\start.cmd" }
  ],
  "allowedRoots": ["D:\\Games"],
  "updateSource": { "mode": "platform" },
  "io": { "token": "prism_iol_…" }
}
```
`io` 是由 Launcher 启动的游戏里的 HINATA IO 用的令牌，机台的刷卡能力是直连时才下发（`packages/server/src/resources/launched-io.ts`）。Launcher（0.3.12 起）启动游戏时把自己连接的地址、这个令牌和游戏标识放进游戏进程的环境变量 `HINATA_IO_SERVER_URL`、`HINATA_IO_DEVICE_TOKEN`、`HINATA_IO_GAME`；HINATA IO（1.2.6 起）优先用它们，读不到才用 INI 里的 `serverUrl` 和 `deviceToken`。因此一台机台装多少个游戏都不用填令牌。

- 令牌不存库：它写明店铺和机台，并用平台密钥 `URL_ENCRYPTION_KEY` 对 IO 的通道和 Launcher 的凭据签名。重新安装 Launcher（凭据改变）、移除启动器或直连的刷卡能力、停用机台后立即失效，正在运行的游戏下次启动时拿到新的。
- 它只能作为这台机台的 IO 连接，不能执行 Launcher 的命令。
- IO 在 `node.hello` 的 `game` 里带回游戏标识（旧格式是 `CLIENT_HELLO` 的 `body.io.game`）。平台认得这个标识时直接用它区分各游戏的账本，不再问 Launcher。
- INI 里签发的设备令牌照常可用，用于不由 Launcher 启动的游戏。

注：`allowedRoots` 仅在服务端配置了目录白名单时下发；Launcher 本地 `launcher.json` 中的 `allowed_roots` 不可被远端配置放宽（两者同时配置时取交集）。`updateSource` 可选为 `{ "mode": "platform" | "github" }`、`{ "mode": "mirror", "prefix": "https://..." }` 或 `{ "mode": "custom", "manifestUrl": "https://..." }`，未配置时默认走 `platform`（经当前连接的 PRiSM 平台中转）。

**IoT 节点收到的 `params`：**
```json
{
  "ble": {
    "enabled": true,
    "beaconId": 42,
    "txPower": -59
  },
  "gpio": {
    "outputs": [
      { "pin": 12, "activeLow": true, "defaultPulseMs": 80 }
    ],
    "inputs": [
      { "pin": 13, "pull": "up", "edge": "falling", "debounceMs": 50 }
    ]
  }
}
```

### 3.3 同步命令与回复（平台 ↔ 节点）

平台下发带唯一 `id` 和毫秒时间戳 `expires_at`（常规命令默认 30s TTL / 35s DO 超时；文件读写 40s TTL / 45s DO 超时；文件/目录复制 `host.fs.copy` 60s TTL / 65s DO 超时；PowerShell 按请求 `timeoutMs + 10s` 动态缩放 TTL 与 DO 超时，上限 150s；单帧严格限制在 1 MB 以内）的 JSON-RPC 请求；节点校验防重放与未过期后执行并回复：

| 节点类型 | `method` | `params` | `result` |
| --- | --- | --- | --- |
| Launcher | `host.switch` | `{ "name": "music", "expires_at": ... }` | `{}` |
| Launcher | `key.press` | `{ "key": 32, "count": 1, "expires_at": ... }` | `{}` |
| Launcher | `host.text` | `{ "text": "玩家一号", "expires_at": ... }` | `{}` |
| Launcher | `host.screenshot` | `{ "monitor"?: 0, "expires_at": ... }` | `{ "mime": "image/jpeg", "data": "<base64>", "width": 1920, "height": 1080, "monitor": 0 \| null, "monitors": [...] }` |
| Launcher | `host.reboot` / `host.shutdown` | `{ "expires_at": ... }` | `{}` |
| Launcher | `host.fs.list` | `{ "path": "D:\\Games", "expires_at": ... }` | `{ "path": "...", "entries": [...], "truncated": false }` |
| Launcher | `host.fs.read` | `{ "path": "...", "encoding": "utf8" \| "base64", "expires_at": ... }` | `{ "path": "...", "encoding": "...", "content": "...", "size": 123 }` |
| Launcher | `host.fs.write` | `{ "path": "...", "content": "...", "encoding": "utf8" \| "base64", "createDirs": false, "expires_at": ... }` | `{ "path": "...", "bytesWritten": 123 }` |
| Launcher | `host.fs.mkdir` | `{ "path": "...", "recursive": true, "expires_at": ... }` | `{ "path": "...", "created": true }` |
| Launcher | `host.fs.rename` | `{ "from": "...", "to": "...", "overwrite": false, "expires_at": ... }` | `{ "from": "...", "to": "..." }` |
| Launcher | `host.fs.copy` | `{ "from": "...", "to": "...", "overwrite": false, "expires_at": ... }` | `{ "from": "...", "to": "..." }` |
| Launcher | `host.fs.delete` | `{ "path": "...", "recursive": false, "expires_at": ... }` | `{ "path": "...", "deleted": true }` |
| Launcher | `host.powershell` | `{ "script": "...", "cwd"?: "...", "timeoutMs": 15000, "shell": "powershell" \| "pwsh", "expires_at": ... }` | `{ "stdout": "...", "stderr": "...", "exitCode": 0, "timedOut": false, "durationMs": 42 }`。`stderr` 是控制台里会看到的文字：Windows PowerShell 写到错误流的 CLIXML 由节点还原，进度信息丢弃（Launcher 与 Agent 0.3.14 起；更早的版本会原样返回 `#< CLIXML …`） |
| Launcher | `host.download.inspect` | `{ "source": "...", "destDir": "D:\\Games", "expires_at": ... }` | `{ "kind": "qq_flash" \| "https", "title": "...", "destDir": "...", "files": [...] }` |
| Launcher | `host.download.start` | `{ "source": "...", "destDir": "D:\\Games", "conflict": "skip" \| "overwrite", "fileIds"?: [...], "filename"?: "...", "expires_at": ... }` | `{ "task": { "taskId": "...", "status": "downloading", ... } }` |
| Launcher | `host.download.status` | `{ "taskId"?: "...", "expires_at": ... }` | `{ "task": { ... } \| null }` |
| Launcher | `host.download.captcha` | `{ "taskId": "...", "ticket": "...", "randstr": "...", "expires_at": ... }` | `{ "task": { ... } }` |
| Launcher | `host.download.cancel` | `{ "taskId"?: "...", "expires_at": ... }` | `{ "task": { ... } \| null }` |
| Launcher | `host.archive.extract` | `{ "path": "...", "destDir"?: "...", "conflict": "skip" \| "overwrite", "password"?: "...", "smart"?: true, "autoPlace"?: false, "expires_at": ... }` | `{ "task": { "taskId": "...", "status": "extracting" \| "awaiting_confirm" \| "placing", "packages"?: [...], ... } }` |
| Launcher | `host.archive.smartApply` | `{ "taskId": "...", "placements": [{ "packageId": "pkg_0", "destDir": "...", "folderName"?: "..." }], "conflict": "skip" \| "overwrite", "cleanup"?: true, "expires_at": ... }` | `{ "task": { "taskId": "...", "status": "placing", ... } }` |
| Launcher | `host.archive.smartDiscard` | `{ "taskId"?: "...", "expires_at": ... }` | `{ "task": { "taskId": "...", "status": "cancelled", ... } \| null }` |
| Launcher | `host.archive.status` | `{ "taskId"?: "...", "expires_at": ... }` | `{ "task": { ... } \| null }` |
| Launcher | `host.archive.cancel` | `{ "taskId"?: "...", "expires_at": ... }` | `{ "task": { ... } \| null }` |
| Launcher | `host.sync.share` | `{ "dir": "D:\\Games\\x", "expires_at": ... }` | `{ "dir": "...", "addresses": ["192.168.1.20"], "port": 50123, "key": "..." }` |
| Launcher | `host.sync.compare` | `{ "dir": "...", "source": { "addresses", "port", "key", "label" }, "ignore"?: [...], "keep"?: [...], "expires_at": ... }` | `{ "task": { "taskId": "syn_...", "status": "comparing", ... } }` |
| Launcher | `host.sync.status` | `{ "taskId"?: "...", "folder"?: "...", "offset"?: 0, "limit"?: 100, "expires_at": ... }` | `{ "task": { ..., "details", "entries", "entriesTotal", "nextOffset" } \| null }` |
| Launcher | `host.sync.apply` | `{ "taskId": "<对比任务>", "source": { ... }, "include"?: [...], "exclude"?: [...], "overwriteKept"?: [...], "deleteExtra"?: [...], "expires_at": ... }` | `{ "task": { "status": "transferring", ... } }` |
| Launcher | `host.sync.restore` | `{ "dir": "...", "backupId": "...", "expires_at": ... }` | `{ "task": { "status": "applying", ... } }` |
| Launcher | `host.sync.cancel` | `{ "taskId"?: "...", "expires_at": ... }` | `{ "task": { ... } \| null }` |
| Launcher | `host.log.read` | `{ "expires_at": ... }` | `{ "path": "...\\launcher.log", "content": "...", "size": 123456, "truncated": false }` |
| Launcher | `host.update.check` | `{ "expires_at": ... }` | `{ "status": "current" \| "checking" \| "pending", "version"?: "..." }` |
| Launcher | `host.update.apply` | `{ "path"?: "...", "url"?: "https://...", "sha256"?: "...", "signature"?: "...", "force"?: false, "expires_at": ... }` | `{ "status": "pending", "version": "0.3.8" }` |
| IoT | `gpio.pulse` | `{ "pin": 12, "duration_ms": 80, "count": 1, "active_low": true, "expires_at": ... }` | `{}` |

回复格式：
```json
{ "jsonrpc": "2.0", "id": "<req-id>", "result": {} }
```
或失败时：
```json
{ "jsonrpc": "2.0", "id": "<req-id>", "error": { "code": -32000, "message": "失败原因" } }
```

### 3.4 硬件输入回报（IoT 节点 → 平台）

当配置在 `gpio.inputs` 中的引脚触发（经本地防抖）时上报：

```json
{
  "jsonrpc": "2.0",
  "method": "event.gpio",
  "params": {
    "pin": 13,
    "edge": "falling",
    "count": 1
  }
}
```

服务端按 `(nodeId, pin)` 查表定位绑定的机台资源，转换为标准信号（`cabinet.coin` / `cabinet.consumed` / `cabinet.activity`）写入 `DeviceBus`，自动驱动占用、防闲置与事件记录。

### 3.5 Home Assistant 监听（平台 ↔ IoT 节点 / HINATA IO）

- `ShopHub` 监听器候选池优先级：**独立 IoT 节点（常电硬件） > Koishi Bot > 稳定 HINATA IO > 普通 HINATA IO**。
- 平台下发给 IoT 节点：
  - 开始/更新监听：`{ "jsonrpc": "2.0", "method": "ha.watch", "params": { "term": 4, "connections": [{ "id": "ha_1", "urls": ["http://ha.local:8123"], "token": "...", "entities": ["switch.a"] }] } }`
  - 停止监听：`{ "jsonrpc": "2.0", "method": "ha.unwatch", "params": {} }`
- IoT 节点上报状态变化与快照沿用 `ha.states` / `ha.status`（与 HINATA IO 相同结构）。

### 3.6 替平台保持连接（`line.keep`）

客户端在 `node.hello` 的 `features` 里声明 `line.keep` 后，平台会把整条连接的配方交给它。客户端不需要认识米家或 Home Assistant 的协议。

- **分配**：`{ "jsonrpc": "2.0", "method": "line.keep", "params": { "term": 4, "lines": [{ "id": "mi_…", "recipe": { … } }] } }`。每次都是完整的一份，之前的全部作废。`line.drop` 收回。与平台的连接断开时客户端自己停掉全部连接。
- **配方**与网关用的 `Recipe` 相同（`packages/gateway/src/contract.ts`），只有三处不同：没有 `owner` 和 `tag`；WebSocket 的地址是 `urls`，按顺序尝试，店内地址在前；字节写成 `{ "b64": "…" }`（URL 安全、无填充）。
- **上报**：`{ "jsonrpc": "2.0", "method": "line.heard", "params": { "term": 4, "line": "mi_…", "now": 1798534118500, "events": [ … ], "dropped": 0 } }`。事件是 `open`、`frame`、`closed`、`refused`，含义见 [gateway.md](gateway.md#接口)，时间是毫秒。`now` 是发送时客户端自己的时钟，平台用它校正时间，所以机台的时钟不准也没关系。最多积压 200 个事件，超出时丢最老的帧并计入 `dropped`。
- **健康**：心跳的 `ha` 数组里每条连接一项 `{ connection, term, connected, error }`，与旧的监听相同，也用来续租。没有任务时是空数组；不带这个字段的心跳不影响任务。
- **IoT 控制器**连上时先按只会监听 Home Assistant 登记（可能先收到 `ha.watch`），hello 里声明 `line.keep` 后平台改发 `line.keep`，之前的 `ha.watch` 作废。
- **旧格式里的同一件事**：HINATA IO 收到 `{ "action": "LINE_KEEP", "body": { … } }`／`LINE_DROP`；Koishi 插件 0.9.0 的 hello 带 `lines: true`，收到 `{ "type": "line.keep", "assignment": { "term", "lines" } }`／`{ "type": "line.drop" }`，回 `{ "type": "line", "method": "line.heard", "params" }`，并且每条连接各发一条 `ha.status` 续租。
- **米家账号只给一个客户端**，同一个账号连两次会互相踢下线。Koishi Bot 不随机台断电，所以它上线时会从机台手里接过来：平台先让机台放手，再交给 Bot。这次连接里失败过的 Bot 不会再抢，直到它重新连上平台。
- 客户端的实现是 `clients/prism-launcher/src/lines.rs`，HINATA IO 有同样的一份，Koishi 插件是 `src/lines.ts`。`prism-agent` 不声明这个能力。

### 3.7 HINATA IO

- **报到**：`{ "method": "node.hello", "params": { "version": "1.2.13", "model": "hinata-io", "features": ["line.keep"], "game"?: "mai" } }`。平台随即发 `node.setConfig`：`{ "cabinetMonitor": true }`，请它读机台账本；游戏没有账本文件时它不读，也不报错。
- **心跳**：`node.heartbeat` 的 `params` 是 `{ ha, readers?, cabinet? }`，`readers` 是读卡器列表，`cabinet` 是机台账本的最近一次读取。
- **平台 → IO**：

| `method` | `params` | 说明 |
| --- | --- | --- |
| `card.set` | `{ "type": "aime", "value", "disposable"?, "source"?, "duration"? }` | 虚拟刷卡。游戏取走卡的结果由 `event.cardConsumed` 带着 `source` 报上来，不看这条请求的回复 |
| `key.press` | `{ "key": 32, "count": 1, "expires_at": … }` | 按键、投币。请求的 `id` 就是防重放的标识：同一个 `id` 只按一次，没有 `id`、没有或已过 `expires_at` 都拒绝 |
| `cabinet.getSnapshot` | `{}` | 立即读一次账本 |

  回复 `result: {}` 表示收下了（按键是进了队列），拒绝时 `error.message` 说明原因。平台目前不等 `card.set` 和 `key.press` 的回复。

- **IO → 平台**（通知）：`event.cardStateChanged`、`event.cardConsumed`、`event.ledSet`、`event.cabinetSnapshot`、`event.readersChanged`，以及 `line.heard`。这些在旧格式里也是同样的写法。

### 3.8 Koishi Bot

连接 `GET /integration/ws`，用 Bot 凭据，交给店铺的 `ShopHub` 而不是 `MachineRelay`：它服务整家店，多一层中继只会让每条命令多转一次。

| 方向 | `method` | 内容 |
| --- | --- | --- |
| Bot → 平台 | `node.hello` | `{ version, model: "koishi", features: ["chat.command", "line.keep"], name? }`。设置变化后平台发 `node.configChanged`，Bot 再报到一次 |
| 平台 → Bot | `node.setConfig` | `{ schedules: { timeZone, rules } }`，每次报到后必发，定时播报的规则可以为空 |
| Bot → 平台 | `chat.command`（请求） | `{ name, args, from, target?, channel, … }`，字段见 [命令协议](integrations-and-machines.md)。同一个 `id` 只执行一次，重发得到同样的回答 |
| 平台 → Bot | `chat.say` | `{ message, to?, replyTo? }`。`replyTo` 是它回答的那条命令的 `id`；没有就是店内动态 |
| 平台 → Bot | 对 `chat.command` 的回复 | `result: {}`：这条命令的话说完了，可能一句都没有 |
| Bot → 平台 | `chat.names` | `{ names: [{ provider, subject, name }] }`，每次至多 500 条 |
| Bot → 平台 | `api.request`（请求） | `{ method, path, query?, body? }`，回复的 `result` 是 `{ status, body, serverMs? }` |
| 双向 | `line.keep`／`line.drop`／`line.heard` | 同 3.6 |
| Bot → 平台 | `node.heartbeat` | `{ ha: [...] }`，所有连接一条消息。**只在替平台保持连接时才发**，用来续租 |

- 连接是否还活着由文本 `ping`／`pong` 判断，每 30 秒一次。它不是协议消息，由运行时自动回复，不唤醒 Hub。
- 读不懂的请求回 JSON-RPC 错误（`-32601` 没有这个方法，`-32602` 内容不对），读不懂的通知忽略。

### Launcher 更新检查、源配置与手动/离线更新

- **平台中转端点（`/node/launcher/*`）**：节点携带 `Authorization: Bearer <launcher_token>` 访问 `GET /node/launcher/update.json` 与 `GET /node/launcher/download/<version>/prism-launcher.exe`。服务端校验启用的 `launcher` 节点令牌后代理官方 GitHub Release 清单（改写 `url` 指向平台自身下载端点并保留可选 `signature`）并流式转发 EXE 资产，支持 Cloudflare Cache API 缓存与 `Range` / `If-Range` 断点续传；服务端可通过 `LAUNCHER_UPDATE_REPO` 和 `LAUNCHER_UPDATE_MIRROR_PREFIX` 环境变量覆写上游仓库与镜像前缀。
- **更新源（`updateSource`）与下载容错**：默认通过 `platform` 中转获取更新，也可通过 `PUT /api/v1/merchant/machines/:id/host/config` 切换为 `github`、`mirror`（重写 GitHub Release/Asset 主机地址）或 `custom`（自定义 HTTPS 清单）；本地 `launcher.json` 的 `update_url` 优先级高于远端 `updateSource`。节点令牌仅在目标 URL 与平台同源时附带。更新器与远程下载共用底层 `http_download` 抗断流引擎：采用 15s 连接超时 + 30s 分块超时、`1s`/`2s`/`4s` 指数退避、进展感知重试（连续无进展最多重试 3 次，清单元总尝试 4 次、更新 EXE 总尝试 8 次）、支持强 `ETag` 或校验和的 `Range` / `If-Range` 续传与提前 EOF/`416` 处理，可选校验证书 Ed25519 签名，并在落盘前对 `.exe.tmp` 校验 PE 架构头并执行 `--self-check` 防砖探测。
- **检查与手动应用**：店家主机命令 `{"action":"update.check"}` 转成 `host.update.check`（等待上限 95 秒）；`{"action":"update.apply","path"|"url",...}` 经 DeviceBus 审计（`url`、`sha256`、`signature` 走 transient 不入审计载荷）转成 `host.update.apply`（等待上限 125 秒），从机台本地受控目录或 HTTPS 直链校验（PE 头 + 可选 SHA-256/签名 + `--self-check`）并热替换磁盘 EXE，返回 `status: "pending"` 与 `version`。离线时将 `prism-launcher.exe.new`（及可选 `.exe.new.sig`）放置于主程序旁，启动时同样经 `--self-check` 自检后自动替换并重拉起新版（失败则隔离为 `.exe.new.invalid`）。自动检查默认每 6 小时一次，新版在下次启动生效，不重启当前游戏。部署、签名与发布细节见 `clients/prism-launcher/README.md`。

### Launcher 游戏守护

Launcher 本地每秒检查最后成功启动的游戏 Job Object；全部进程退出后延迟拉起，连续退出采用 2–60 秒退避，稳定运行 60 秒后重置。离线仍守护，主动切换后守护新程序，被配置移除的程序不再拉起。仅处理进程树退出（含正常关闭），不检测卡死，具体行为见 Launcher README。

### Launcher 远程下载与滑块验证转发

商户后台可通过 `download.inspect` 解析 QQ 闪传（支持整段分享文案与递归子目录）或普通 HTTPS 直链的文件列表，并自动检查机台目标目录的同名冲突（严格受 `allowed_roots` 路径沙箱约束）。确认勾选与覆盖/跳过策略后通过 `download.start` 在 Launcher 后台流式落盘（HTTPS 直链与 QQ 闪传文件流共用 `http_download` 抗断流断点续传引擎：60s 分块超时、`1s`/`2s`/`4s` 指数退避、连续无进展最多重试 3 次与有进展单文件最多 16 次尝试、强 `ETag`/SHA-1 校验下的 `Range`/`If-Range` 续传与即时取消；QQ 闪传自动做 SHA-1 校验，先写临时文件再原子替换），进度由 `GET /machines/:id/host/download` 静默轮询。若 QQ 闪传触发 `170019016` 人机风控，任务暂停为 `captcha_required` 并在后台弹出腾讯官方滑块组件，店家亲自完成验证后经 `download.captcha` 将凭证转发给 Launcher 继续下载。

下载完成、失败或首次触发滑块验证时，Launcher 经 WebSocket 主动上报 JSON-RPC 通知 `event.download`（压缩包/容器解包完成或失败上报 `event.archive`，游戏进程树退出被守护自动拉起时上报 `event.gameRestarted`；断线期间最多缓存在本地队列 16 条并在重连后补发）。`MachineRelay` 将其以及三类边缘节点的 `node.online` / `node.offline` 状态翻转写入 `DeviceBus` 事件流，持久化到操作历史并可供 Bot 播报组订阅监听。同一游戏相隔不到 10 分钟的重启记为同一轮故障（后续事件带 `repeat: true`），只播报第一次，每次仍记录。

### 机台间同步（Launcher 0.3.15）

平台先对源机台发 `host.sync.share`，再把返回的地址、端口和密钥放进 `source` 交给被改的机台；之后两台机台在局域网内直接传输，文件不经过平台。`source.label`（`{resourceId,name,dir}`）由平台填写，Launcher 随任务原样返回。商户接口：`POST …/host/commands` 的 `sync.share`、`sync.compare`、`sync.apply`、`sync.restore`、`sync.cancel` 写操作审计（只记 `from: label`，不记密钥）；进度与差异用 `GET /api/v1/merchant/machines/:id/host/sync?taskId&folder&offset&limit` 读取，不写审计。任务也出现在任务中心，`kind` 为 `sync`，状态依次为 `comparing` / `transferring` / `applying`，最后是 `completed`、`failed` 或 `cancelled`。

### Launcher 任务中心与维护

`GET /api/v1/merchant/machines/:id/host/tasks` 经设备管理权限校验调用 `host.tasks.list`，返回 `{ok,maintenance,program,tasks:[{kind,startedAt,canRetry,task}]}`；只读，不写操作审计。页面不再定时读它：任务中心在屏幕上时，打开、发出指令、以及看板通道说机台有变化时读，只有任务正在进行且任务列表可见时才每 3 秒读一次进度；游戏项不读它，维护状态和当前游戏取自店铺列表的 `hostMaintenance`、`hostProgram`（见[集成与机台](integrations-and-machines.md)的看板一节）。下载/解包任务快照沿用现有字段，历史最多 30 项且只保存在 Launcher 当前进程内，重开页面可恢复进度。

主机命令 `maintenance.set {enabled:boolean}`、`tasks.retry {taskId}` 经 DeviceBus 审计，分别转为 `host.maintenance.set` / `host.tasks.retry`。维护开关持久保存到节点本地，暂停自动启动与崩溃守护但不终止当前游戏；结束后恢复。任务重试只接受失败/取消的历史任务，用当前目录限制重新验证；敏感下载参数和解包密码只留在 Launcher 内存，不经列表返回。取消沿用 download.cancel/archive.cancel。详情见 Launcher README。

主机命令 `log.read`（无参数）经 DeviceBus 审计转为 `host.log.read`，需设备管理权限，Launcher 0.3.9 起支持。节点返回本地持久化日志（`%LOCALAPPDATA%\PRiSM Launcher\launcher.log` 及轮转文件）最新的至多 512 KiB 文本：`content` 旧行在前，`size` 为全部日志字节数，超出上限时 `truncated` 为 `true`。日志跨重启与崩溃保留，含每次启动的分隔行与 panic 记录，可在节点重新上线后取回上次运行的日志；正文属敏感结果，只回给调用方，不写入操作审计。任务中心的「下载日志」按钮使用该命令。

任务中心在资源页的「Windows」里，按实际面板宽度自适应：内容区宽度至少 680px 时双栏，窄面板/手机单栏。已结束任务提供「删除记录」（`tasks.remove {taskId}` / `host.tasks.remove`，设备管理权限与操作审计）；只清除节点内的记录及重试参数，保留下载/解包文件。进行中任务必须先取消并等待后台线程退出。删除后轮询不恢复已移除记录。

「停止」（`stop` / `host.stop`，设备管理权限与操作审计）终止 Launcher 管理的整棵游戏 Job 进程树并等待退出（最多 5 秒），不影响其它程序。它只关掉当前游戏：不再拉起，也不进入维护，之后仍可由店员或玩家启动，下次开机照常启动默认游戏（Launcher 0.3.13 起；更早的版本只能在维护模式里停止）。对正在运行的游戏再次 `switch` 就是「重开」：旧进程树结束后重新打开同一游戏。维护模式只能手动开启和结束：开启期间不自动启动、不拉起，玩家也不能启动，重启机台后仍有效；结束时有游戏在运行就继续并恢复守护，没有就启动默认游戏。没有游戏时重复停止安全返回成功。状态轮询返回当前 `program`，停止后立即刷新顶栏。

Launcher 心跳增加可选布尔字段 `maintenance`，启动/重连及维护操作完成后立即上报，之后随 60 秒心跳同步。平台记录独立状态变化事件 `host.maintenance.changed`（payload.to 为开关值），与操作请求/结果审计分开；D1 按资源状态去重，相同状态、重连与平台休眠恢复不重复发事件。首次正常状态只建基线，首次发现维护开启会记事件。旧 Launcher / 非 Launcher 节点不更新维护状态。Bot「主机与硬件」新增「机台进入维护」「机台结束维护」两项（默认未开启，可分别配置播报组及自定义模板）；这两项与后端系统维护公告不同。

### PRiSM Agent（特权命令与 kiosk 配置）

Agent 节点固定为 `ag_<machineId>`，随节点 ID 绑定机台，要求机台已绑定 Launcher（`host` 能力）；移除 `host` 能力或删除资源时一并删除。它不产生上线/离线事件，也不改写机台的 `host` 状态。令牌被拒（`401` / `403`）时 Agent 每 5 分钟重试，不会永久停止，机台停用后重新启用即可恢复。

管理接口（`packages/server/src/routes/platform/merchant-agent.ts`）**只允许店铺负责人与平台管理员**，设备管理权限不包含它（安装普通机台除外）；通用节点接口不列出、不创建、不修改 `agent` 节点：

- `GET /machines/:id/agent`：`{ provisioned, online, version }`。
- `POST /machines/:id/install`：`{ kiosk }`，返回一次性的 `{ wsUrl, launcherToken, agentToken }`，网页据此拼出一行安装命令（`irm <平台>/node/setup.ps1 | iex`，令牌通过 `$PrismLauncher` / `$PrismAgent` 变量传入）。公开端点 `GET /node/setup.ps1` 返回不含密钥的安装脚本，`GET /node/setup/prism-setup.exe` 中转 `launcher-updates` Release 中的安装程序（沿用 `LAUNCHER_UPDATE_REPO` 与 `LAUNCHER_UPDATE_MIRROR_PREFIX`）。每次调用都重新签发，旧令牌失效；`kiosk` 为 `false` 时 `agentToken` 为 `null`。`kiosk: false` 只需设备管理权限。
- `DELETE /machines/:id/agent`：删除节点并使令牌失效。
- `POST /machines/:id/agent/commands`：经 DeviceBus 审计后转发，成功返回 `{ ok: true, result }`。

| `action` | 节点方法 | 参数 | 结果 |
| --- | --- | --- | --- |
| `exec` | `agent.exec` | `{ script, passphrase, timeoutMs? }` | 同 `host.powershell` |
| `kiosk.get` | `agent.kiosk.get` | 无 | `{ configured, hidden, revision, xml, profiles, pending, lastRollback, canRestore, launcherPath, launcherMoved }` |
| `kiosk.edit` | `agent.kiosk.apply` | `{ revision, profileId?, add?, remove? }` | `{ changed, watched? }` |
| `kiosk.replace` | `agent.kiosk.apply` | `{ revision, xml }` | `{ changed, watched? }` |
| `kiosk.restore` | `agent.kiosk.restore` | 无 | `{ changed, watched? }` |
| `kiosk.blocked` | `agent.kiosk.blocked` | 无 | `{ items: [{ path, count, lastAt }] }` |
| `kiosk.accounts` | `agent.kiosk.accounts` | 无 | `{ items: [{ name, autoLogon }] }` |
| `kiosk.relocate` | `agent.kiosk.apply` | `{ revision }`（下发时带 `relocateLauncher: true`） | `{ changed, watched? }` |
| `kiosk.create` | `agent.kiosk.create` | `{ revision, account, apps?, overwrite? }`，`account` 为 `null` 时由 Windows 新建账号并自动登录 | `{ changed, watched? }` |
| `quiet.get` | `agent.quiet.get` | 无 | `{ items: [{ id, on, waiting, error, changes: [{ place, account, name, before, after, at }] }], history: [{ at, item, text }], error }` |
| `quiet.set` | `agent.quiet.set` | `{ items: { [id]: boolean } }`，`true` 为屏蔽 | 同 `quiet.get` |
| `self.get` | `agent.self.get` | 无 | `{ version, supported, auto, updating, updatedFrom, updatedAt, failure: { version, reason, at, count } \| null }`（0.3.17） |
| `self.update` | `agent.self.update` | 无 | `{ status: "current" \| "updating", version }`；`updating` 时服务会在几秒后断开并换成新版（0.3.17） |

平台连接时及主机配置变化时向 Agent 推送 `node.setConfig`：`{ allowedRoots?, updateSource? }`，取自机台的 `host` 能力。

**指令分流**：主机命令 `reboot`、`update.check`、`update.apply` 在 Agent 在线时改发 `agent.reboot`、`agent.update.check`、`agent.update.apply`（参数与权限不变），否则发给 Launcher。其余主机命令始终由 Launcher 执行。由 Agent 负责更新的 Launcher 会拒绝更新指令。

两者各自连接平台，在线状态互不代表，也不互相通信。`GET /machines/:id/host` 的 `online` 是 Launcher 的状态，`service` 为 `{ online, connection }` 或 `null`（未启用）是 Agent 的状态，设备管理权限即可读取；两处的 `connection` 标识当前连接，重新连接后改变，安装流程用它判断机台是否已装好或重启完成。网页平时只显示一个「机台在线」，只有一方掉线时才说明影响，并在任一在线时允许重启和更新。

`hidden` 表示机台有生效的 kiosk 但读不到内容，此时 `kiosk.create` 必须带 `overwrite: true`。`revision` 是当前 XML 的 SHA-256，机台上的配置已变化时拒绝写入。`watched` 表示 Agent 会在 kiosk 账号下次登录后检查 Launcher，并在失败时自动回滚。审计记录保存 `exec` 的完整脚本，不保存口令、整份 XML 或命令输出。安装、迁移、维护口令与回滚规则见 [`clients/prism-launcher/README.md`](../clients/prism-launcher/README.md)。

### Agent 自动更新（0.3.17）

Agent 启动 1 分钟后检查一次，之后每 6 小时检查，更新源与 Launcher 相同（`node.setConfig` 的 `updateSource`；`custom` 时读取同目录的 `agent-update.json`）；`launcher.json` 的 `auto_update: false` 同样关闭定期检查。负责人也可以在「Kiosk」页的「管理服务」点「检查更新」（`self.update`）。代码在 `clients/prism-launcher/src/bin/prism-agent/selfupdate.rs`。

- **平台中转**：`GET /node/launcher/agent.json` 与 `GET /node/launcher/download/<version>/prism-agent.exe`，`launcher` 与 `agent` 两种节点的令牌都可使用，缓存、续传与镜像规则同 Launcher 的端点。
- **必须有签名**：只接受与编译时内置公钥相符的 `agent-update.json`，不采用 `launcher.json` 的 `update_public_key`；没有内置公钥的构建不能自动更新。签名内容以 `prism-agent-update-v1` 开头，与 Launcher 的签名不能互换。只接受更高的版本。
- **准备**：下载并核对签名、SHA-256 与 PE 头后写入 `prism-agent.next.exe`，以 SYSTEM 执行 `--self-check`（kiosk 账号的白名单会拦截它，因此不能用登录账号）；再把当前版本复制为 `prism-agent.previous.exe` 并同样试运行。任何一步失败都不改动正在运行的服务。
- **替换**：等进行中的指令结束后，登记开机任务 `PRiSM Agent Update`，写入记录 `data\update.json`，启动旧版副本（`watch-update`）。由副本换入新版并重启服务；服务断开几秒，Launcher 与游戏不受影响，期间收到的指令会被拒绝。
- **确认**：新版连上平台并保持 15 秒即完成，副本删除记录与任务后退出。5 分钟内没有连上（包括断网），或更新期间机台重启超过 3 次，副本换回旧版并重启服务。
- **断电**：进行到哪一步由文件的 SHA-256 判断，开机任务会接着完成或换回旧版。
- **失败**：原因由 `self.get` 的 `failure` 返回并显示在网页上，同时记入 `data\update-history.json`；同一版本 6 小时后重试，连续失败 3 次后只能手动触发。副本的日志是 `data\agent-update.log`。
- **安装程序**：再次运行安装程序会先取消进行中的自动更新。0.3.17 之前的 Agent 需要这样升级一次。
- **兼容**：新版改动 `data` 中的文件格式时，旧版必须仍能读取，否则换回旧版后无法工作。

**发布与签名**：发布必须签名。仓库 Secret `LAUNCHER_UPDATE_SIGNING_KEY`（64 位十六进制 Ed25519 私钥种子或 PEM 私钥）用于派生编译期公钥 `PRISM_LAUNCHER_UPDATE_PUBKEY`，并为 `launcher-update.json` 与 `agent-update.json` 生成 `signature`（`clients/prism-launcher/scripts/update-manifest.mjs`）；main 上没有配置时构建失败，PR 构建不读取私钥。0.3.17 起的 Launcher 与 Agent 只接受这把私钥签名的更新：私钥要离线备份，丢失或更换后，已安装的机台都要重新运行一次安装程序。Release `launcher-v<版本>` 附带 `prism-launcher.exe`、`prism-agent.exe`、`prism-setup.exe` 与两份更新清单，`launcher-updates` 同步两份稳定清单。

CI 的 `agent-update` 任务在一次性的 Windows 机器上安装真正的服务，实际走一遍更新成功和自动换回（`clients/prism-launcher/scripts/agent-update-check.mjs`），不通过就不发布。
