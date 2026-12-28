import { useState } from "react";
import type { ShopProduct } from "../../../api";
import { useI18n } from "../../../i18n";
import { AssetRows } from "../ShopProductsEditor";
import { useMerchant, useResource, useStaffApi, type Asset } from "../shared";
import { Confirm, PaneTitle, Row, SaveBar, Section, Switch, TaskResult, field, plainButton, primaryButton, quietButton, useTask } from "./ui";
import { patchResource, type PaneContext } from "./use-actions";

const blank = () => ({ assetType: "", assetCode: "", quantity: 1 });
const newProduct = (): ShopProduct => ({ id: crypto.randomUUID(), name: "", costs: [blank()], delivery: { kind: "physical", instructions: "" } });
const badAsset = (one: { assetType: string; assetCode: string; quantity: number }) =>
  !one.assetType || !one.assetCode || !Number.isFinite(one.quantity) || one.quantity <= 0;

/** One product of the shop: what is left of it, and what it is. `id` is absent for a new one. */
export function ProductPane({ context, id, onSaved, onRemoved }: {
  context: PaneContext; id?: string; onSaved: (id: string) => void; onRemoved: () => void;
}) {
  const { t } = useI18n();
  const { device, reload, canManage, brief } = context;
  const canStock = useMerchant().canAny("orders.manage", "resources.manage");
  const products = device.shop?.products ?? [];
  const saved = products.find((one) => one.id === id) ?? null;
  const [fresh] = useState(newProduct);
  const base = saved ?? fresh;
  const [draft, setDraft] = useState<ShopProduct | null>(null);
  const product = draft ?? base;
  const set = (patch: Partial<ShopProduct>) => setDraft({ ...product, ...patch });
  const request = useStaffApi();
  const definitions = useResource<{ assetDefinitions: Asset[] }>(canManage ? "asset-definitions" : null);
  const assets = definitions.data?.assetDefinitions ?? [];
  const task = useTask();
  const stock = useTask();
  const [counting, setCounting] = useState<"add" | "set" | null>(null);
  const [amount, setAmount] = useState("");
  const left = device.shopStock?.[base.id];
  const entered = /^\d+$/.test(amount) ? Number(amount) : null;
  const physical = product.delivery.kind === "physical";

  const setStock = (change: { add: number } | { set: number | null }) => stock.run("stock", async () => {
    await request(`resources/${device.id}/stock`, "POST", { productId: base.id, ...change });
    await reload();
    setCounting(null);
    setAmount("");
  });
  const save = (next: ShopProduct[]) => task.run("save", async () => {
    await patchResource(device, { shop: { products: next } });
    await reload();
    return true;
  });
  const problem = !product.name.trim() ? t("请填写商品名称")
    : !product.costs.length ? t("请添加玩家要支付的资产")
    : product.delivery.kind === "virtual" && !product.delivery.assets.length ? t("请添加玩家得到的资产")
    : [...product.costs, ...(product.delivery.kind === "virtual" ? product.delivery.assets : [])].some(badAsset) ? t("请选择资产并填写有效数量") : null;

  return (
    <>
      <PaneTitle title={saved ? saved.name : t("添加商品")}>
        {t(base.delivery.kind === "physical" ? "实体商品，玩家扫码兑换后自取" : "虚拟商品，兑换后自动到账")}
      </PaneTitle>
      {saved && (
        <div className="mt-5 grid gap-3">
          <div className="flex flex-wrap items-end gap-x-7 gap-y-4">
            {left === undefined
              ? <p className="text-lg font-semibold">{t("不限量")}</p>
              : <div>
                  <p className="rw-note !text-[13px]">{t("还剩")}</p>
                  <p className={`text-[44px] font-bold leading-none tabular-nums ${left === 0 ? "text-[var(--admin-fail)]" : ""}`}>{left}<span className="ml-1.5 text-base font-medium">{t("件")}</span></p>
                </div>}
            {canStock && left !== undefined && !counting && (
              <div className="rw-ops max-md:w-full">
                <button type="button" className={primaryButton} onClick={() => setCounting("add")}>{t("补货")}</button>
                <button type="button" className={plainButton} onClick={() => setCounting("set")}>{t("按盘点改")}</button>
              </div>
            )}
          </div>
          {counting && (
            <form className="flex flex-wrap items-center gap-2" onSubmit={(event) => { event.preventDefault(); if (entered !== null) void setStock(counting === "add" ? { add: entered } : { set: entered }); }}>
              <label className="text-[13px]" htmlFor="stock-count">{t(counting === "add" ? "补了多少件" : "现在一共多少件")}</label>
              <input id="stock-count" autoFocus className={`${field} w-24 tabular-nums`} inputMode="numeric" value={amount} onChange={(event) => setAmount(event.target.value)} />
              <button type="submit" className={primaryButton} disabled={!!stock.busy || entered === null || (counting === "add" && !entered)}>{t("确定")}</button>
              <button type="button" className={quietButton} onClick={() => { setCounting(null); setAmount(""); }}>{t("取消")}</button>
            </form>
          )}
          <TaskResult error={stock.error} message="" />
        </div>
      )}
      {canManage && !brief && (
        <Section title="设置">
          <Row label={t("商品名称")}>
            <input className={`${field} is-long`} maxLength={120} aria-label={t("商品名称")} placeholder={t("例如：冰镇矿泉水")} value={product.name} onChange={(event) => set({ name: event.target.value })} />
          </Row>
          <Row wide label={t("玩家支付")}>
            {definitions.data && !assets.length && <p className="rw-note">{t("请先在「资产」中创建可用于兑换的资产。")}</p>}
            <div className="rw-assets"><AssetRows label={t("消耗资产")} items={product.costs} assets={assets} onChange={(costs) => set({ costs })} /></div>
          </Row>
          <Row label={t("兑换方式")}>
            <select className={field} aria-label={t("兑换方式")} value={product.delivery.kind} onChange={(event) => set({ delivery: event.target.value === "physical" ? { kind: "physical", instructions: "" } : { kind: "virtual", assets: [blank()] } })}>
              <option value="physical">{t("实体商品，玩家自取")}</option>
              <option value="virtual">{t("虚拟商品，自动到账")}</option>
            </select>
          </Row>
          {product.delivery.kind === "physical"
            ? <Row label={t("取货说明")} note={t("兑换成功后显示给玩家")}>
                <input className={`${field} is-long`} maxLength={500} aria-label={t("取货说明")} placeholder={t("例如：从右侧冰箱取走一瓶")} value={product.delivery.instructions} onChange={(event) => set({ delivery: { kind: "physical", instructions: event.target.value } })} />
              </Row>
            : <Row wide label={t("玩家得到")}>
                <div className="rw-assets"><AssetRows label={t("发放资产")} items={product.delivery.assets} assets={assets} onChange={(items) => set({ delivery: { kind: "virtual", assets: items } })} /></div>
              </Row>}
          {saved && canStock && (
            <Row label={t("限量")} note={t(left === undefined ? "打开后从 0 件开始，再补货" : "关闭后不再计数")}>
              <Switch label={t("限量")} checked={left !== undefined} disabled={!!stock.busy} onChange={(on) => void setStock({ set: on ? 0 : null })} />
            </Row>
          )}
          <SaveBar shown={!saved || JSON.stringify(product) !== JSON.stringify(base)} busy={!!task.busy} error={task.error} problem={problem}
            onSave={() => void save(saved ? products.map((one) => (one.id === base.id ? product : one)) : [...products, product]).then((done) => { if (done) { setDraft(null); onSaved(product.id); } })}
            onReset={() => { setDraft(null); if (!saved) onRemoved(); }} />
        </Section>
      )}
      {saved && canManage && !brief && (
        <div className="rw-section">
          <Confirm className={`${quietButton} -ml-2.5`} label={t("删除商品")} question={t("玩家将不能再兑换它。")} confirm="删除" disabled={!!task.busy}
            onConfirm={() => void save(products.filter((one) => one.id !== base.id)).then((done) => { if (done) onRemoved(); })} />
        </div>
      )}
    </>
  );
}
