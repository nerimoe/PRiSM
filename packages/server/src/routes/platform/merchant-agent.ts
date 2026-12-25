/**
 * PRiSM Agent (`/api/v1/merchant/machines/:id/agent`).
 *
 * The Agent is a LocalSystem service beside a machine's Launcher. It has its own
 * credential and connection, so the kiosk account never relays its orders. Anything
 * here controls the whole PC: only the shop's owner may use it, not everyone who
 * manages devices.
 */
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { AppBindings } from "../../bindings.js";
import { commitConfig } from "../../events/config-events.js";
import { machineRelayNamespace } from "../../gateway/machine-relay-gateway.js";
import { DEFAULT_HOST_PS_TIMEOUT_MS, MAX_HOST_PS_TIMEOUT_MS } from "../../hardware/node-protocol.js";
import { jsonError } from "../../http.js";
import { requireUser, resolveUserShopAccess } from "../../middleware/auth.js";
import type { ActionName } from "../../resources/capabilities/catalog.js";
import { createRuntimeBus } from "../../resources/capabilities/runtime.js";
import { agentNodeEffect, agentNodeId, getNode, hashNodeToken, launcherNodeSyncEffect, mintNodeChannel, mintNodeToken, nodeRemoval } from "../../resources/nodes.js";
import { hostConfigOf, loadResource } from "../../resources/resource.js";
import { nodeWsUrl } from "./merchant-nodes.js";

export const merchantAgentRouter = new Hono<AppBindings>();
type C = Context<AppBindings>;

const MAX_KIOSK_XML_CHARS = 40 * 1024;

/** The machine and its Launcher; `owner` for whatever amounts to control of the whole PC. */
async function hostOf(c: C, owner: boolean) {
  const user = requireUser(c);
  const id = c.req.param("id")!;
  const row = await c.env.DB.prepare("SELECT shop_id FROM machines WHERE id=? AND enabled=1").bind(id).first<{ shop_id: string }>();
  if (!row) jsonError(404, "没有找到启用的机台", "DEVICE_NOT_FOUND");
  const access = await resolveUserShopAccess(c.env.DB, row.shop_id, user);
  if (owner && !access.isOwner) jsonError(403, "只有负责人可以管理 kiosk 和执行 SYSTEM 命令", "FORBIDDEN");
  if (!access.isOwner && !access.permissions.has("resources.manage")) jsonError(403, "需要设备管理权限", "FORBIDDEN");
  const device = await loadResource(c.env.DB, row.shop_id, id);
  if (!device) jsonError(404, "没有找到启用的机台", "DEVICE_NOT_FOUND");
  const host = hostConfigOf(device);
  if (!host) jsonError(409, "请先绑定 Launcher 节点", "HOST_NOT_BOUND");
  c.header("Cache-Control", "no-store");
  return { user, shopId: row.shop_id, device, host };
}

const ownedHost = (c: C) => hostOf(c, true);

merchantAgentRouter.get("/machines/:id/agent", async (c) => {
  const { shopId, device } = await ownedHost(c);
  const node = await getNode(c.env.DB, shopId, agentNodeId(device.id));
  const live = node ? await machineRelayNamespace(c.env)?.getByName(node.channel).nodeStatus().catch(() => null) : null;
  return c.json({ provisioned: !!node, online: live?.online ?? false, version: live?.version ?? null });
});

/**
 * What the installer needs to set this machine up, as one command.
 *
 * Every install gets new tokens: whether the machine still has its old ones, and where,
 * cannot be known from here. A Launcher that is connected stays so until it reconnects.
 */
merchantAgentRouter.post("/machines/:id/install", async (c) => {
  const parsed = z.object({ kiosk: z.boolean() }).safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) jsonError(422, "安装参数无效", "INVALID_INSTALL");
  const { kiosk } = parsed.data;
  const { user, shopId, device, host } = await hostOf(c, kiosk);
  const launcher = await getNode(c.env.DB, shopId, host.nodeId);
  const launcherToken = mintNodeToken("launcher");
  const agentToken = kiosk ? mintNodeToken("agent") : null;
  await commitConfig({
    db: c.env.DB, env: c.env, shopId, editor: user, event: "resource.updated", name: device.name, resourceId: device.id,
    effects: [
      await launcherNodeSyncEffect(c.env.DB, {
        shopId, machineName: device.name, machineEnabled: true, nodeId: host.nodeId,
        channel: launcher?.channel ?? mintNodeChannel("launcher"), credentialHash: await hashNodeToken(launcherToken),
      }),
      agentToken ? await agentNodeEffect(c.env.DB, {
        shopId, machineId: device.id, machineName: device.name, credentialHash: await hashNodeToken(agentToken),
      }) : null,
    ],
  });
  return c.json({ wsUrl: nodeWsUrl(c), launcherToken, agentToken }, 201);
});

