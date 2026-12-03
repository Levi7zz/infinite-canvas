import { SCAI_IMAGE_GROUP, SCAI_PROXY_PATH, SCAI_VIDEO_GROUP } from "@workbench/constant/scai";

const CANVAS_TOKEN_NAME = "无限画布";

type ApiEnvelope<T> = {
    success?: boolean;
    message?: string;
    code?: string;
    data?: T;
};

export type NewApiStatus = {
    password_login_enabled?: boolean;
    password_login_encryption_enabled?: boolean;
    turnstile_check?: boolean;
    turnstile_site_key?: string;
};

type LoginBundle = {
    access_token?: string;
    session?: { sid?: string };
};

export type NewApiVerificationMethod = {
    method: "2fa" | "passkey" | string;
    available?: boolean;
    reason?: string;
};

export type NewApiLoginResult =
    | { kind: "authenticated"; accessToken: string; sessionId: string }
    | { kind: "verification"; flowToken: string; methods: NewApiVerificationMethod[] };

export class PasskeyVerificationCancelled extends Error {
    constructor(readonly alternativeRpIds: string[]) {
        super("Passkey verification was not completed");
        this.name = "PasskeyVerificationCancelled";
    }
}

type NewApiToken = {
    id?: number;
    name?: string;
    group?: string;
    status?: number;
    created_time?: number;
    expired_time?: number;
    remain_quota?: number;
    unlimited_quota?: boolean;
    model_limits_enabled?: boolean;
    model_limits?: unknown;
    allow_ips?: unknown;
    allow_user_quota_query?: boolean;
    auto_groups?: string[];
};

type NewApiTokenAutoGroups = { groups?: string[]; max_count?: number };
type NewApiUserGroups = Record<string, { desc?: string } | string>;

function bridgeUrl(path: string) {
    return `${SCAI_PROXY_PATH}${path.startsWith("/") ? path : `/${path}`}`;
}

async function requestNewApi<T>(path: string, init: RequestInit = {}, accessToken = "") {
    const headers = new Headers(init.headers);
    headers.set("accept-language", "zh-CN");
    if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
    if (accessToken) headers.set("authorization", `Bearer ${accessToken}`);
    const response = await fetch(bridgeUrl(path), { ...init, headers, credentials: "same-origin", cache: "no-store", redirect: "error" });
    const payload = await response.json().catch(() => null) as ApiEnvelope<T> | null;
    if (!payload) throw new Error("无法连接 ScAI 登录服务，请稍后重试");
    if (!response.ok || payload.success === false) {
        throw new Error(payload.message || payload.code || `ScAI 请求失败（${response.status}）`);
    }
    return payload;
}

export async function fetchNewApiLoginStatus(signal: AbortSignal) {
    const { data } = await requestNewApi<NewApiStatus>("/api/status", { signal });
    if (!data) throw new Error("无法读取 ScAI 登录配置，请重试");
    if (data.password_login_enabled === false) throw new Error("ScAI 已关闭账号密码登录");
    if (data.turnstile_check && !data.turnstile_site_key) throw new Error("ScAI 人机验证配置不可用，请重试");
    return data;
}

async function encryptPassword(password: string, publicKeyPem: string) {
    if (!globalThis.crypto?.subtle) throw new Error("当前浏览器不支持安全登录，请直接打开 ScAI 登录");
    const body = publicKeyPem.replace("-----BEGIN PUBLIC KEY-----", "").replace("-----END PUBLIC KEY-----", "").replace(/\s+/g, "");
    const binary = atob(body);
    const bytes = Uint8Array.from(binary, (value) => value.charCodeAt(0));
    const publicKey = await crypto.subtle.importKey("spki", bytes.buffer, { name: "RSA-OAEP", hash: "SHA-256" }, false, ["encrypt"]);
    const encrypted = await crypto.subtle.encrypt({ name: "RSA-OAEP" }, publicKey, new TextEncoder().encode(password));
    return btoa(String.fromCharCode(...new Uint8Array(encrypted)));
}

export async function loginNewApi(username: string, password: string, status: NewApiStatus, turnstileToken: string): Promise<NewApiLoginResult> {
    if (status.turnstile_check && !turnstileToken) throw new Error("请先完成人机验证");
    let body: Record<string, string> = { username, password };
    if (status.password_login_encryption_enabled) {
        const keyPayload = await requestNewApi<{ enabled?: boolean; kid?: string; public_key?: string }>("/api/user/login/encryption-key");
        const key = keyPayload.data;
        if (!key?.enabled || !key.kid || !key.public_key) throw new Error("ScAI 登录加密配置不可用");
        body = { username, password_encrypted: await encryptPassword(password, key.public_key), encryption_key_id: key.kid };
    }

    const query = new URLSearchParams({ turnstile: turnstileToken });
    const payload = await requestNewApi<LoginBundle | { require_verification?: boolean; flow_token?: string; methods?: NewApiVerificationMethod[] }>(`/api/user/login?${query}`, {
        method: "POST",
        body: JSON.stringify(body),
    });
    const data = payload.data;
    if (data && "require_verification" in data && data.require_verification && data.flow_token) {
        const methods = Array.isArray(data.methods) ? data.methods : [];
        return { kind: "verification", flowToken: data.flow_token, methods };
    }
    if (!data || !("access_token" in data) || !data.access_token) throw new Error(payload.message || "ScAI 登录失败");
    return { kind: "authenticated", accessToken: data.access_token, sessionId: data.session?.sid || "" };
}

