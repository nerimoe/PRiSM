/**
 * The shop's Mijia accounts: signing in, the devices an account has, and
 * removing one. Owners and managers only; no token is ever sent out.
 *
 * Xiaomi sends a signed-in account back to an address nothing answers at, so
 * whoever signs in copies the address from the address bar and pastes it here.
 */
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { AppBindings } from "../../bindings.js";
import { decryptSecret, encryptSecret } from "../../crypto.js";
import { renewMijiaToken } from "../../durable-objects/shop-hub-client.js";
import { commitConfig } from "../../events/config-events.js";
import {
  MijiaError, exchangeMijiaCode, listMijiaDevices, mijiaClimate, mijiaNickname, mijiaSpec, mijiaSwitches, newMijiaSignIn, readPastedAddress,
  type MijiaClimateMap, type MijiaSignIn,
} from "../../hardware/mijia.js";
import { jsonError } from "../../http.js";
import { logger } from "../../log.js";
import { requireUser } from "../../middleware/auth.js";
import {
  getMijiaAccount, listMijiaAccounts, mijiaAccountEffect, mijiaAccountRemoval, newMijiaAccount, openMijiaAccount, type StoredMijiaAccount,
} from "../../resources/capabilities/mijia-accounts.js";
import { afterHaChange } from "./merchant-ha.js";
import { assertResourceShop, canConfigureResource, encryptionKey } from "./merchant-resources.js";

const log = logger("mijia");

export const merchantMijiaRouter = new Hono<AppBindings>();
type C = Context<AppBindings>;

/** How long a sign-in link may take to come back. */
const SIGN_IN_MS = 30 * 60_000;

async function shopFromQuery(c: C, write: boolean) {
  const user = requireUser(c);
  const shopId = c.req.query("shopId");
  if (!shopId) jsonError(400, "请选择店铺", "SHOP_REQUIRED");
  await assertResourceShop(c, user, shopId);
  const canConfigure = await canConfigureResource(c, user, shopId);
  if (write && !canConfigure) jsonError(403, "只读账号不能配置资源", "FORBIDDEN");
  return { user, shopId };
}

async function usage(c: C, shopId: string): Promise<Map<string, number>> {
  const rows = await c.env.DB.prepare(
    `SELECT json_extract(config_json, '$.connectionId') AS id, COUNT(*) AS n FROM device_capabilities
     WHERE shop_id = ? AND capability IN ('power', 'climate') GROUP BY 1`,
  ).bind(shopId).all<{ id: string | null; n: number }>();
  return new Map(rows.results.filter((row) => row.id).map((row) => [row.id!, row.n]));
}

const present = (account: StoredMijiaAccount, devices: number) => ({
  id: account.id, name: account.name, signInNeeded: account.signInNeeded, devices, updatedAt: account.updatedAt,
});

async function accountOf(c: C, shopId: string) {
  const account = await getMijiaAccount(c.env.DB, shopId, c.req.param("id")!);
  if (!account) jsonError(404, "没有找到这个米家账号", "MIJIA_ACCOUNT_NOT_FOUND");
  return account;
}

/** Ask Xiaomi with the account's token, renewing it once if it is not good. */
export async function withMijiaAccount<T>(c: C, shopId: string, account: StoredMijiaAccount, run: (accessToken: string) => Promise<T>): Promise<T> {
  const open = await openMijiaAccount(account, encryptionKey(c));
  if (!open) jsonError(409, "米家账号需要重新登录", "MIJIA_SIGN_IN_NEEDED");
  try {
    return await run(open.accessToken).catch(async (error) => {
      if (!(error instanceof MijiaError) || !error.unauthorized) throw error;
      const renewed = await renewMijiaToken(c.env, shopId, account.id, open.accessToken);
      if (!renewed) jsonError(409, "米家账号需要重新登录", "MIJIA_SIGN_IN_NEEDED");
      return run(renewed);
    });
  } catch (error) {
    if (error instanceof Error && "status" in error) throw error;
    log.warn("could not ask Xiaomi for a shop's account", { shopId, accountId: account.id, error });
    jsonError(502, error instanceof MijiaError ? error.message : "小米未响应，请稍后再试", "MIJIA_UNAVAILABLE");
  }
}

merchantMijiaRouter.get("/mijia-accounts", async (c) => {
  const { shopId } = await shopFromQuery(c, false);
  const [accounts, used] = await Promise.all([listMijiaAccounts(c.env.DB, shopId), usage(c, shopId)]);
  return c.json({ accounts: accounts.map((account) => present(account, used.get(account.id) ?? 0)) });
});

/** A link to sign in with, and the sealed ticket that has to come back with its answer. */
merchantMijiaRouter.post("/mijia-accounts/sign-in", async (c) => {
  const { user, shopId } = await shopFromQuery(c, true);
  const { signIn, url } = await newMijiaSignIn();
  const ticket = await encryptSecret(JSON.stringify({ signIn, shopId, userId: user.id, until: Date.now() + SIGN_IN_MS }), encryptionKey(c));
  return c.json({ url, ticket });
});

const signedIn = z.object({ ticket: z.string().min(1).max(4096), address: z.string().trim().min(1).max(4096) });

