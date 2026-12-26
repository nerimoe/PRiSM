import type { ShopPermission } from "@prism/core";

export const MCP_READ_PERMISSIONS = [
  "read:players",
  "read:billing",
  "read:reports",
  "read:resources",
  "read:machines",
  "manage:authorizations",
] as const;

export const MCP_WRITE_PERMISSIONS = [
  "write:players",
  "write:sessions",
  "write:billing",
  "write:resources",
  "write:devices",
  "write:machines",
  "write:files",
  "write:shell",
  "write:kiosk",
] as const;

export const ALL_MCP_PERMISSIONS = [
  ...MCP_READ_PERMISSIONS,
  ...MCP_WRITE_PERMISSIONS,
] as const;

export type McpReadPermission = (typeof MCP_READ_PERMISSIONS)[number];
export type McpWritePermission = (typeof MCP_WRITE_PERMISSIONS)[number];
export type McpPermission = (typeof ALL_MCP_PERMISSIONS)[number];
export type McpPermissionRisk = "low" | "medium" | "high" | "critical";

export type McpPermissionDefinition = {
  id: McpPermission;
  group: "read" | "write";
  requiredScope: "prism:read" | "prism:write";
  risk: McpPermissionRisk;
  title: { zh: string; en: string };
  description: { zh: string; en: string };
  tools: readonly string[];
  /** Left unticked on the consent page and out of every default; the user has to choose it. */
  optIn?: true;
};

