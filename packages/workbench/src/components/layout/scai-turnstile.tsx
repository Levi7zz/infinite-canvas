import { useEffect, useRef, useState } from "react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { useThemeStore } from "@workbench/stores/use-theme-store";

type Turnstile = {
    render: (container: HTMLElement, options: {
        sitekey: string;
        theme: "light" | "dark";
        size: "flexible" | "compact";
        language: "zh-cn";
        callback: (token: string) => void;
        "response-field": false;
        "expired-callback": () => void;
        "timeout-callback": () => void;
        "error-callback": () => void;
        "unsupported-callback": () => void;
    }) => string | undefined;
    remove: (widgetId: string) => void;
};

let scriptLoad: Promise<Turnstile> | undefined;

function loadTurnstile() {
    if (!scriptLoad) {
        scriptLoad = new Promise<Turnstile>((resolve, reject) => {
            const page = window as Window & { turnstile?: Turnstile; onScaiTurnstileLoad?: () => void };
            const script = document.createElement("script");
            const fail = () => {
                delete page.onScaiTurnstileLoad;
                script.remove();
                reject(new Error("无法加载人机验证"));
            };
            page.onScaiTurnstileLoad = () => {
                delete page.onScaiTurnstileLoad;
                if (page.turnstile) resolve(page.turnstile);
                else fail();
            };
            script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=onScaiTurnstileLoad";
            script.async = true;
            script.onerror = fail;
            document.head.append(script);
        }).catch((reason: unknown) => {
            scriptLoad = undefined;
            throw reason;
        });
    }
    return scriptLoad;
}

export function ScaiTurnstile({ siteKey, disabled, onToken }: {
    siteKey: string;
    disabled: boolean;
    onToken: (token: string) => void;
}) {
    const container = useRef<HTMLDivElement>(null);
    const theme = useThemeStore((state) => state.theme);
    const [attempt, setAttempt] = useState(0);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState("");

    useEffect(() => {
        const element = container.current;
        if (!element) return;
        let active = true;
        let removeWidget: (() => void) | undefined;
        onToken("");
        setError("");
        setLoading(true);

        const fail = () => {
            if (!active) return;
            onToken("");
            setError("人机验证暂不可用，请重试");
            setLoading(false);
        };
        const invalidate = () => {
            if (active) onToken("");
        };

        void loadTurnstile().then((api) => {
            if (!active) return;
            const widgetId = api.render(element, {
                sitekey: siteKey,
                theme,
                size: element.clientWidth < 300 ? "compact" : "flexible",
                language: "zh-cn",
                "response-field": false,
                callback: (token) => {
                    if (!active) return;
                    setError("");
                    onToken(token);
                },
                "expired-callback": invalidate,
                "timeout-callback": invalidate,
                "error-callback": fail,
                "unsupported-callback": fail,
            });
            if (!widgetId) {
                fail();
                return;
            }
            removeWidget = () => api.remove(widgetId);
            setLoading(false);
        }).catch(fail);

        return () => {
            active = false;
            removeWidget?.();
        };
    }, [siteKey, theme, attempt, onToken]);

    return <div className="space-y-2">
        {loading ? <p role="status" className="text-sm text-muted-foreground">正在加载人机验证…</p> : null}
        <div ref={container} />
        {error ? <div className="flex flex-wrap items-center gap-2">
            <p role="alert" className="text-sm text-destructive">{error}</p>
            <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => setAttempt((value) => value + 1)}>重试验证</Button>
        </div> : null}
    </div>;
}
