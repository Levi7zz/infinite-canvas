import { useEffect } from "react";
import { create } from "zustand";
import { z } from "zod";
import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import { SCAI_GROUP_ID } from "@workbench/constant/scai";
import { clampVideoSeconds, videoResolutionLabel } from "@workbench/lib/media-size";
import { decodeGroupModel, type AiConfig } from "@workbench/stores/use-config-store";

const catalogSchema = z.object({
    at: z.number().int(), expiresAt: z.number().int(),
    models: z.array(z.object({
        name: z.string(), unit: z.enum(["second", "request"]),
        tiers: z.array(z.object({
            resolution: z.string().regex(/^(480p|720p|768p|1080p|2k|4k)$/),
            unitPrice: z.number().positive().finite(),
            seconds: z.array(z.number().int().min(4).max(30)).nonempty(),
        })).nonempty(),
    }).refine((model) => model.name.startsWith(model.unit === "second" ? "[秒]" : "[次]"))),
});
type Catalog = z.infer<typeof catalogSchema>;
type Snapshot = { catalog?: Catalog; until: number; failed: boolean };
const MAX_CATALOG_CACHE_MS = 5 * 60 * 1000;
const CATALOG_EXPIRY_SAFETY_MS = 5 * 1000;
const useCatalog = create<Snapshot>(() => ({ until: 0, failed: false }));
let loading: Promise<void> | undefined;

export function reloadVideoCatalog() {
    if (loading) return loading;
    const start = Date.now();
    loading = fetch("/scai/video-catalog", { credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(6000) })
        .then(async (response) => {
            if (!response.ok) throw new Error();
            const catalog = catalogSchema.parse(await response.json());
            const availableMs = (catalog.expiresAt - catalog.at) * 1000 - CATALOG_EXPIRY_SAFETY_MS;
            const until = start + Math.min(MAX_CATALOG_CACHE_MS, availableMs);
            if (until <= Date.now()) throw new Error();
            useCatalog.setState({ catalog, until, failed: false });
        })
        .catch(() => useCatalog.setState({ catalog: undefined, until: Date.now() + 30000, failed: true }))
        .finally(() => { loading = undefined; });
    return loading;
}

function managed(group: string, model: string) {
    return group === SCAI_GROUP_ID && /^\[(秒|次)\]/.test(model);
}

function selectTier(catalog: Catalog | undefined, name: string, resolution: string, seconds: number) {
    const model = catalog?.models.find((item) => item.name === name);
    const tier = model?.tiers.find((item) => item.resolution === resolution);
    const total = tier?.seconds.includes(seconds) ? tier.unitPrice * (model?.unit === "second" ? seconds : 1) : null;
    return { model, tier, total };
}

export function useVideoOffer(config: AiConfig, value: string) {
    const target = decodeGroupModel(value);
    const name = target && managed(target.groupId, target.model) ? target.model : "";
    const { catalog, until, failed } = useCatalog();
    useEffect(() => {
        if (!name) return;
        const refresh = () => {
            if (!document.hidden && Date.now() >= until) void reloadVideoCatalog();
        };
        const timer = window.setTimeout(refresh, Math.max(0, until - Date.now()));
        document.addEventListener("visibilitychange", refresh);
        return () => { window.clearTimeout(timer); document.removeEventListener("visibilitychange", refresh); };
    }, [name, until]);
    if (!name) return null;
    const seconds = Number(clampVideoSeconds(config.videoSeconds));
    const { model, tier, total } = selectTier(until > Date.now() ? catalog : undefined, name, videoResolutionLabel(config.vquality).toLowerCase(), seconds);
    const label = failed ? "暂时无法读取视频报价" : !catalog || until <= Date.now() ? "正在读取报价…"
        : !model ? "该模型暂不可用，请切换模型" : !tier ? "请重新选择清晰度" : total === null ? "请选择可用时长" : "预计 ¥" + total.toFixed(2);
    return { model, tier, total, label, failed };
}

// Only read the local catalog on a cache miss. Task polling never depends on it.
export async function checkVideoOffer(group: string, name: string, resolution: string, seconds: number) {
    if (!managed(group, name)) return false;
    const previous = useCatalog.getState();
    if (previous.until <= Date.now() || previous.failed) await reloadVideoCatalog();
    const { catalog, until } = useCatalog.getState();
    if (!catalog || until <= Date.now()) throw new ModelExecutionError("MODEL_CONFIG_MISSING", "视频报价暂不可用，未提交任务。请稍后刷新。");
    const current = selectTier(catalog, name, resolution, seconds);
    if (current.total === null) throw new ModelExecutionError("MODEL_CONFIG_MISSING", "该视频规格暂不可用，未提交任务。请重新选择清晰度和时长。");
    const old = selectTier(previous.catalog, name, resolution, seconds);
    if (old.total !== null && old.total !== current.total) throw new ModelExecutionError("MODEL_CONFIG_MISSING", "视频价格已变化，未提交任务。请确认最新报价。");
    return true;
}