export const MCP_PERMISSION_DEFINITIONS: readonly McpPermissionDefinition[] = [
  {
    id: "read:players",
    group: "read",
    requiredScope: "prism:read",
    risk: "low",
    title: { zh: "玩家与资产查看", en: "Players & live sessions" },
    description: {
      zh: "查看在店与全部玩家、余额与资产持仓、场次详情、在店态势与操作预览。",
      en: "Read live and registered players, wallet balances, asset holdings, session details, live status, and action previews.",
    },
    tools: [
      "list_players",
      "get_player",
      "get_player_session",
      "get_live_status",
      "preview_player_action",
    ],
  },
  {
    id: "read:billing",
    group: "read",
    requiredScope: "prism:read",
    risk: "low",
    title: { zh: "计费与礼物查看", en: "Billing & gifts" },
    description: {
      zh: "查看资产定义、计费效果、计费方案、调价计划、礼物兑换码及模拟计费。",
      en: "Read asset definitions, pricing effects, pricing plans, scheduled changes, gifts, codes, and billing simulations.",
    },
    tools: [
      "list_billing_catalog",
      "simulate_billing",
    ],
  },
  {
    id: "read:reports",
    group: "read",
    requiredScope: "prism:read",
    risk: "low",
    title: { zh: "账单、报表与统一事件检索", en: "Bills, reports & unified event logs" },
    description: {
      zh: "检索全店统一事件与审计记录、查看营业分析与汇总报表及已结账账单。",
      en: "Search unified shop events and audit logs, read revenue analytics/reports, and query settled bills.",
    },
    tools: [
      "list_events",
      "list_event_types",
      "get_reports",
      "query_checkouts",
    ],
  },
  {
    id: "read:resources",
    group: "read",
    requiredScope: "prism:read",
    risk: "low",
    title: { zh: "店铺、资源与设备状态", en: "Shop, resources & devices" },
    description: {
      zh: "查看店铺设置、机台与门禁资源、资源组、占用情况、设备状态、连接和边缘节点。",
      en: "Read shop info, resources, resource groups, occupancy, device states, connections, and edge nodes.",
    },
    tools: [
      "get_shop_info",
      "list_resources",
    ],
  },
  {
    id: "read:machines",
    group: "read",
    requiredScope: "prism:read",
    risk: "low",
    title: { zh: "机台画面与日志", en: "Machine screens & logs" },
    description: {
      zh: "查看机台的在线状态、当前游戏、任务、启动器日志和屏幕截图。需要设备管理权限。",
      en: "Read a machine's status, running game, tasks, Launcher log, and screenshots. Needs device management permission.",
    },
    tools: ["get_machine_status", "read_machine_log", "capture_machine_screen"],
  },
  {
    id: "manage:authorizations",
    group: "read",
    requiredScope: "prism:read",
    risk: "medium",
    title: { zh: "MCP 授权自管理", en: "MCP authorization management" },
    description: {
      zh: "允许该应用查询并主动撤销你的 MCP 授权记录。",
      en: "Allow this client to inspect and revoke your MCP authorizations.",
    },
    tools: ["list_mcp_authorizations", "revoke_mcp_authorization"],
  },
  {
    id: "write:players",
    group: "write",
    requiredScope: "prism:write",
    risk: "high",
    title: { zh: "玩家、余额与资产变更", en: "Players, wallet & assets" },
    description: {
      zh: "新建或启停玩家、修改报表/隐私选项、绑定解绑身份，并调整余额与发放/调整资产。",
      en: "Create/disable players, update report/privacy options, bind/unbind identities, and adjust balances or assets.",
    },
    tools: [
      "manage_player",
      "manage_player_identity",
      "adjust_player_balance",
    ],
  },
  {
    id: "write:sessions",
    group: "write",
    requiredScope: "prism:write",
    risk: "high",
    title: { zh: "场次、结账与前台收银", en: "Sessions, checkout & cashier" },
    description: {
      zh: "开始与结束场次、确认/改价/充值/批量结账、归档账单及前台收银建档与收款。",
      en: "Start/stop sessions, confirm/override/recharge/bulk checkouts, archive bills, and run cashier visits.",
    },
    tools: [
      "manage_player_session",
      "checkout_player",
      "set_checkout_archived",
      "manage_cashier",
    ],
  },
  {
    id: "write:billing",
    group: "write",
    requiredScope: "prism:write",
    risk: "high",
    title: { zh: "计费方案与兑换管理", en: "Pricing & redemptions" },
    description: {
      zh: "管理资产定义、计费效果、计费规则与调价计划，以及礼物与兑换码。",
      en: "Manage asset definitions, pricing effects, pricing plans, scheduled changes, presents, and codes.",
    },
    tools: [
      "manage_asset_definition",
      "manage_pricing_effect",
      "manage_pricing",
      "manage_presents",
    ],
  },
  {
    id: "write:resources",
    group: "write",
    requiredScope: "prism:write",
    risk: "high",
    title: { zh: "店铺设置与资源管理", en: "Shop settings & resources" },
    description: {
      zh: "修改店铺入场与报表设置，并创建、修改或删除资源与资源组。",
      en: "Update shop and report settings, and create, edit, or delete resources and resource groups.",
    },
    tools: [
      "update_shop_settings",
      "manage_resource",
    ],
  },
  {
    id: "write:devices",
    group: "write",
    requiredScope: "prism:write",
    risk: "critical",
    title: { zh: "实体设备控制", en: "Physical device control" },
    description: {
      zh: "直接向店内资源发送电源、门禁、投币、读卡、按键、空调或入座控制指令。",
      en: "Send power, door, coin, card, key, climate, or table commands directly to physical shop devices.",
    },
    tools: ["request_device_action"],
  },
  {
    id: "write:machines",
    group: "write",
    requiredScope: "prism:write",
    risk: "high",
    title: { zh: "机台启停与维护", en: "Machine games & maintenance" },
    description: {
      zh: "启动、停止、重开游戏，开关维护模式，重启或关闭主机，向游戏发送按键和文字，检查启动器更新。需要设备管理权限。",
      en: "Start, stop, or restart games, switch maintenance mode, reboot or shut down the computer, send keys and text to the game, and check for Launcher updates. Needs device management permission.",
    },
    tools: ["control_machine", "send_machine_input", "check_machine_update"],
  },
  {
    id: "write:files",
    group: "write",
    requiredScope: "prism:write",
    risk: "critical",
    title: { zh: "机台文件读写", en: "Machine files" },
    description: {
      zh: "读取、修改和新建机台上的文本文件，新建、改名、复制、删除文件和文件夹，从链接下载文件，解压压缩包，在两台机台之间对比和同步游戏目录。默认不勾选；没有给机台设置允许目录时，范围是启动器能访问的所有文件。",
      en: "Read, edit, and create text files on machines; create, rename, copy, and delete files and folders; download files from links; extract archives; compare and sync game folders between two machines. Off by default. Without allowed folders on the machine, this covers every file the Launcher can reach.",
    },
    tools: [
      "list_machine_files",
      "read_machine_file",
      "edit_machine_file",
      "create_machine_file",
      "restore_machine_file",
      "compare_machine_folders",
      "get_machine_sync",
      "apply_machine_sync",
      "restore_machine_sync",
      "cancel_machine_sync",
      "manage_machine_files",
      "download_to_machine",
      "extract_machine_archive",
      "get_machine_transfer",
      "manage_machine_task",
    ],
    optIn: true,
  },
  {
    id: "write:shell",
    group: "write",
    requiredScope: "prism:write",
    risk: "critical",
    title: { zh: "机台命令与启动配置", en: "Machine commands & game setup" },
    description: {
      zh: "在机台上执行任意 PowerShell 命令，修改游戏列表、启动路径和允许目录，从文件或链接安装启动器。等于完全控制这台电脑上的游戏账号，目录限制对它不起作用。以 SYSTEM 执行还需要负责人身份和机台的维护口令。默认不勾选。",
      en: "Run any PowerShell command on a machine, change its game list, start paths, and allowed folders, and install a Launcher from a file or link. This is full control of the machine's game account, and folder limits do not apply to it. Running as SYSTEM also needs the shop owner and the machine's maintenance passphrase. Off by default.",
    },
    tools: [
      "run_machine_powershell",
      "run_machine_system_command",
      "get_machine_setup",
      "set_machine_setup",
      "install_machine_update",
    ],
    optIn: true,
  },
  {
    id: "write:kiosk",
    group: "write",
    requiredScope: "prism:write",
    risk: "critical",
    title: { zh: "Kiosk、系统弹窗与后台服务", en: "Kiosk, Windows popups & background service" },
    description: {
      zh: "查看和修改机台的 Windows kiosk 配置（允许运行的程序、kiosk 账号），屏蔽或恢复 Windows 弹窗，查看和更新后台服务。配置错误可能让机台开机后进不了游戏。只有店铺负责人可用，默认不勾选。",
      en: "Read and change a machine's Windows kiosk configuration (allowed programs, kiosk account), block or restore Windows popups, and read and update the background service. A wrong configuration can keep the machine from reaching its game after start. Shop owner only. Off by default.",
    },
    tools: [
      "read_machine_kiosk",
      "change_machine_kiosk",
      "set_machine_popups",
      "update_machine_service",
    ],
    optIn: true,
  },
];

