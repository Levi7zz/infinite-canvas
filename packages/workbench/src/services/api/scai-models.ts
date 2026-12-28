import type { ChannelModel, ModelChannel, ModelGroup } from "@infinite-canvas/shared/channels";
import { SCAI_BASE_URL, SCAI_CHANNEL_ID, SCAI_GROUP_ID, SCAI_GROUP_NAME, SCAI_IMAGE_GROUP, SCAI_PROXY_PATH, SCAI_VIDEO_GROUP } from "@workbench/constant/scai";
import { defaultCallScriptId, guessCapability } from "@workbench/lib/model-utils";
import { channels } from "@workbench/services/channels/runtime";
import { channelWrites, createModelChannel, createModelGroup, encodeGroupModel, modelCapabilityOf, updateChannels, useConfigStore } from "@workbench/stores/use-config-store";

type CatalogModel = { model_name: string; enable_groups?: string[]; supported_endpoint_types?: string[] };

function retainScaiModelSettings(model: ChannelModel, current?: ChannelModel): ChannelModel {
    if (current?.capability !== model.capability) return model;
    if (!current.scriptId || current.scriptId === `openai-${model.capability}`) {
        return { ...current, scriptId: model.scriptId };
    }
    return current;
}

async function readCatalog(signal?: AbortSignal): Promise<Map<string, CatalogModel>> {
    try {
        const response = await fetch(`${SCAI_PROXY_PATH}/api/pricing`, { signal });
        if (!response.ok) return new Map();
        const payload = await response.json() as { data?: CatalogModel[] };
        return new Map(payload.data?.map((item) => [item.model_name, item]));
    } catch {
        signal?.throwIfAborted();
        return new Map();
    }
}

async function listScaiModels(channel: ModelChannel, group: ModelGroup, signal?: AbortSignal) {
    const [names, catalog] = await Promise.all([channels.listModels(channel, group, "openai", signal), readCatalog(signal)]);
    const existing = new Map(group.models.map((model) => [model.name, model]));
    return [...new Set(names)].flatMap((name): ChannelModel[] => {
        const current = existing.get(name);
        const entry = catalog.get(name);
        const upstreamGroups = entry?.enable_groups ?? [];
        const endpoints = entry?.supported_endpoint_types ?? [];
        const recognizedName = name.replace(/^\[(?:秒|次)\]/, "");
        const capability = /^\[(?:秒|次)\]/.test(name) || /^(?:magi-2(?:-[abc])?$|seedance-2-|wan3\.0-video(?:-|$)|minimax-h3(?:-|$))/i.test(recognizedName) || /grok.*video/i.test(recognizedName) || endpoints.includes("openai-video") ? "video"
            : /grok.*image/i.test(recognizedName) || endpoints.includes("image-generation") ? "image"
            : upstreamGroups.some((item) => SCAI_VIDEO_GROUP.test(item)) ? "video"
            : upstreamGroups.some((item) => SCAI_IMAGE_GROUP.test(item)) ? "image"
            : current?.capability === "image" || current?.capability === "video" ? current.capability
            : /^minimax-h[\d.]+(?:-|$)/i.test(recognizedName) ? "video" : guessCapability(recognizedName);
        if (capability !== "image" && capability !== "video") return [];
        const script = defaultCallScriptId(recognizedName, capability);
        const scriptId = script === "grok-video-generations" ? "grok-new-api-video"
            : capability === "video" ? "openai-multimodal-video"
            : capability === "image" && /^imagen(?:[-/]|$)/i.test(recognizedName) ? "gemini-image" : script;
        return [{ name, capability, scriptId }];
    });
}

function selectScaiDefaultModels(models: ChannelModel[]) {
    for (const [capability, key] of [["image", "imageModel"], ["video", "videoModel"]] as const) {
        const state = useConfigStore.getState();
        const currentModel = state.config[key];
        if (modelCapabilityOf(state.config, currentModel) === capability && state.isAiConfigReady(state.config, currentModel)) continue;
        const defaultModel = models
            .filter((model) => model.capability === capability)
            .map((model) => encodeGroupModel(SCAI_GROUP_ID, model.name))
            .find((value) => state.isAiConfigReady(state.config, value));
        if (defaultModel) state.updateConfig(key, defaultModel);
    }
}

function selectScaiChannel() {
    return useConfigStore.getState().config.channels.find((item) => item.id === SCAI_CHANNEL_ID);
}

export async function configureScaiChannel(apiKey: string) {
    await channelWrites.flush();
    const current = selectScaiChannel();
    const channel = createModelChannel({ id: SCAI_CHANNEL_ID, name: "ScAI", baseUrl: SCAI_BASE_URL });
    const existing = current?.groups.find((item) => item.id === SCAI_GROUP_ID && item.apiKey === apiKey);
    const group = createModelGroup({ ...existing, id: SCAI_GROUP_ID, name: SCAI_GROUP_NAME, apiKey, hasApiKey: true });
    const syncedModels = await listScaiModels(channel, group);
    const previousModels = new Map(group.models.map((model) => [model.name, model]));
    const models = syncedModels.map((model) => retainScaiModelSettings(model, previousModels.get(model.name)));
    if (!models.length) throw new Error("该账号暂无可用的生图或视频模型");
    const all = useConfigStore.getState().config.channels;
    channel.groups = [{ ...group, models }, ...(current?.groups.filter((item) => item.id !== group.id) ?? [])];
    await updateChannels([...all.filter((item) => item.id !== channel.id), channel]);
    selectScaiDefaultModels(models);
    const state = useConfigStore.getState();
    if (state.isConfigOpen) {
        useConfigStore.setState({ configSelection: { tab: "builtin:channels", channelId: channel.id, groupId: group.id } });
    }
}

export async function refreshScaiModels(signal: AbortSignal) {
    await channelWrites.flush();
    const channel = selectScaiChannel();
    const group = channel?.groups.find((item) => item.id === SCAI_GROUP_ID);
    if (!channel || !group?.apiKey || channel.baseUrl !== SCAI_BASE_URL) throw new Error("请先登录 ScAI 完成配置");
    const models = await listScaiModels(channel, group, signal);
    signal.throwIfAborted();
    const all = useConfigStore.getState().config.channels;
    const latest = all.find((item) => item.id === channel.id);
    const latestGroup = latest?.groups.find((item) => item.id === group.id);
    if (!latest || !latestGroup || latest.baseUrl !== channel.baseUrl || latestGroup.apiKey !== group.apiKey) throw new Error("渠道已变更，请重新同步");
    const overrides = new Map(latestGroup.models.map((model) => [model.name, model]));
    const updatedModels = models.map((model) => retainScaiModelSettings(model, overrides.get(model.name)));
    const next = { ...latest, groups: latest.groups.map((item) => item === latestGroup ? { ...item, models: updatedModels } : item) };
    await updateChannels(all.map((item) => item === latest ? next : item));
    selectScaiDefaultModels(updatedModels);
    return models.length;
}