merchantAgentRouter.delete("/machines/:id/agent", async (c) => {
  const { user, shopId, device } = await ownedHost(c);
  await commitConfig({
    db: c.env.DB, env: c.env, shopId, editor: user, event: "resource.updated", name: device.name, resourceId: device.id,
    effects: [await nodeRemoval(c.env.DB, shopId, agentNodeId(device.id), "agent")],
  });
  return c.json({ ok: true });
});

const kioskPaths = z.array(z.string().trim().min(1).max(1024)).max(64);

const agentCommandSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("exec"),
    script: z.string().min(1).max(32_768),
    passphrase: z.string().min(1).max(256),
    timeoutMs: z.number().int().min(1_000).max(MAX_HOST_PS_TIMEOUT_MS).default(DEFAULT_HOST_PS_TIMEOUT_MS),
  }),
  z.object({ action: z.literal("kiosk.get") }),
  z.object({
    action: z.literal("kiosk.edit"),
    revision: z.string().length(64),
    profileId: z.string().min(1).max(128).optional(),
    add: kioskPaths.default([]),
    remove: kioskPaths.default([]),
  }),
  z.object({
    action: z.literal("kiosk.replace"),
    revision: z.string().length(64),
    xml: z.string().min(1).max(MAX_KIOSK_XML_CHARS),
  }),
  z.object({ action: z.literal("kiosk.restore") }),
  z.object({ action: z.literal("kiosk.blocked") }),
  z.object({ action: z.literal("kiosk.accounts") }),
  z.object({ action: z.literal("quiet.get") }),
  /** The service's own version: how its updates went, and looking for one now. */
  z.object({ action: z.literal("self.get") }),
  z.object({ action: z.literal("self.update") }),
  /** Which of Windows' own dialogs stay away; the Agent knows the list and what was set before. */
  z.object({
    action: z.literal("quiet.set"),
    items: z.record(z.string().regex(/^[a-z_]{1,40}$/), z.boolean())
      .refine((items) => { const count = Object.keys(items).length; return count > 0 && count <= 32; }),
  }),
  /** Point the configuration at the Launcher the installer put in place. */
  z.object({ action: z.literal("kiosk.relocate"), revision: z.string().length(64) }),
  z.object({
    action: z.literal("kiosk.create"),
    revision: z.string().length(64),
    /** Null lets Windows create an account and sign it in by itself. */
    account: z.string().trim().min(1).max(64).nullable(),
    apps: kioskPaths.default([]),
    /** Replace a kiosk the machine has but cannot show; there is no going back from that. */
    overwrite: z.boolean().default(false),
  }),
]);

merchantAgentRouter.post("/machines/:id/agent/commands", async (c) => {
  const { user, shopId, device } = await ownedHost(c);
  const parsed = agentCommandSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) jsonError(422, "Agent 指令无效", "INVALID_AGENT_COMMAND");
  const cmd = parsed.data;
  let action: ActionName;
  let payload: Record<string, unknown> = {};
  let transient: Record<string, unknown> | undefined;
  switch (cmd.action) {
    case "exec":
      action = "host.agent.exec";
      // The whole script is kept: it ran with full control of the machine.
      payload = { script: cmd.script, timeoutMs: cmd.timeoutMs };
      transient = { passphrase: cmd.passphrase };
      break;
    case "kiosk.edit":
      if (!cmd.add.length && !cmd.remove.length) jsonError(422, "没有要修改的程序", "INVALID_AGENT_COMMAND");
      action = "host.agent.kiosk.apply";
      payload = { revision: cmd.revision, add: cmd.add, remove: cmd.remove, ...(cmd.profileId ? { profileId: cmd.profileId } : {}) };
      break;
    case "kiosk.replace":
      action = "host.agent.kiosk.apply";
      payload = { revision: cmd.revision };
      transient = { xml: cmd.xml };
      break;
    case "kiosk.relocate":
      action = "host.agent.kiosk.apply";
      payload = { revision: cmd.revision, relocateLauncher: true };
      break;
    case "kiosk.create":
      action = "host.agent.kiosk.create";
      payload = { revision: cmd.revision, account: cmd.account, apps: cmd.apps, overwrite: cmd.overwrite };
      break;
    case "quiet.set":
      action = "host.agent.quiet.set";
      payload = { items: cmd.items };
      break;
    default:
      action = `host.agent.${cmd.action}`;
  }
  const bus = createRuntimeBus({ db: c.env.DB, env: c.env, shopId, via: { channel: "merchant", resourceId: null } });
  const outcome = await bus.perform({
    device,
    action,
    actor: { type: "staff", staffId: user.id },
    payload,
    ...(transient ? { transient } : {}),
  });
  if (outcome.operation.status !== "succeeded") {
    return c.json({ ok: false, error: outcome.operation.failure ?? "Agent 指令执行失败" }, 409);
  }
  return c.json({ ok: true, result: outcome.result ?? {} });
});