export async function verifyNewApiLogin(flowToken: string, code: string): Promise<NewApiLoginResult> {
    const payload = await requestNewApi<LoginBundle>("/api/user/login/verify", {
        method: "POST",
        body: JSON.stringify({ flow_token: flowToken, method: "2fa", code }),
    });
    const data = payload.data;
    if (!data?.access_token) throw new Error(payload.message || "二次验证失败");
    return { kind: "authenticated", accessToken: data.access_token, sessionId: data.session?.sid || "" };
}

type PasskeyLoginBegin = {
    flow_token?: string;
    options?: unknown;
    publicKey?: unknown;
    response?: unknown;
    Response?: unknown;
    rp_ids?: string[];
};

function base64UrlToArrayBuffer(value: string | undefined | null) {
    if (!value) return new ArrayBuffer(0);
    const padded = `${value}${"=".repeat((4 - (value.length % 4)) % 4)}`.replaceAll("-", "+").replaceAll("_", "/");
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    return bytes.buffer;
}

function arrayBufferToBase64Url(value: ArrayBuffer | ArrayBufferLike | null | undefined) {
    if (!value) return "";
    const bytes = new Uint8Array(value);
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/g, "");
}

function preparePasskeyRequestOptions(payload: PasskeyLoginBegin) {
    const rawOptions = payload.publicKey || payload.options || payload.response || payload.Response;
    if (!rawOptions || typeof rawOptions !== "object") throw new Error("ScAI 未返回有效的 Passkey 参数");
    const options = (rawOptions as { publicKey?: unknown; PublicKey?: unknown; response?: unknown; Response?: unknown }).publicKey
        || (rawOptions as { PublicKey?: unknown }).PublicKey
        || (rawOptions as { response?: unknown }).response
        || (rawOptions as { Response?: unknown }).Response
        || rawOptions;
    if (!options || typeof options !== "object") throw new Error("ScAI 未返回有效的 Passkey 参数");
    const publicKey = { ...(options as Record<string, unknown>), challenge: base64UrlToArrayBuffer((options as { challenge?: string }).challenge) } as PublicKeyCredentialRequestOptions;
    if (Array.isArray((options as { allowCredentials?: Array<{ id?: string }> }).allowCredentials)) {
        publicKey.allowCredentials = (options as { allowCredentials: Array<{ id?: string; type?: string; [key: string]: unknown }> }).allowCredentials.map((item) => ({
            ...item,
            type: (item.type || "public-key") as PublicKeyCredentialType,
            id: base64UrlToArrayBuffer(item.id),
        }));
    }
    return publicKey;
}

function buildPasskeyAssertion(credential: PublicKeyCredential) {
    const response = credential.response as AuthenticatorAssertionResponse;
    return {
        id: credential.id,
        rawId: arrayBufferToBase64Url(credential.rawId),
        type: credential.type,
        authenticatorAttachment: credential.authenticatorAttachment,
        response: {
            authenticatorData: arrayBufferToBase64Url(response.authenticatorData),
            clientDataJSON: arrayBufferToBase64Url(response.clientDataJSON),
            signature: arrayBufferToBase64Url(response.signature),
            userHandle: response.userHandle ? arrayBufferToBase64Url(response.userHandle) : null,
        },
        clientExtensionResults: credential.getClientExtensionResults?.() || {},
    };
}

export async function verifyNewApiPasskey(flowToken: string, rpId?: string): Promise<NewApiLoginResult> {
    if (!globalThis.PublicKeyCredential || !navigator.credentials) throw new Error("当前浏览器不支持 Passkey");
    const beginPayload = await requestNewApi<PasskeyLoginBegin>("/api/user/login/passkey/begin", {
        method: "POST",
        body: JSON.stringify({ flow_token: flowToken, ...(rpId ? { rp_id: rpId } : {}) }),
    });
    const begin = beginPayload.data;
    if (!begin?.flow_token) throw new Error("ScAI 的 Passkey 验证流程已失效，请重新登录");
    const publicKey = preparePasskeyRequestOptions(begin);
    const alternativeRpIds = Array.isArray(begin.rp_ids)
        ? begin.rp_ids.filter((candidate): candidate is string => typeof candidate === "string" && candidate !== publicKey.rpId)
        : [];
    let credential: Credential | null;
    try {
        credential = await navigator.credentials.get({ publicKey });
    } catch (reason) {
        if (reason instanceof DOMException && reason.name === "NotAllowedError") throw new PasskeyVerificationCancelled(alternativeRpIds);
        throw reason;
    }
    if (!(credential instanceof PublicKeyCredential)) throw new Error("未取得 Passkey 凭据");
    const finishPayload = await requestNewApi<LoginBundle>("/api/user/login/passkey/finish", {
        method: "POST",
        body: JSON.stringify({ flow_token: flowToken, passkey_flow_token: begin.flow_token, credential: buildPasskeyAssertion(credential) }),
    });
    const data = finishPayload.data;
    if (!data?.access_token) throw new Error(finishPayload.message || "Passkey 验证失败");
    return { kind: "authenticated", accessToken: data.access_token, sessionId: data.session?.sid || "" };
}

