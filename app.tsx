import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { definePluginApp, useComposer, useRealtime, useRealtimeConnectionState, useRpc, useSettings } from "@get-bb/plugin-sdk/app";
import { visibilityRequest, type PredictionState, type rpcContract } from "./contract";
import { mountGhostDecorations, refreshGhost, registerGhost } from "./lib/ghost";
import { CHANNEL, CONFIRM_VISIBILITY, MODEL_CHANGED, SOURCE_IDLE } from "./lib/channels";
import { ModelSettingsSection } from "./model-settings";

function composerIsVisible(anchor: HTMLElement | null) {
  return anchor?.isConnected === true && document.visibilityState === "visible"
    && anchor.checkVisibility?.({ visibilityProperty: true }) !== false;
}

function PredictionBridge() {
  const composer = useComposer();
  const rpc = useRpc<typeof rpcContract>();
  const settings = useSettings();
  const connection = useRealtimeConnectionState();
  const threadId = composer.scope.kind === "thread" ? composer.scope.threadId : null;
  const [pageVisible, setPageVisible] = useState(() => document.visibilityState === "visible");
  const [composerId] = useState(() => Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join(""));
  const [prediction, setPrediction] = useState<PredictionState | null>(null);
  const anchor = useRef<HTMLSpanElement>(null);
  const eligible = pageVisible && connection === "connected" && settings.values?.enabled !== false && !!threadId
    && composer.isEmpty && !composer.isRunning && !composer.isSubmitting;
  const latest = useRef({ composer, prediction, eligible, threadId });
  latest.current = { composer, prediction, eligible, threadId };
  const sequence = useRef(0);
  const validated = useRef(false);
  const refreshAfterValidation = useRef(false);
  const retryAfterIdle = useRef(false);
  const confirmation = useRef<{ threadId: string; requestId: string } | null>(null);
  const dismissedGeneration = useRef<string | null>(null);
  const dismissOnArrival = useRef(false);

  const load = useCallback((ensure = false, retryCanceled = false) => {
    if (!threadId || !latest.current.eligible || !composerIsVisible(anchor.current)) return;
    if (!ensure && !validated.current) { refreshAfterValidation.current = true; return; }
    if (ensure) {
      validated.current = false;
      refreshAfterValidation.current = false;
      retryAfterIdle.current = false;
      setPrediction(null);
    }
    const request = ++sequence.current;
    void rpc.call(ensure ? "ensure" : "get", { threadId }).then(state => {
      if (request !== sequence.current || !latest.current.eligible || latest.current.threadId !== state.threadId
        || !composerIsVisible(anchor.current)) return;
      if (ensure && retryCanceled && state.status === "generating") retryAfterIdle.current = true;
      if (!ensure && state.status === "idle" && retryAfterIdle.current) { load(true); return; }
      validated.current = true;
      setPrediction(state);
      if (ensure && refreshAfterValidation.current) load();
    }).catch(() => { if (request === sequence.current) setPrediction(null); });
  }, [rpc, threadId]);
  const revoke = useCallback(() => {
    const request = confirmation.current;
    if (!request) return;
    confirmation.current = null;
    void rpc.call("visibility", { ...request, composerId, visible: false }).catch(() => {});
  }, [composerId, rpc]);
  useEffect(() => {
    const onVisibility = () => {
      const visible = document.visibilityState === "visible";
      if (!visible) {
        validated.current = false;
        sequence.current++;
        revoke();
      }
      setPageVisible(visible);
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [revoke]);
  useLayoutEffect(() => {
    dismissedGeneration.current = null;
    dismissOnArrival.current = false;
  }, [threadId]);
  useLayoutEffect(() => {
    if (eligible) return;
    validated.current = false;
    revoke();
    if (!pageVisible || connection !== "connected") {
      validated.current = false;
      sequence.current++;
      setPrediction(null);
    }
  }, [eligible, pageVisible, connection, revoke]);
  useLayoutEffect(() => () => {
    validated.current = false;
    sequence.current++;
    revoke();
  }, [threadId, revoke]);
  useRealtime(CONFIRM_VISIBILITY, payload => {
    const request = visibilityRequest.safeParse(payload);
    if (!request.success || request.data.threadId !== latest.current.threadId || !latest.current.eligible
      || !composerIsVisible(anchor.current) || dismissOnArrival.current) return;
    if (confirmation.current?.requestId !== request.data.requestId) revoke();
    confirmation.current = request.data;
    void rpc.call("visibility", { ...request.data, composerId, visible: true }).catch(() => {});
  });
  useEffect(() => {
    if (eligible) load(true, true);
  }, [eligible, load, settings.values?.contextCharacters]);
  useRealtime(CHANNEL, payload => {
    if (payload && typeof payload === "object" && "threadId" in payload && payload.threadId === threadId) load();
  });
  useRealtime(SOURCE_IDLE, payload => {
    if (payload && typeof payload === "object" && "threadId" in payload && payload.threadId === threadId) load(true);
  });
  useRealtime(MODEL_CHANGED, () => {
    setPrediction(null);
    load(true);
  });
  const dismiss = useCallback(() => {
    const current = latest.current;
    const state = current.prediction;
    if (!current.threadId || current.composer.isRunning) return;
    dismissOnArrival.current = true;
    if (!state?.generationId || state.threadId !== current.threadId) return;
    dismissOnArrival.current = false;
    if (state.generationId === dismissedGeneration.current || state.status === "dismissed") return;
    dismissedGeneration.current = state.generationId;
    sequence.current++;
    setPrediction({ ...state, status: "dismissed", suggestion: null });
    void rpc.call("dismiss", { threadId: current.threadId, generationId: state.generationId }).catch(() => {});
  }, [rpc]);
  useEffect(() => {
    if (composer.isRunning) {
      dismissOnArrival.current = false;
      if (prediction?.generationId) dismissedGeneration.current = prediction.generationId;
    } else if (dismissOnArrival.current) dismiss();
  }, [composer.isEmpty, composer.isRunning, prediction, dismiss]);

  useEffect(() => {
    if (!anchor.current) return;
    return registerGhost({
      anchor: anchor.current,
      snapshot() {
        const { composer, prediction: state, eligible, threadId } = latest.current;
        return {
          suggestion: state?.suggestion ?? null, generationId: state?.generationId ?? null, compact: composer.layout === "compact",
          eligible: eligible && validated.current && composerIsVisible(anchor.current) && state?.threadId === threadId && state.status === "ready" && state.generationId !== dismissedGeneration.current && !dismissOnArrival.current,
        };
      },
      accept() {
        const { composer, prediction: state, eligible, threadId } = latest.current;
        if (!eligible || !validated.current || !composerIsVisible(anchor.current) || !state?.suggestion || state.status !== "ready" || state.threadId !== threadId || state.generationId === dismissedGeneration.current || dismissOnArrival.current) return false;
        let applied = false;
        composer.replace(current => {
          if (current.text.trim() || current.mentions.length || current.attachments.length) return current;
          applied = true;
          return { text: state.suggestion!, mentions: [] };
        });
        if (applied) { dismiss(); composer.focus(); }
        return applied;
      },
      dismiss,
    });
  }, [composer.key, dismiss]);
  useEffect(() => { refreshGhost(); });
  const available = eligible && validated.current && prediction?.threadId === threadId && prediction?.status === "ready" && prediction.generationId !== dismissedGeneration.current && !dismissOnArrival.current;
  return <span ref={anchor} data-composer-prediction-bridge="" className="sr-only" role="status" aria-live="polite">{available ? `Suggestion available. Press Tab or swipe right in the message box to insert: ${prediction.suggestion}` : ""}</span>;
}

export default definePluginApp(app => {
  app.slots.settingsSection({ id: "model", title: "Prediction model", description: "Choose a separate provider and model for autocomplete suggestions, or use each conversation’s model.", component: ModelSettingsSection });
  app.composer.customize({ id: "predictions", scopes: ["thread"], banners: [{ id: "prediction-bridge", chrome: "bare", component: PredictionBridge }] });
  app.contentScripts.register({ id: "prediction-ghost", mount: () => mountGhostDecorations(document) });
});