merchantMijiaRouter.post("/mijia-accounts", async (c) => {
  const { user, shopId } = await shopFromQuery(c, true);
  const body = signedIn.parse(await c.req.json());
  const ticket = await decryptSecret(body.ticket, encryptionKey(c))
    .then((value) => JSON.parse(value) as { signIn: MijiaSignIn; shopId: string; userId: string; until: number }).catch(() => null);
  if (!ticket || ticket.shopId !== shopId || ticket.userId !== user.id || !(ticket.until > Date.now()))
    jsonError(409, "登录链接已过期，请重新打开登录页面", "MIJIA_SIGN_IN_EXPIRED");
  const pasted = readPastedAddress(body.address, ticket.signIn);
  if (!pasted.ok) {
    if (pasted.reason === "unconfirmed")
      jsonError(400, "这还是小米的授权页面。请先在那个页面点「同意」，等跳到打不开的页面后再复制网址", "MIJIA_NOT_CONFIRMED");
    if (pasted.reason === "other_sign_in") jsonError(400, "这个网址来自另一次登录，请用刚打开的登录页面重新登录", "MIJIA_OTHER_SIGN_IN");
    jsonError(400, "网址里没有登录结果，请复制地址栏里 homeassistant.local 开头的完整网址", "MIJIA_ADDRESS_UNREADABLE");
  }
  let account: StoredMijiaAccount;
  try {
    const tokens = await exchangeMijiaCode(ticket.signIn, pasted.code);
    if (!tokens.openId) throw new Error("Xiaomi did not say whose account it is");
    const name = await mijiaNickname(tokens.accessToken) ?? "米家账号";
    account = await newMijiaAccount({ openId: tokens.openId, name, signIn: ticket.signIn, tokens }, encryptionKey(c));
  } catch (error) {
    log.warn("a Mijia sign-in failed", { shopId, error });
    if (error instanceof MijiaError) jsonError(400, "小米没有接受这次登录，网址可能已用过或过期，请重新登录", "MIJIA_SIGN_IN_REFUSED");
    jsonError(502, "小米未响应，请稍后再试", "MIJIA_UNAVAILABLE");
  }
  await commitConfig({
    db: c.env.DB, env: c.env, shopId, editor: user, event: "mijia_account.signed_in", name: account.name,
    effects: [await mijiaAccountEffect(c.env.DB, shopId, account)],
  });
  afterHaChange(c, shopId);
  return c.json({ account: present(account, (await usage(c, shopId)).get(account.id) ?? 0) });
});

merchantMijiaRouter.delete("/mijia-accounts/:id", async (c) => {
  const { user, shopId } = await shopFromQuery(c, true);
  const account = await accountOf(c, shopId);
  if ((await usage(c, shopId)).get(account.id)) jsonError(409, "还有设备在使用这个米家账号", "MIJIA_ACCOUNT_IN_USE");
  await commitConfig({
    db: c.env.DB, env: c.env, shopId, editor: user, event: "mijia_account.deleted", name: account.name,
    effects: [await mijiaAccountRemoval(c.env.DB, shopId, account)],
  });
  afterHaChange(c, shopId);
  return c.json({ ok: true });
});

/** What a resource can be bound to on this account: every switch, and every air conditioner. */
merchantMijiaRouter.get("/mijia-accounts/:id/devices", async (c) => {
  const { shopId } = await shopFromQuery(c, true);
  const account = await accountOf(c, shopId);
  const devices = await withMijiaAccount(c, shopId, account, (token) => listMijiaDevices(token));
  // Only kinds that can be bound; each kind of device is looked up once.
  const urns = [...new Set(devices.map((device) => device.urn))].filter((urn) => /:(outlet|switch|power-strip|relay|air-conditioner|air-condition-outlet):/.test(urn));
  let unread = 0;
  const specs = new Map(await Promise.all(urns.map(async (urn) => [urn, await mijiaSpec(urn).catch((error) => {
    unread += 1;
    log.warn("could not read a Mijia device's specification", { urn, error });
    return null;
  })] as const)));
  if (unread && unread === urns.length) jsonError(502, "暂时读不到米家设备的规格，请稍后再试", "MIJIA_SPEC_UNAVAILABLE");
  const power: Array<{ entityId: string; name: string; online: boolean }> = [];
  const climate: typeof power = [];
  for (const device of devices) {
    const spec = specs.get(device.urn);
    if (!spec) continue;
    if (mijiaClimate(spec)) climate.push({ entityId: device.did, name: device.name, online: device.online });
    const switches = mijiaSwitches(spec);
    switches.forEach(({ siid, piid }, index) => power.push({
      entityId: `${device.did}/${siid}/${piid}`, name: switches.length > 1 ? `${device.name} ${index + 1}` : device.name, online: device.online,
    }));
  }
  return c.json({ power, climate, unread });
});

/** How an air conditioner is run, looked up when a resource is bound to it. */
export async function climateOfMijia(c: C, shopId: string, accountId: string, did: string): Promise<MijiaClimateMap> {
  const account = await getMijiaAccount(c.env.DB, shopId, accountId);
  if (!account) jsonError(400, "没有找到这个米家账号", "MIJIA_ACCOUNT_NOT_FOUND");
  const device = (await withMijiaAccount(c, shopId, account, (token) => listMijiaDevices(token, fetch, [did]))).find((one) => one.did === did);
  if (!device) jsonError(400, "这个米家账号里没有这台空调", "MIJIA_DEVICE_NOT_FOUND");
  const spec = await mijiaSpec(device.urn).catch(() => null);
  if (!spec) jsonError(502, "暂时读不到米家设备的规格，请稍后再试", "MIJIA_SPEC_UNAVAILABLE");
  const climate = mijiaClimate(spec);
  if (!climate) jsonError(400, "这台米家设备不是空调", "MIJIA_DEVICE_NOT_FOUND");
  return climate;
}