function tokenItems(payload: ApiEnvelope<{ items?: NewApiToken[] } | NewApiToken[]>) {
    const data = payload.data;
    return Array.isArray(data) ? data : data?.items || [];
}

async function listTokens(accessToken: string) {
    const payload = await requestNewApi<{ items?: NewApiToken[] } | NewApiToken[]>("/api/token/?p=1&size=100", {}, accessToken);
    return tokenItems(payload);
}

async function canvasAutoGroups(accessToken: string) {
    const [autoPayload, userGroupsPayload] = await Promise.all([
        requestNewApi<NewApiTokenAutoGroups>("/api/token/auto-groups", {}, accessToken),
        requestNewApi<NewApiUserGroups>("/api/user/self/groups", {}, accessToken),
    ]);
    const groups = autoPayload.data?.groups?.filter((group) => typeof group === "string" && group !== "auto") || [];
    const userGroups = userGroupsPayload.data || {};
    const description = (group: string) => {
        const details = userGroups[group];
        return typeof details === "string" ? details : details?.desc || "";
    };
    const matches = (group: string, pattern: RegExp) => pattern.test(`${group} ${description(group)}`);
    const imageGroups = groups.filter((group) => matches(group, SCAI_IMAGE_GROUP));
    const videoGroups = groups.filter((group) => matches(group, SCAI_VIDEO_GROUP));
    if (!imageGroups.length && !videoGroups.length) {
        throw new Error("当前账号没有可用的生图或视频分组");
    }
    const firstPreferred = (values: string[], exact: RegExp) => values.find((group) => exact.test(group.trim())) || values[0];
    const selected = [...new Set([firstPreferred(imageGroups, /^(?:生图|image|images|imagen)$/i), firstPreferred(videoGroups, /^(?:视频|video)$/i)].filter(Boolean))];
    if (typeof autoPayload.data?.max_count === "number" && selected.length > autoPayload.data.max_count) {
        throw new Error("账号允许选择的分组数量不足，无法同时配置生图和视频");
    }
    return selected;
}

function selectCanvasToken(tokens: NewApiToken[]) {
    return tokens
        .filter((token) => token.name === CANVAS_TOKEN_NAME && token.group === "auto" && token.id && (token.status === undefined || token.status === 1))
        .sort((a, b) => (b.created_time || 0) - (a.created_time || 0))[0];
}

export async function provisionCanvasKey(accessToken: string) {
    const autoGroups = await canvasAutoGroups(accessToken);
    let token = selectCanvasToken(await listTokens(accessToken));
    if (!token?.id) {
        await requestNewApi("/api/token/", {
            method: "POST",
            body: JSON.stringify({
                name: CANVAS_TOKEN_NAME,
                expired_time: -1,
                remain_quota: 0,
                unlimited_quota: true,
                group: "auto",
                cross_group_retry: true,
                auto_groups: autoGroups,
            }),
        }, accessToken);
        token = selectCanvasToken(await listTokens(accessToken));
    } else if (!token.auto_groups || autoGroups.some((group) => !token?.auto_groups?.includes(group)) || token.auto_groups.length !== autoGroups.length) {
        await requestNewApi("/api/token/", {
            method: "PUT",
            body: JSON.stringify({
                id: token.id,
                name: token.name || CANVAS_TOKEN_NAME,
                status: token.status ?? 1,
                expired_time: token.expired_time ?? -1,
                remain_quota: token.remain_quota ?? 0,
                unlimited_quota: token.unlimited_quota ?? true,
                model_limits_enabled: token.model_limits_enabled ?? false,
                model_limits: token.model_limits,
                allow_ips: token.allow_ips,
                allow_user_quota_query: token.allow_user_quota_query ?? true,
                group: "auto",
                cross_group_retry: true,
                auto_groups: autoGroups,
            }),
        }, accessToken);
    }
    if (!token?.id) throw new Error("无限画布 Key 创建后未找到，请检查账号的令牌权限");
    const keyPayload = await requestNewApi<{ key?: string }>(`/api/token/${token.id}/key`, { method: "POST" }, accessToken);
    if (!keyPayload.data?.key) throw new Error("ScAI 未返回无限画布 Key");
    return keyPayload.data.key;
}

export async function logoutNewApi(accessToken: string, sessionId: string) {
    await requestNewApi("/api/user/auth/logout", {
        method: "POST",
        headers: sessionId ? { "x-auth-session": sessionId } : undefined,
    }, accessToken).catch(() => undefined);
}
