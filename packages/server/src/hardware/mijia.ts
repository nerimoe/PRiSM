/**
 * Xiaomi's cloud for a Mijia account: signing in, reading and setting device
 * properties, and what a device's published specification says it has.
 *
 * It speaks as Xiaomi's own Home Assistant integration
 * (github.com/XiaoMi/ha_xiaomi_home), the only client Xiaomi lets third parties
 * use this way. Only accounts of mainland China have been tried.
 */
type Fetch = (url: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Larger than a JavaScript number holds, so the JSON that carries it is put together by hand. */
const CLIENT_ID = "2882303761520251711";
const API = "https://ha.api.io.mi.com";
const SIGN_IN = "https://account.xiaomi.com/oauth2/authorize";
/** The only address Xiaomi sends this client back to. Nothing answers there: the shop copies it from the address bar. */
const RETURN_ORIGIN = "http://homeassistant.local:8123";
const SPEC = "https://miot-spec.org/miot-spec-v2/instance";
/** How many properties one read may name. */
const READ_MAX = 150;
/** The code of a device that is not online. */
export const DEVICE_OFFLINE = -704042011;

/**
 * Xiaomi answered and said no. `unauthorized`: the access token is not (or no longer) good.
 */
export class MijiaError extends Error {
  constructor(message: string, readonly unauthorized = false) {
    super(message);
  }
}

export type MijiaTokens = { accessToken: string; refreshToken: string; /** ISO time. */ expiresAt: string };

/** One sign-in under way: what the link was made with, needed again to take up its answer. */
export type MijiaSignIn = { uuid: string; redirect: string; state: string };

const hex = (bytes: Uint8Array) => [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");

export async function newMijiaSignIn(): Promise<{ signIn: MijiaSignIn; url: string }> {
  const uuid = hex(crypto.getRandomValues(new Uint8Array(16)));
  const hook = crypto.getRandomValues(new BigUint64Array(1))[0]!.toString();
  const redirect = `${RETURN_ORIGIN}/api/webhook/${hook}`;
  const state = hex(new Uint8Array(await crypto.subtle.digest("SHA-1", new TextEncoder().encode(`d=ha.${uuid}`))));
  const query = new URLSearchParams({
    redirect_uri: redirect, client_id: CLIENT_ID, response_type: "code", device_id: `ha.${uuid}`, state, skip_confirm: "False",
  });
  return { signIn: { uuid, redirect, state }, url: `${SIGN_IN}?${query}` };
}

export type PastedAddress =
  | { ok: true; code: string }
  /** `unconfirmed`: still Xiaomi's own page. `other_sign_in`: the answer to another link. `unreadable`: neither. */
  | { ok: false; reason: "unconfirmed" | "other_sign_in" | "unreadable" };

/** What someone pasted from the address bar after signing in. */
export function readPastedAddress(pasted: string, signIn: MijiaSignIn): PastedAddress {
  let url: URL;
  try {
    url = new URL(pasted.trim());
  } catch {
    return { ok: false, reason: "unreadable" };
  }
  if (url.hostname === "account.xiaomi.com" || url.hostname.endsWith(".account.xiaomi.com")) return { ok: false, reason: "unconfirmed" };
  const code = url.searchParams.get("code");
  if (!code) return { ok: false, reason: "unreadable" };
  if (url.searchParams.get("state") !== signIn.state) return { ok: false, reason: "other_sign_in" };
  return { ok: true, code };
}

async function body(response: Response): Promise<{ code?: unknown; message?: unknown; result?: any }> {
  if (response.status === 401) throw new MijiaError("米家登录已失效", true);
  if (!response.ok) throw new Error(`Xiaomi answered HTTP ${response.status}`);
  return response.json();
}

async function tokens(fields: string, fetcher: Fetch, now: Date): Promise<MijiaTokens & { openId: string | null }> {
  const response = await fetcher(`${API}/app/v2/ha/oauth/get_token?${new URLSearchParams({ data: `{"client_id":${CLIENT_ID},${fields}}` })}`, {
    signal: AbortSignal.timeout(15_000),
  });
  const { code, message, result } = await body(response);
  if (code !== 0) throw new MijiaError(`小米没有接受这次登录（${String(message ?? code).slice(0, 200)}）`, true);
  if (typeof result?.access_token !== "string" || typeof result.refresh_token !== "string" || typeof result.expires_in !== "number")
    throw new Error("Xiaomi's token answer has no tokens");
  return {
    accessToken: result.access_token,
    refreshToken: result.refresh_token,
    expiresAt: new Date(now.getTime() + result.expires_in * 1000).toISOString(),
    openId: typeof result.openId === "string" && result.openId ? result.openId : null,
  };
}

export const exchangeMijiaCode = (signIn: MijiaSignIn, code: string, fetcher: Fetch = fetch, now = new Date()) =>
  tokens(`"redirect_uri":${JSON.stringify(signIn.redirect)},"code":${JSON.stringify(code)},"device_id":${JSON.stringify(`ha.${signIn.uuid}`)}`, fetcher, now);

/** Both tokens change; the old access token went on working when this was tried. */
export const refreshMijiaTokens = (redirect: string, refreshToken: string, fetcher: Fetch = fetch, now = new Date()): Promise<MijiaTokens> =>
  tokens(`"redirect_uri":${JSON.stringify(redirect)},"refresh_token":${JSON.stringify(refreshToken)}`, fetcher, now);

/** The account's nickname, to tell accounts apart; null when it cannot be read. */
export async function mijiaNickname(accessToken: string, fetcher: Fetch = fetch): Promise<string | null> {
  try {
    const response = await fetcher(`https://open.account.xiaomi.com/user/profile?${new URLSearchParams({ clientId: CLIENT_ID, token: accessToken })}`, {
      signal: AbortSignal.timeout(5_000),
    });
    const { data } = (await response.json()) as { data?: { miliaoNick?: unknown } };
    return typeof data?.miliaoNick === "string" && data.miliaoNick ? data.miliaoNick.slice(0, 80) : null;
  } catch {
    return null;
  }
}

async function call(path: string, accessToken: string, data: unknown, fetcher: Fetch, timeoutMs = 10_000): Promise<any> {
  const response = await fetcher(`${API}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Client-BizId": "haapi",
      "X-Client-AppId": CLIENT_ID,
      // No space: that is how Xiaomi reads it.
      Authorization: `Bearer${accessToken}`,
    },
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const { code, message, result } = await body(response);
  if (code !== 0) throw new MijiaError(`小米返回 ${String(code)} ${String(message ?? "").slice(0, 120)}`.trim());
  return result;
}

export type MijiaDevice = { did: string; name: string; urn: string; online: boolean };

export async function listMijiaDevices(accessToken: string, fetcher: Fetch = fetch, dids: string[] = []): Promise<MijiaDevice[]> {
  const devices: MijiaDevice[] = [];
  let start: string | undefined;
  // Bounded, so that an answer that always says there is more cannot hold a request.
  for (let page = 0; page < 20; page++) {
    const result = await call("/app/v2/home/device_list_page", accessToken, {
      limit: 200, get_split_device: true, get_third_device: true, dids, ...(start ? { start_did: start } : {}),
    }, fetcher);
    for (const device of result?.list ?? []) {
      if (typeof device?.did !== "string" || typeof device.name !== "string" || typeof device.spec_type !== "string") continue;
      devices.push({ did: device.did, name: device.name, urn: device.spec_type, online: device.isOnline === true });
    }
    if (!result?.has_more || typeof result.next_start_did !== "string" || !result.next_start_did) break;
    start = result.next_start_did;
  }
  return devices;
}

export type MijiaPropertyRef = { did: string; siid: number; piid: number };
export type MijiaValue = MijiaPropertyRef & { /** 0, or why there is no value, such as `DEVICE_OFFLINE`. */ code: number; value: unknown };

/** Properties as Xiaomi's cloud has them. One it does not answer is left out. */
export async function readMijiaProperties(accessToken: string, properties: readonly MijiaPropertyRef[], fetcher: Fetch = fetch): Promise<MijiaValue[]> {
  const values: MijiaValue[] = [];
  for (let start = 0; start < properties.length; start += READ_MAX) {
    const params = properties.slice(start, start + READ_MAX).map(({ did, siid, piid }) => ({ did, siid, piid }));
    const result = await call("/app/v2/miotspec/prop/get", accessToken, { datasource: 1, params }, fetcher);
    for (const item of Array.isArray(result) ? result : []) {
      if (typeof item?.did !== "string") continue;
      values.push({ did: item.did, siid: item.siid, piid: item.piid, code: typeof item.code === "number" ? item.code : 0, value: item.value });
    }
  }
  return values;
}

/** Set properties. Throws when the call fails; answers why a property was not taken, or null when all were. */
export async function setMijiaProperties(
  accessToken: string,
  properties: ReadonlyArray<MijiaPropertyRef & { value: unknown }>,
  fetcher: Fetch = fetch,
): Promise<string | null> {
  const result = await call("/app/v2/miotspec/prop/set", accessToken, { params: properties }, fetcher);
  const refused = (Array.isArray(result) ? result : []).find((item) => typeof item?.code === "number" && item.code < 0);
  if (!refused) return null;
  return refused.code === DEVICE_OFFLINE ? "米家设备离线" : `米家设备没有接受（${refused.code}）`;
}

// What a device has, from its specification.

type SpecProperty = {
  iid: number; type: string; format: string; access: string[];
  "value-range"?: [number, number, number]; "value-list"?: Array<{ value: number; description: string }>;
};
type Spec = { type: string; services?: Array<{ iid: number; type: string; description?: string; properties?: SpecProperty[] }> };

/** `urn:miot-spec-v2:service:switch:0000780C:…` is a `switch`. */
const kindOf = (type: string) => type.split(":")[3] ?? "";

/** A specification never changes under its name, so one read is good for as long as this isolate lives. */
const specs = new Map<string, Promise<Spec>>();
export function mijiaSpec(urn: string, fetcher: Fetch = fetch): Promise<Spec> {
  const known = specs.get(urn);
  if (known) return known;
  const read = fetcher(`${SPEC}?${new URLSearchParams({ type: urn })}`, { signal: AbortSignal.timeout(8_000) }).then(async (response) => {
    if (!response.ok) throw new Error(`miot-spec.org answered HTTP ${response.status}`);
    return (await response.json()) as Spec;
  });
  if (fetcher === fetch) {
    specs.set(urn, read);
    read.catch(() => specs.delete(urn));
  }
  return read;
}

type At = { siid: number; piid: number };

/**
 * Where an air conditioner keeps what the platform shows and sets. Kept with
 * the resource, so running it never needs the specification again.
 */
export type MijiaClimateMap = {
  on: At;
  mode?: At & { values: Array<[value: number, mode: string]> };
  target?: At & { min: number; max: number; step: number };
  fan?: At & { values: Array<[value: number, name: string]> };
  room?: At;
};

/** Home Assistant's names for modes, which are the platform's. */
const MODES: Record<string, string> = {
  auto: "auto", cool: "cool", heat: "heat", dry: "dry", dehumidify: "dry", fan: "fan_only", fanonly: "fan_only", heatcool: "heat_cool",
};

const usable = (property: SpecProperty) => property.access.includes("read") && property.access.includes("write");
const wordsOf = (description: string) => description.trim().toLowerCase();

/** A device's switches: `2/1` is property 1 of service 2. A strip with several has one for each outlet. */
export function mijiaSwitches(spec: Spec): At[] {
  return (spec.services ?? [])
    .filter((service) => ["switch", "outlet"].includes(kindOf(service.type)))
    .flatMap((service) => (service.properties ?? [])
      .filter((property) => kindOf(property.type) === "on" && property.format === "bool" && usable(property))
      .map((property) => ({ siid: service.iid, piid: property.iid })));
}

/** Null for a device that is not an air conditioner. */
export function mijiaClimate(spec: Spec): MijiaClimateMap | null {
  const services = spec.services ?? [];
  const main = services.find((service) => kindOf(service.type) === "air-conditioner");
  const find = (kind: string, name: string, writes = true) => {
    const service = services.find((one) => kindOf(one.type) === kind);
    const property = service?.properties?.find((one) => kindOf(one.type) === name && (writes ? usable(one) : one.access.includes("read")));
    return service && property ? { siid: service.iid, piid: property.iid, property } : null;
  };
  const on = main && find("air-conditioner", "on");
  if (!on) return null;
  const at = ({ siid, piid }: At) => ({ siid, piid });
  const mode = find("air-conditioner", "mode");
  const target = find("air-conditioner", "target-temperature");
  const fan = find("fan-control", "fan-level") ?? find("air-conditioner", "fan-level");
  const room = find("environment", "temperature", false);
  const modes = (mode?.property["value-list"] ?? [])
    .map(({ value, description }) => [value, MODES[wordsOf(description).replace(/[^a-z]/g, "")]] as const)
    .filter((entry): entry is readonly [number, string] => !!entry[1])
    .map(([value, name]): [number, string] => [value, name]);
  const levels = (fan?.property["value-list"] ?? []).map(({ value, description }): [number, string] => [value, wordsOf(description)]);
  const range = target?.property["value-range"];
  return {
    on: at(on),
    ...(mode && modes.length ? { mode: { ...at(mode), values: modes } } : {}),
    ...(target && range ? { target: { ...at(target), min: range[0], max: range[1], step: range[2] } } : {}),
    // A level is chosen by its name, so two of the same name could not be told apart.
    ...(fan && levels.length && new Set(levels.map(([, name]) => name)).size === levels.length ? { fan: { ...at(fan), values: levels } } : {}),
    ...(room ? { room: at(room) } : {}),
  };
}