const permissionSet = new Set<string>(ALL_MCP_PERMISSIONS);
const writePermissionSet = new Set<string>(MCP_WRITE_PERMISSIONS);
const permissionOrder = new Map<McpPermission, number>(
  ALL_MCP_PERMISSIONS.map((permission, index) => [permission, index]),
);

export const MCP_TOOL_PERMISSION_MAP: Readonly<
  Record<string, McpPermission | "write:any" | "always">
> = Object.freeze({
  list_authorized_shops: "always",
  ...Object.fromEntries(
    MCP_PERMISSION_DEFINITIONS.flatMap((def) =>
      def.tools.map((tool) => [tool, def.id] as const),
    ),
  ),
  get_operation_status: "write:any",
});

export function isMcpPermission(value: string): value is McpPermission {
  return permissionSet.has(value);
}

export function isWritePermission(permission: McpPermission): boolean {
  return writePermissionSet.has(permission);
}

export function hasWritePermission(
  permissions: ReadonlySet<McpPermission> | readonly McpPermission[],
): boolean {
  for (const permission of permissions) {
    if (writePermissionSet.has(permission)) return true;
  }
  return false;
}

export function parseScopes(scope: string): Set<string> {
  return new Set(
    scope
      .split(/\s+/)
      .map((item) => item.trim())
      .filter(Boolean),
  );
}

export function formatScopes(scopes: Iterable<string>): string {
  const present = new Set(scopes);
  const ordered: string[] = [];
  for (const candidate of ["prism:read", "prism:write", "offline_access"]) {
    if (present.has(candidate)) ordered.push(candidate);
  }
  return ordered.join(" ") || "prism:read";
}

export function allowedPermissionsForScope(
  scope: string,
  canWriteRole = true,
): McpPermission[] {
  const scopes = parseScopes(scope);
  const allowWrite = scopes.has("prism:write") && canWriteRole;
  return allowWrite ? [...ALL_MCP_PERMISSIONS] : [...MCP_READ_PERMISSIONS];
}

export function defaultPermissionsForScope(scope: string): McpPermission[] {
  return preselectedPermissionsForScope(scope, true);
}

/** What a new authorization starts with: everything the scope allows except opt-in permissions. */
export function preselectedPermissionsForScope(
  scope: string,
  canWriteRole = true,
): McpPermission[] {
  return allowedPermissionsForScope(scope, canWriteRole).filter(
    (id) => !MCP_PERMISSION_DEFINITIONS.find((def) => def.id === id)?.optIn,
  );
}

export function normalizePermissions(
  raw: readonly string[],
  ceilingScope: string,
  canWriteRole = true,
): McpPermission[] {
  const allowed = new Set<McpPermission>(
    allowedPermissionsForScope(ceilingScope, canWriteRole),
  );
  const chosen = new Set<McpPermission>();
  for (const item of raw) {
    if (isMcpPermission(item) && allowed.has(item)) {
      chosen.add(item);
    }
  }
  return [...chosen].sort(
    (a, b) => (permissionOrder.get(a) ?? 0) - (permissionOrder.get(b) ?? 0),
  );
}

export function parseStoredPermissions(
  permissionsJson: string | null | undefined,
  fallbackScope: string,
): McpPermission[] {
  if (permissionsJson) {
    try {
      const parsed = JSON.parse(permissionsJson);
      if (Array.isArray(parsed)) {
        return normalizePermissions(
          parsed.filter((item): item is string => typeof item === "string"),
          fallbackScope,
          true,
        );
      }
    } catch {
      // Fall back to scope defaults when stored metadata is unreadable.
    }
  }
  return defaultPermissionsForScope(fallbackScope);
}

export function deriveEffectiveScope(
  requestedScope: string,
  permissions: readonly McpPermission[],
  offlineAccess: boolean,
): string {
  const requested = parseScopes(requestedScope);
  const scopes = new Set<string>(["prism:read"]);
  if (requested.has("prism:write") && hasWritePermission(permissions)) {
    scopes.add("prism:write");
  }
  if (requested.has("offline_access") && offlineAccess) {
    scopes.add("offline_access");
  }
  return formatScopes(scopes);
}

/**
 * Fine-grained shop permissions that unlock each MCP permission (OR semantics within each entry).
 * `owner` is for what only the shop's owner may do on the web as well.
 */
export const MCP_REQUIRED_SHOP_PERMISSIONS: Readonly<
  Record<McpPermission, readonly ShopPermission[] | "any" | "owner">
> = Object.freeze({
  "read:players": ["players.read", "sessions.read"],
  "read:billing": ["pricing.read", "assets.read"],
  "read:reports": ["reports.read", "audit.read"],
  "read:resources": ["resources.read"],
  "read:machines": ["resources.manage"],
  "manage:authorizations": "any",
  "write:players": ["players.manage", "players.balance"],
  "write:sessions": ["sessions.operate"],
  "write:billing": ["pricing.manage", "assets.manage"],
  "write:resources": ["resources.manage"],
  "write:devices": ["resources.operate"],
  "write:machines": ["resources.manage"],
  "write:files": ["resources.manage"],
  "write:shell": ["resources.manage"],
  "write:kiosk": "owner",
} as const satisfies Record<McpPermission, readonly ShopPermission[] | "any" | "owner">);

export function mcpPermissionAllowedForShop(
  mcpPermission: McpPermission,
  shop: { isOwner: boolean; permissions: readonly ShopPermission[] | ReadonlySet<ShopPermission> },
): boolean {
  if (shop.isOwner) return true;
  const set = shop.permissions instanceof Set ? shop.permissions : new Set(shop.permissions);
  const req = MCP_REQUIRED_SHOP_PERMISSIONS[mcpPermission];
  if (req === "owner") return false;
  if (req === "any") return set.size > 0;
  return req.some((perm) => set.has(perm));
}
