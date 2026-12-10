(function () {
  "use strict";

  const PLUGIN_NAME = "hermes-live";
  const STATUS_ENDPOINT = "/api/plugins/hermes-live/status";
  const LIVE_ENDPOINT = "/api/plugins/hermes-live/live";
  const TRANSCRIPTS_ENDPOINT = "/api/plugins/hermes-live/transcripts";
  const MAX_VISIBLE_RECENT_TASKS = 16;
  const MAX_VISIBLE_UNREAD_TASKS = 2_048;
  const MAX_TRANSCRIPT_BUBBLES = 100;
  const ACTIVE_TASK_STATES = new Set([
    "accepted",
    "queued",
    "running",
    "stopping",
  ]);

  // Capture this while the IIFE is executing: document.currentScript is no
  // longer reliable after React mounts the page or an async import resolves.
  const ownScript = document.currentScript ||
    document.querySelector('script[data-hermes-plugin="hermes-live"]');
  const fallbackBase = new URL("./", document.baseURI || window.location.href);
  const assetBase = ownScript && ownScript.src
    ? new URL("./", ownScript.src)
    : new URL("dashboard-plugins/hermes-live/dist/", fallbackBase);
  let browserClientModule;

  function loadBrowserClient() {
    if (!browserClientModule) {
      browserClientModule = import(new URL("hermes-live-client.js", assetBase).href);
    }
    return browserClientModule;
  }

  function initialSnapshot() {
    return {
      connection: "idle",
      session: undefined,
      tasks: [],
      activeTasks: [],
      recentTasks: [],
      unreadNotifications: [],
    };
  }

  function initialMicrophone() {
    return { state: "idle", active: false };
  }

  function initialPlayback() {
    return { active: false, queued: 0, queuedMs: 0 };
  }

  function clampText(value, maximum) {
    const text = typeof value === "string" ? value : "";
    return text.length > maximum ? text.slice(0, maximum) + "\u2026" : text;
  }

  function friendlyError(error, fallback) {
    const message = error && typeof error.message === "string" ? error.message : "";
    if (!message) return fallback;
    return clampText(
      message.replace(/([?&](?:token|ticket)=)[^&\s)]+/gi, "$1[redacted]"),
      320,
    );
  }

  function titleCase(value) {
    return String(value || "")
      .replace(/[._-]+/g, " ")
      .replace(/\b\w/g, function (letter) { return letter.toUpperCase(); });
  }

  function transcriptTime(entry) {
    const value = entry && (entry.startedAt || entry.mtimeMs);
    if (!value) return "Voice session";
    try {
      return new Date(value).toLocaleString(undefined, {
        month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
      });
    } catch (error) {
      return "Voice session";
    }
  }

  function taskStatePresentation(state) {
    const values = {
      accepted: ["Accepted", "active"],
      queued: ["Queued", "active"],
      running: ["Running", "active"],
      stopping: ["Stopping", "warning"],
      completed: ["Completed", "success"],
      failed: ["Failed", "danger"],
      cancelled: ["Cancelled", "warning"],
      unknown: ["Check status", "danger"],
    };
    const value = values[state] || [titleCase(state || "updated"), "neutral"];
    return { label: value[0], tone: value[1] };
  }

  function isTaskActive(task) {
    return Boolean(task && ACTIVE_TASK_STATES.has(task.state));
  }

  function taskInboxItems(snapshot) {
    const activeTasks = Array.isArray(snapshot && snapshot.activeTasks) ? snapshot.activeTasks : [];
    const recentTasks = Array.isArray(snapshot && snapshot.recentTasks) ? snapshot.recentTasks : [];
    const notifications = Array.isArray(snapshot && snapshot.unreadNotifications)
      ? snapshot.unreadNotifications
      : [];
    const taskById = new Map();
    activeTasks.concat(recentTasks).forEach(function (task) {
      if (task && task.taskId && !taskById.has(task.taskId)) taskById.set(task.taskId, task);
    });
    const unreadByTask = new Map();
    notifications.slice(0, MAX_VISIBLE_UNREAD_TASKS).forEach(function (notification) {
      if (
        notification &&
        notification.taskId &&
        taskById.has(notification.taskId) &&
        !unreadByTask.has(notification.taskId)
      ) {
        unreadByTask.set(notification.taskId, notification);
      }
    });

    const items = [];
    const seenTaskIds = new Set();
    function appendTask(task) {
      if (!task || !task.taskId || seenTaskIds.has(task.taskId)) return;
      seenTaskIds.add(task.taskId);
      items.push({ task: task, notification: unreadByTask.get(task.taskId) });
    }

    activeTasks.forEach(appendTask);
    unreadByTask.forEach(function (_notification, taskId) { appendTask(taskById.get(taskId)); });
    recentTasks.slice(0, MAX_VISIBLE_RECENT_TASKS).forEach(appendTask);
    return items;
  }

  function taskProgressText(progress) {
    if (!progress || !progress.message) return "";
    const amount = progress.percent !== undefined
      ? Math.round(progress.percent) + "%"
      : progress.current !== undefined && progress.total !== undefined
        ? progress.current + "/" + progress.total
        : "";
    return [progress.message, amount].filter(Boolean).join(" \u00b7 ");
  }

  function taskDetail(task) {
    if (!task) return "";
    const result = task.result || {};
    const error = task.error || {};
    const value = result.output || result.summary || error.message || "";
    return value;
  }

  function taskInboxSummary(snapshot) {
    const active = Array.isArray(snapshot && snapshot.activeTasks) ? snapshot.activeTasks.length : 0;
    const recent = Array.isArray(snapshot && snapshot.recentTasks) ? snapshot.recentTasks.length : 0;
    const unread = taskInboxItems(snapshot).filter(function (item) { return Boolean(item.notification); }).length;
    if (!active && !recent) return "No background tasks yet";
    const counts = active ? active + " active" : "No active tasks";
    return counts + " \u00b7 " + recent + " recent" + (unread ? " \u00b7 " + unread + " unread" : "");
  }

  function microphoneActiveGuidance(turnDetection) {
    return turnDetection === "disabled"
      ? "Push to talk is active. Speak, then stop the microphone to submit this turn."
      : "Speak naturally. You can interrupt Hermes at any time.";
  }

  function connectedSessionNotice(inputAudio, browserMicSupported, listening) {
    if (browserMicSupported) {
      return listening
        ? "Connected and listening. You can keep talking while tasks run."
        : "Connected. You can keep talking while tasks run.";
    }
    return inputAudio && inputAudio.enabled === false
      ? "Voice input is unavailable for this session."
      : "Voice is connected, but microphone capture is unavailable for this session.";
  }


  function negotiatedInputAudio(snapshot, fallback) {
    const realtime = snapshot && snapshot.session && snapshot.session.realtime;
    const audio = realtime && realtime.audio;
    return audio && audio.input ? audio.input : (fallback || {});
  }

  function supportsBrowserMicrophone(inputAudio) {
    const mimeType = inputAudio && inputAudio.mimeType || "";
    return (!inputAudio || inputAudio.enabled !== false) &&
      (!mimeType || /^audio\/pcm(?:;|$)/i.test(mimeType));
  }

  function supportsBrowserPlayback(outputAudio) {
    const mimeType = outputAudio && outputAudio.mimeType || "";
    return (!outputAudio || outputAudio.enabled !== false) &&
      (!mimeType || /^audio\/pcm(?:;|$)/i.test(mimeType));
  }

  async function startMicrophoneAfterConnect(audio, inputAudio, isCurrent) {
    if (!audio || !supportsBrowserMicrophone(inputAudio)) return { started: false };
    try {
      await audio.startMicrophone();
      if (typeof isCurrent === "function" && !isCurrent()) {
        try {
          await audio.stopMicrophone({ endTurn: false });
        } catch (_) {}
        return { started: false, stale: true };
      }
      return { started: true };
    } catch (error) {
      return { started: false, error: error };
    }
  }

  async function disconnectSession(audio, client, onAudioError) {
    void Promise.resolve()
      .then(function () {
        return audio ? audio.stopMicrophone({ endTurn: false }) : undefined;
      })
      .catch(function (error) {
        if (typeof onAudioError !== "function") return;
        try {
          onAudioError(error);
        } catch {
          // Protocol detach must remain independent of local UI reporting.
        }
      });
    await client.disconnect("user disconnected from dashboard");
  }

  function connectionClosedNotice(event, fatalNotice) {
    if (fatalNotice) return fatalNotice;
    return {
      tone: event && !event.clean ? "warning" : "neutral",
      text: event && !event.clean
        ? "Live Voice connection was lost. Reconnect to sync task updates."
        : "Live Voice disconnected.",
    };
  }

  function gatewayPresentation(status) {
    if (status.loading) return { label: "Checking", tone: "neutral", detail: "Probing the companion gateway" };
    if (status.configured === false) return {
      label: "Setup needed",
      tone: "warning",
      detail: "Run hermes-live setup, then restart Hermes Dashboard.",
    };
    if (status.reachable === false) return {
      label: "Offline",
      tone: "danger",
      detail: "The gateway is offline. Run hermes-live service status, then hermes-live doctor.",
    };
    if (status.error === "wrong_gateway_service") return {
      label: "Wrong service",
      tone: "danger",
      detail: "Another app is using the configured port. Run hermes-live setup, then restart Hermes Dashboard.",
    };
    if (status.ready === false) return {
      label: "Not ready",
      tone: "warning",
      detail: status.provider === "local"
        ? "Local voice is not ready. Run hermes-live local restart, then hermes-live doctor."
        : (status.error || "The provider or Hermes bridge is not ready.") + " Run hermes-live doctor for the exact fix.",
    };
    if (status.ready === true) return { label: "Ready", tone: "success", detail: "Gateway and Hermes bridge are ready." };
    if (status.error) return {
      label: "Unavailable",
      tone: "danger",
      detail: status.error + " Run hermes-live doctor for the exact fix.",
    };
    return { label: "Unknown", tone: "neutral", detail: "Gateway readiness has not been reported." };
  }

  function connectionPresentation(connection) {
    const values = {
      idle: ["Not connected", "neutral"],
      connecting: ["Connecting", "warning"],
      starting: ["Starting session", "warning"],
      ready: ["Live", "success"],
      closing: ["Disconnecting", "warning"],
      closed: ["Disconnected", "neutral"],
      failed: ["Connection failed", "danger"],
    };
    const value = values[connection] || [titleCase(connection), "neutral"];
    return { label: value[0], tone: value[1] };
  }

  function connectControlPresentation(gateway, clientLoading, busyAction, connection) {
    const transition = ["connecting", "starting", "closing"].includes(connection);
    const gatewayReady = gateway && gateway.ready === true;
    return {
      disabled: Boolean(clientLoading || busyAction === "connect" || transition || !gatewayReady),
      label: clientLoading
        ? "Loading voice client\u2026"
        : busyAction === "connect"
          ? "Connecting\u2026"
          : gateway && gateway.loading
            ? "Checking gateway\u2026"
            : !gatewayReady
              ? "Gateway not ready"
              : "Start voice",
    };
  }

  function ControlButton(props) {
    const SDK = window.__HERMES_PLUGIN_SDK__;
    return SDK.React.createElement(SDK.components.Button, {
      type: "button", size: "sm", outlined: true,
      disabled: Boolean(props.disabled), onClick: props.onClick,
      title: props.title, "aria-label": props.ariaLabel,
      "aria-pressed": props.pressed,
    }, props.children);
  }

  // ── Live Voice visual language: ChatGPT-Live-style orb + transcript ──

  const LV_LIVE_CSS = [
    '@keyframes lv-breathe { 0%, 100% { transform: scale(1); filter: brightness(1); } 50% { transform: scale(1.06); filter: brightness(1.3); } }',
    '@keyframes lv-ring { 0% { transform: scale(1); opacity: 0.5; } 100% { transform: scale(2.05); opacity: 0; } }',
    '@keyframes lv-spin { to { transform: rotate(360deg); } }',
    '@keyframes lv-caret { 0%, 45% { opacity: 1; } 50%, 95% { opacity: 0; } }',
    '.lv-orb-listening { animation: lv-breathe 2.6s ease-in-out infinite; }',
    '.lv-orb-speaking { animation: lv-breathe 1.1s ease-in-out infinite; }',
    '.lv-orb-thinking-spin { animation: lv-spin 2.4s linear infinite; }',
    '.lv-ring { position: absolute; inset: 0; border-radius: 9999px; border: 2px solid rgba(125, 211, 252, 0.6); animation: lv-ring 1.9s ease-out infinite; pointer-events: none; }',
    '.lv-caret::after { content: "\\258D"; margin-left: 1px; animation: lv-caret 1s step-end infinite; }',
  ].join('\n');

  const LV_ORB_GRADIENT = 'radial-gradient(circle at 35% 30%, #7dd3fc 0%, #6366f1 55%, #312e81 100%)';

  function injectLiveStyles() {
    if (document.getElementById("hermes-live-voice-styles")) return;
    const style = document.createElement("style");
    style.id = "hermes-live-voice-styles";
    style.textContent = LV_LIVE_CSS;
    document.head.appendChild(style);
  }

  function LVVoiceOrb(props) {
    const SDK = window.__HERMES_PLUGIN_SDK__;
    const h = SDK.React.createElement;
    const state = props.state || "off";
    const size = props.size || 52;
    const live = state === "listening" || state === "speaking";
    const orbClass = state === "listening" ? "lv-orb-listening"
      : state === "speaking" ? "lv-orb-speaking" : "";
    const children = [];
    if (live) {
      children.push(h("span", { className: "lv-ring", "aria-hidden": "true" }, "ring1"));
      if (state === "speaking") {
        children.push(h("span", {
          className: "lv-ring",
          style: { animationDelay: "0.65s" },
          "aria-hidden": "true",
        }, "ring2"));
      }
    }
    children.push(h("div", {
      className: orbClass,
      style: {
        position: "absolute", inset: 0, overflow: "hidden",
        borderRadius: "9999px",
        background: LV_ORB_GRADIENT,
        opacity: state === "off" ? 0.35 : 1,
        filter: state === "off" ? "saturate(0.4)" : undefined,
        boxShadow: live ? "0 0 18px rgba(99, 102, 241, 0.55)" : "0 0 10px rgba(99, 102, 241, 0.25)",
      },
      "aria-hidden": "true",
    }, [
      state === "thinking"
        ? h("div", {
            className: "lv-orb-thinking-spin",
            style: {
              position: "absolute", inset: "-25%",
              background: "conic-gradient(from 0deg, rgba(255,255,255,0) 0%, rgba(255,255,255,0.35) 25%, rgba(255,255,255,0) 50%)",
            },
          }, "spin")
        : null,
      h("div", {
        style: {
          position: "absolute", borderRadius: "9999px",
          left: "18%", top: "12%", width: "26%", height: "20%",
          background: "rgba(255,255,255,0.55)", filter: "blur(3px)",
        },
      }, "shine"),
    ]));
    return h("div", {
      style: { position: "relative", flexShrink: 0, width: size, height: size },
      role: "img",
      "aria-label": "Voice " + state,
    }, children);
  }

  function LVTranscriptBubble(props) {
    const SDK = window.__HERMES_PLUGIN_SDK__;
    const h = SDK.React.createElement;
    const bubble = props.bubble;
    const isUser = bubble.speaker === "user";
    const isSystem = bubble.speaker === "system";
    if (isSystem) {
      return h("div", {
        style: {
          alignSelf: "center", textAlign: "center",
          color: "var(--text-tertiary)",
          fontSize: "11px", maxWidth: "90%",
        },
      }, bubble.text);
    }
    return h("div", {
      "data-speaker": bubble.speaker,
      className: props.caret ? "lv-caret" : undefined,
      style: {
        alignSelf: isUser ? "flex-end" : "flex-start",
        maxWidth: "82%", overflowWrap: "anywhere",
        padding: "4px 10px",
        fontSize: "12px",
        lineHeight: 1.45,
        borderRadius: isUser ? "14px 14px 4px 14px" : "14px 14px 14px 4px",
        background: isUser ? "rgba(127, 127, 127, 0.16)" : "rgba(99, 102, 241, 0.14)",
        border: isUser ? "none" : "1px solid rgba(99, 102, 241, 0.22)",
      },
    }, bubble.text);
  }

  // Renders one persisted voice transcript: session header plus turns.
  function LVTranscriptView(props) {
    const SDK = window.__HERMES_PLUGIN_SDK__;
    const h = SDK.React.createElement;
    const transcript = props.transcript || {};
    const session = transcript.session || {};
    const turns = Array.isArray(transcript.turns) ? transcript.turns : [];
    const started = session.startedAt
      ? new Date(session.startedAt).toLocaleString()
      : "";
    const mode = session.mode === "resume" ? "resumed session"
      : session.mode === "new" ? "standalone session" : "voice session";
    return h("div", null,
      h("div", {
        style: {
          display: "flex", alignItems: "center", gap: "0.5rem", flexWrap: "wrap",
          fontSize: "0.75rem", opacity: 0.75, marginBottom: "0.5rem",
        },
      },
        h("span", null, mode),
        started ? h("span", null, "\u00b7 " + started) : null,
        session.chatId
          ? h("a", {
              href: "/chat?resume=" + encodeURIComponent(session.chatId),
              style: { color: "var(--text-secondary)" },
            }, "open in chat")
          : null,
      ),
      h("div", {
        style: {
          display: "flex", flexDirection: "column", gap: "0.5rem",
          maxHeight: "30vh", overflowY: "auto",
        },
      },
        turns.map(function (turn, index) {
          return h(LVTranscriptBubble, {
            key: (turn.at || "") + "-" + index,
            bubble: {
              speaker: turn.role === "user" ? "user" : "assistant",
              text: turn.text || "",
            },
          });
        }),
        turns.length === 0
          ? h("p", { style: { opacity: 0.7, fontSize: "0.8rem" } }, "No turns recorded.")
          : null,
      ),
    );
  }

  // Circular icon buttons for the voice controls (ChatGPT-style).
  const LV_ICON_BTN_STYLE = {
    display: "inline-flex", alignItems: "center", justifyContent: "center",
    width: "30px", height: "30px", flexShrink: 0,
    borderRadius: "9999px",
    border: "1px solid rgba(127,127,127,0.35)",
    background: "transparent",
    color: "var(--text-secondary)",
    cursor: "pointer",
  };

  function LVIconButton(opts) {
    const SDK = window.__HERMES_PLUGIN_SDK__;
    const h = SDK.React.createElement;
    return h("button", {
      type: "button",
      disabled: Boolean(opts.disabled),
      title: opts.title,
      "aria-label": opts.ariaLabel,
      onClick: opts.onClick,
      style: LV_ICON_BTN_STYLE,
    }, h("svg", {
      viewBox: "0 0 24 24", width: 14, height: 14, fill: "none",
      stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round",
      "aria-hidden": "true",
    }, opts.paths));
  }

  const LV_MIC_PATHS = [
    ["path", { d: "M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" }],
    ["path", { d: "M19 10v1a7 7 0 0 1-14 0v-1" }],
    ["line", { x1: "12", x2: "12", y1: "19", y2: "22" }],
  ];
  const LV_STOP_PATHS = [
    ["rect", { x: "7", y: "7", width: "10", height: "10", rx: "1.5" }],
  ];
  const LV_X_PATHS = [
    ["line", { x1: "18", y1: "6", x2: "6", y2: "18" }],
    ["line", { x1: "6", y1: "6", x2: "18", y2: "18" }],
  ];

  function LiveVoicePage() {
    const SDK = window.__HERMES_PLUGIN_SDK__;
    if (!SDK || !SDK.React || !SDK.hooks) {
      return "Live Voice requires a newer Hermes Dashboard plugin SDK.";
    }

    const h = SDK.React.createElement;
    const hooks = SDK.hooks;
    const UI = SDK.components || {};
    if (typeof SDK.fetchJSON !== "function" || typeof SDK.buildWsUrl !== "function" ||
        typeof hooks.useState !== "function" || typeof hooks.useEffect !== "function" ||
        typeof hooks.useRef !== "function" || typeof hooks.useCallback !== "function" ||
        !UI.Button || !UI.Card || !UI.CardContent || !UI.Badge) {
      return h("div", { role: "alert" },
        h("strong", null, "Dashboard update required"),
        h("p", null,
          "Live Voice needs the authenticated fetch and WebSocket helpers from a newer Hermes Dashboard. " +
          "Update Hermes, restart the dashboard, and reload this page.",
        ),
      );
    }

    const useState = hooks.useState;
    const useEffect = hooks.useEffect;
    const useRef = hooks.useRef;
    const useCallback = hooks.useCallback;

    injectLiveStyles();

    const [gateway, setGateway] = useState({ loading: true });
    const [snapshot, setSnapshot] = useState(initialSnapshot);
    const [microphone, setMicrophone] = useState(initialMicrophone);
    const [playback, setPlayback] = useState(initialPlayback);
    const [notice, setNotice] = useState(null);
    const [clientLoading, setClientLoading] = useState(true);
    const [busyAction, setBusyAction] = useState("");
    const [pendingTaskActions, setPendingTaskActions] = useState([]);
    const [bubbles, setBubbles] = useState([]);
    const [partial, setPartial] = useState(null);
    const [responseActive, setResponseActive] = useState(false);
    const [transcripts, setTranscripts] = useState(null);
    const [openTranscript, setOpenTranscript] = useState(null);

    const clientRef = useRef(null);
    const audioRef = useRef(null);
    const ensureAudioRef = useRef(null);
    const audioUnsubscribersRef = useRef([]);
    const disconnectNoticeRef = useRef(null);
    const taskRequestsRef = useRef(new Map());
    const partialRef = useRef(null);
    const bubbleIdRef = useRef(0);
    const transcriptScrollRef = useRef(null);

    const refreshStatus = useCallback(function () {
      setGateway(function (current) { return { ...current, loading: true, error: "" }; });
      return SDK.fetchJSON(STATUS_ENDPOINT)
        .then(function (value) {
          setGateway({ ...value, loading: false, error: value && value.error ? clampText(value.error, 260) : "" });
        })
        .catch(function (error) {
          setGateway({
            loading: false,
            error: friendlyError(error, "Could not reach the Live Voice dashboard service."),
          });
        });
    }, [SDK]);

    useEffect(function () {
      let active = true;
      refreshStatus();
      const interval = window.setInterval(function () {
        if (active) refreshStatus();
      }, 30_000);
      return function () {
        active = false;
        window.clearInterval(interval);
      };
    }, [refreshStatus]);

    const loadTranscripts = useCallback(function () {
      return SDK.fetchJSON(TRANSCRIPTS_ENDPOINT + "?limit=12")
        .then(function (value) {
          setTranscripts({
            entries: value && Array.isArray(value.transcripts) ? value.transcripts : [],
            error: value && value.error ? String(value.error) : "",
          });
        })
        .catch(function () {
          setTranscripts({ entries: [], error: "transcripts_unavailable" });
        });
    }, [SDK]);

    function openTranscriptFile(file) {
      setOpenTranscript({ file: file, loading: true });
      SDK.fetchJSON(TRANSCRIPTS_ENDPOINT + "/" + encodeURIComponent(file))
        .then(function (value) {
          if (value && value.transcript) {
            setOpenTranscript({ file: file, loading: false, transcript: value.transcript });
          } else {
            setOpenTranscript({
              file: file,
              loading: false,
              error: (value && value.error) || "transcript_unavailable",
            });
          }
        })
        .catch(function () {
          setOpenTranscript({ file: file, loading: false, error: "transcript_unavailable" });
        });
    }

    // Load the list when the page opens, and again each time a voice
    // session ends so the newest persisted transcript shows up at once.
    useEffect(function () {
      loadTranscripts();
    }, [loadTranscripts]);

    const prevConnectionRef = useRef(null);
    useEffect(function () {
      const current = snapshot.connection;
      const previous = prevConnectionRef.current;
      prevConnectionRef.current = current;
      if (previous === "ready" && current !== "ready") {
        setOpenTranscript(null);
        loadTranscripts();
      }
    }, [snapshot.connection, loadTranscripts]);

    // Keep the newest transcript line in view while the conversation streams.
    useEffect(function () {
      const element = transcriptScrollRef.current;
      if (element) element.scrollTop = element.scrollHeight;
    }, [bubbles, partial]);

    useEffect(function () {
      let active = true;
      const clientUnsubscribers = [];

      function detachAudioListeners() {
        audioUnsubscribersRef.current.forEach(function (unsubscribe) { unsubscribe(); });
        audioUnsubscribersRef.current = [];
      }

      function commitBubble(speaker, text) {
        bubbleIdRef.current += 1;
        const bubble = { id: bubbleIdRef.current, speaker: speaker, text: text };
        setBubbles(function (previous) {
          const next = previous.concat([bubble]);
          return next.length > MAX_TRANSCRIPT_BUBBLES ? next.slice(next.length - MAX_TRANSCRIPT_BUBBLES) : next;
        });
      }

      function acceptTranscriptDelta(message) {
        if (!active) return;
        const speaker = message.speaker === "user" || message.speaker === "system" ? message.speaker : "assistant";
        const text = typeof message.text === "string" ? message.text : "";
        if (!text && !message.final) return;
        const current = partialRef.current;
        let next;
        if (!current || current.speaker !== speaker) {
          if (current && current.text) commitBubble(current.speaker, current.text);
          next = { speaker: speaker, text: text };
        } else if (current.text && current.text.startsWith(text)) {
          next = { speaker: speaker, text: text };
        } else {
          next = { speaker: speaker, text: current.text + text };
        }
        partialRef.current = next;
        setPartial(next.text ? next : null);
        if (message.final) {
          partialRef.current = null;
          setPartial(null);
          if (next.text) commitBubble(next.speaker, next.text);
        }
      }

      loadBrowserClient()
        .then(function (module) {
          if (!active) return;
          const client = new module.HermesLiveClient({
            webSocketUrlProvider: function () { return SDK.buildWsUrl(LIVE_ENDPOINT); },
          });
          clientRef.current = client;
          setSnapshot(client.getSnapshot());
          setClientLoading(false);

          ensureAudioRef.current = function () {
            const existing = audioRef.current;
            if (existing && existing.microphoneState !== "disposed") return existing;
            detachAudioListeners();
            const audio = new module.HermesLiveAudio(client, {
              workletUrl: new URL("mic-worklet.js", assetBase).href,
            });
            audioRef.current = audio;
            audioUnsubscribersRef.current = [
              audio.on("microphone", function (event) {
                if (active) setMicrophone(event);
              }),
              audio.on("playback", function (event) {
                if (active) setPlayback(event);
              }),
              audio.on("error", function (event) {
                if (active) setNotice({
                  tone: "danger",
                  text: friendlyError(event.error, "Browser audio failed."),
                });
              }),
              audio.on("audio.dropped", function (event) {
                if (!active) return;
                var seconds = Math.round(event.maxQueuedAudioMs / 1000);
                console.warn("[Hermes Live] Assistant playback buffer overflowed.", event);
                setNotice({
                  tone: "warning",
                  text: "Assistant audio exceeded the " + seconds + " second playback buffer. This reply is incomplete.",
                });
              }),
            ];
            return audio;
          };

          clientUnsubscribers.push(
            client.subscribe(function (value) {
              if (!active) return;
              setSnapshot(value);
            }),
            client.on("audio.output", function (message) {
              const audio = audioRef.current;
              if (!active || !audio) return;
              audio.play(message).catch(function (error) {
                if (active) setNotice({
                  tone: "danger",
                  text: friendlyError(error, "Assistant audio could not be played."),
                });
              });
            }),
            client.on("transcript.delta", acceptTranscriptDelta),
            client.on("response.started", function () {
              if (!active) return;
              setResponseActive(true);
              const retained = disconnectNoticeRef.current;
              if (retained && !retained.sticky) disconnectNoticeRef.current = null;
            }),
            client.on("response.completed", function () {
              if (!active) return;
              setResponseActive(false);
            }),
            client.on("response.cancelled", function () {
              if (!active) return;
              setResponseActive(false);
              const audio = audioRef.current;
              if (audio) audio.clearPlayback();
            }),
            client.on("response.failed", function (message) {
              if (!active) return;
              setResponseActive(false);
              const audio = audioRef.current;
              if (audio) audio.clearPlayback();
              setNotice({ tone: "danger", text: clampText(message.error, 300) });
            }),
            client.on("task.notification", function (message) {
              if (!active || message.notification.acknowledged) return;
              setNotice({ tone: "success", text: clampText(message.notification.message, 300) });
            }),
            client.on("task.failed", function (message) {
              if (active) setNotice({ tone: "danger", text: clampText(message.error.message, 300) });
            }),
            client.on("task.unknown", function (message) {
              if (active) setNotice({ tone: "warning", text: clampText(message.error.message, 300) });
            }),
            client.on("request.succeeded", function (event) {
              if (!active) return;
              taskRequestsRef.current.delete(event.requestId);
              setPendingTaskActions(Array.from(taskRequestsRef.current.values()));
              if (event.request.type === "task.get" && event.response.tasks.length === 0) {
                setNotice({ tone: "warning", text: "This task is no longer retained by the gateway." });
              }
            }),
            client.on("request.failed", function (event) {
              if (!active) return;
              taskRequestsRef.current.delete(event.requestId);
              setPendingTaskActions(Array.from(taskRequestsRef.current.values()));
              setNotice({ tone: "danger", text: clampText(event.error.message, 300) });
            }),
            client.on("input.speech_started", function () {
              if (!active) return;
              const audio = audioRef.current;
              if (audio) audio.interrupt("provider detected user speech");
            }),
            client.on("input.pause_requested", function () {
              if (!active) return;
              const audio = audioRef.current;
              if (!audio) {
                setNotice({ tone: "neutral", text: "Listening is paused. Press Start microphone when you want to resume." });
                return;
              }
              void audio.stopMicrophone({ endTurn: false }).then(function () {
                if (active) setNotice({
                  tone: "neutral",
                  text: "Listening paused by voice command. Press Start microphone when you want to resume.",
                });
              }).catch(function (error) {
                if (active) setNotice({
                  tone: "warning",
                  text: friendlyError(error, "The microphone pause did not finish. Press Pause microphone."),
                });
              });
            }),
            client.on("audio.dropped", function () {
              if (active) setNotice({
                tone: "warning",
                text: "Microphone audio was briefly dropped because the connection was congested.",
              });
            }),
            client.on("error", function (event) {
              if (!active) return;
              setBusyAction("");
              if (event.code === "connection_lost" && disconnectNoticeRef.current) {
                setNotice(disconnectNoticeRef.current.notice);
                return;
              }
              const nextNotice = {
                tone: "danger",
                text: friendlyError(event.error, "The Live Voice session reported an error."),
              };
              if (event.detail && event.detail.type === "session.error") {
                disconnectNoticeRef.current = {
                  notice: nextNotice,
                  sticky: event.detail.recoverable === false,
                };
              }
              setNotice(nextNotice);
            }),
            client.on("close", function (event) {
              if (!active) return;
              const oldAudio = audioRef.current;
              audioRef.current = null;
              detachAudioListeners();
              if (oldAudio) void oldAudio.dispose();
              setMicrophone(initialMicrophone());
              setPlayback(initialPlayback());
              setBusyAction("");
              setResponseActive(false);
              taskRequestsRef.current.clear();
              setPendingTaskActions([]);
              setNotice(connectionClosedNotice(
                event,
                disconnectNoticeRef.current && disconnectNoticeRef.current.notice,
              ));
            }),
          );
        })
        .catch(function (error) {
          if (!active) return;
          setClientLoading(false);
          setNotice({
            tone: "danger",
            text: friendlyError(error, "The Live Voice browser client could not be loaded."),
          });
        });

      return function () {
        active = false;
        ensureAudioRef.current = null;
        clientUnsubscribers.forEach(function (unsubscribe) { unsubscribe(); });
        detachAudioListeners();
        const audio = audioRef.current;
        const client = clientRef.current;
        audioRef.current = null;
        clientRef.current = null;
        if (audio) void audio.dispose();
        if (client) void client.disconnect("dashboard page closed").catch(function () { return undefined; });
      };
    }, [SDK]);

    function runAction(name, action) {
      setBusyAction(name);
      setNotice(null);
      return Promise.resolve()
        .then(action)
        .catch(function (error) {
          setNotice({ tone: "danger", text: friendlyError(error, "The action could not be completed.") });
        })
        .finally(function () { setBusyAction(""); });
    }

    function primePlaybackFromGesture() {
      const createAudio = ensureAudioRef.current;
      if (!createAudio) return null;
      const audio = createAudio();
      if (!supportsBrowserPlayback(outputAudio)) return audio;
      void audio.primePlayback().catch(function (error) {
        setNotice({
          tone: "warning",
          text: friendlyError(error, "Browser audio is blocked. Allow playback, then try again."),
        });
      });
      return audio;
    }

    function connect() {
      const client = clientRef.current;
      if (!client) return;
      disconnectNoticeRef.current = null;
      // A dedicated voice conversation: every connect starts a new persisted
      // Hermes session (mode "new"), so the transcript stays reviewable in /chat.
      setBubbles([]);
      setPartial(null);
      partialRef.current = null;
      setResponseActive(false);
      const audio = primePlaybackFromGesture();
      runAction("connect", function () {
        const conversation = { mode: "new", title: "Voice conversation" };
        return client.connect({ conversation: conversation }).then(function () {
          if (ensureAudioRef.current) ensureAudioRef.current();
          const connectedInputAudio = negotiatedInputAudio(client.getSnapshot(), inputAudio);
          const browserMicrophoneSupported = supportsBrowserMicrophone(connectedInputAudio);
          setNotice({
            tone: "success",
            text: browserMicrophoneSupported
              ? "Live Voice connected. Allow microphone access to start talking."
              : connectedSessionNotice(connectedInputAudio, false, false),
          });
          void startMicrophoneAfterConnect(audio, connectedInputAudio, function () {
            return clientRef.current === client && client.connected && audioRef.current === audio;
          }).then(function (microphoneStart) {
            if (clientRef.current !== client || !client.connected || audioRef.current !== audio) return;
            setNotice(microphoneStart.error
              ? {
                  tone: "warning",
                  text: friendlyError(
                    microphoneStart.error,
                    "Live Voice connected, but microphone access failed. Allow it and press Start microphone.",
                  ),
                }
              : {
                  tone: "success",
                  text: connectedSessionNotice(
                    connectedInputAudio,
                    browserMicrophoneSupported,
                    microphoneStart.started,
                  ),
                });
          });
          refreshStatus();
        });
      });
    }

    function disconnect() {
      const client = clientRef.current;
      if (!client) return;
      runAction("disconnect", function () {
        return disconnectSession(audioRef.current, client, function (error) {
          setNotice({
            tone: "warning",
            text: friendlyError(error, "Browser audio cleanup did not finish."),
          });
        }).then(function () {
          setNotice({
            tone: "neutral",
            text: "Voice disconnected. Reconnect to sync task updates.",
          });
        });
      });
    }

    function startMicrophone() {
      const audio = primePlaybackFromGesture();
      if (!audio) return;
      runAction("microphone", function () { return audio.startMicrophone(); });
    }

    function stopMicrophone() {
      const audio = audioRef.current;
      if (!audio) return;
      runAction("microphone", function () { return audio.stopMicrophone({ endTurn: true }); });
    }

    function interruptSpeech() {
      const audio = audioRef.current;
      const client = clientRef.current;
      if (!client) return;
      try {
        if (audio) audio.interrupt("interrupted from Hermes Dashboard");
        else client.cancelResponse("interrupted from Hermes Dashboard");
        setNotice({ tone: "neutral", text: "Assistant speech interrupted. Background tasks keep running." });
      } catch (error) {
        setNotice({ tone: "danger", text: friendlyError(error, "Assistant speech could not be interrupted.") });
      }
    }

    function runTaskAction(action, sendRequest, errorMessage) {
      if (Array.from(taskRequestsRef.current.values()).includes(action)) return false;
      try {
        const requestId = sendRequest();
        taskRequestsRef.current.set(requestId, action);
        setPendingTaskActions(Array.from(taskRequestsRef.current.values()));
        return true;
      } catch (error) {
        setNotice({ tone: "danger", text: friendlyError(error, errorMessage) });
        return false;
      }
    }

    function stopTask(task) {
      const client = clientRef.current;
      if (!client || !task || task.state === "stopping") return;
      if (runTaskAction("stop:" + task.taskId, function () {
        return client.stopTask(task.taskId, "stopped from Hermes Dashboard");
      }, "The selected task could not be stopped.")) {
        setNotice({ tone: "warning", text: "Stop requested for " + (task.title || "this task") + "." });
      }
    }

    function acknowledgeTask(notification) {
      const client = clientRef.current;
      if (!client || !notification) return;
      runTaskAction("ack:" + notification.taskId, function () {
        return client.acknowledgeNotification(notification.taskId, notification.notificationId);
      }, "The task update could not be marked as read.");
    }

    function loadTaskResult(task) {
      const client = clientRef.current;
      if (!client || !client.connected || !task.result || task.result.output === undefined || !task.result.truncated) return;
      runTaskAction("get:" + task.taskId, function () { return client.getTask(task.taskId); }, "Could not load this result. Try again.");
    }

    const connection = connectionPresentation(snapshot.connection);
    const gatewayState = gatewayPresentation(gateway);
    const connectControl = connectControlPresentation(gateway, clientLoading, busyAction, snapshot.connection);
    const connected = snapshot.connection === "ready";
    const session = snapshot.session;
    const sessionId = session && session.conversation && session.conversation.sessionId
      ? String(session.conversation.sessionId)
      : null;
    const realtime = session && session.realtime ? session.realtime : {};
    const audioCapabilities = realtime.audio || gateway.audio || {};
    const inputAudio = audioCapabilities.input || {};
    const outputAudio = audioCapabilities.output || {};
    const browserMicSupported = supportsBrowserMicrophone(inputAudio);
    const inboxItems = taskInboxItems(snapshot);
    const orbState = !connected ? "off"
      : playback.active ? "speaking"
      : microphone.active ? "listening"
      : responseActive ? "thinking"
      : "idle";

    function TaskCard(item) {
      const task = item.task;
      const notification = item.notification;
      const state = taskStatePresentation(task.state);
      const progress = taskProgressText(task.progress);
      const detail = taskDetail(task);
      const result = task.result || {};
      const needsResult = task.state === "completed" && result.truncated && result.output === undefined;
      const loading = pendingTaskActions.includes("get:" + task.taskId);
      return h(UI.Card, { key: task.taskId, "data-voice-task": task.taskId },
        h(UI.CardContent, { style: { padding: "1rem" } },
        h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "1rem" } },
          h("strong", null, task.title || "Background task"),
          h(UI.Badge, { variant: "outline" }, state.label),
        ),
        progress ? h("p", { style: { opacity: 0.7 } }, progress) : null,
        notification ? h("p", { role: "status" }, notification.message) : null,
        detail || needsResult ? h("details", {
          "data-voice-result": true,
          onToggle: function (event) { if (event.currentTarget.open) loadTaskResult(task); },
        },
          h("summary", null, task.state === "completed" ? "View result" : "View details"),
          loading ? h("p", { role: "status" }, "Loading result\u2026") : null,
          h("pre", { style: { whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: "20rem", overflow: "auto" } }, detail),
          needsResult ? h("p", { style: { opacity: 0.7 } },
            connected ? "Summary shown. Load the retained result for full details." : "Reconnect to load the retained result.",
            connected ? h(ControlButton, { disabled: loading, onClick: function () { loadTaskResult(task); } }, "Load full result") : null,
          ) : result.truncated ? h("p", { style: { opacity: 0.7 } }, "This result was shortened before storage.") : null,
        ) : null,
        h("div", { style: { display: "flex", flexWrap: "wrap", gap: "0.5rem", marginTop: "0.75rem" } },
          isTaskActive(task) ? h(ControlButton, {
            disabled: !connected || task.state === "stopping" || pendingTaskActions.includes("stop:" + task.taskId),
            onClick: function () { stopTask(task); },
            ariaLabel: "Stop task " + (task.title || task.taskId),
          }, task.state === "stopping" ? "Stopping\u2026" : "Stop task") : null,
          notification ? h(ControlButton, {
            disabled: !connected || pendingTaskActions.includes("ack:" + task.taskId),
            onClick: function () { acknowledgeTask(notification); },
          }, "Mark read") : null,
        ),
        ),
      );
    }

    const statusLine = connected
      ? microphone.active
        ? microphoneActiveGuidance(audioCapabilities.turnDetection)
        : "Connected. You can keep talking while tasks run."
      : gateway.loading
        ? "Checking the companion gateway\u2026"
        : gatewayState.detail;

    return h("div", {
      "aria-label": "Live Voice",
      style: { maxWidth: "46rem", margin: "0 auto", padding: "1.25rem 1rem 2rem" },
    },
      h(UI.Card, null,
        h(UI.CardContent, { style: { padding: "1.25rem" } },
          h("div", { style: { display: "flex", alignItems: "center", gap: "0.875rem" } },
            h(LVVoiceOrb, { state: orbState, size: 52 }),
            h("div", { style: { flex: 1, minWidth: 0 } },
              h("strong", { style: { fontSize: "1.05rem" } }, "Live Voice"),
              h("div", {
                style: {
                  color: "var(--text-secondary)", fontSize: "0.8rem",
                  marginTop: "0.125rem", overflowWrap: "anywhere",
                },
              }, statusLine),
            ),
            h(UI.Badge, { variant: "outline", role: "status" },
              playback.active ? "Speaking" : microphone.active ? "Listening" : connection.label,
            ),
          ),
          h("div", {
            ref: transcriptScrollRef,
            "data-voice-transcript": true,
            style: {
              marginTop: "1rem", minHeight: "13rem", maxHeight: "40vh",
              overflowY: "auto",
              display: "flex", flexDirection: "column", gap: "0.5rem",
              padding: "0.25rem",
            },
          },
            bubbles.length === 0 && !partial
              ? h("p", {
                  style: {
                    margin: "auto", padding: "1rem", textAlign: "center",
                    color: "var(--text-tertiary)", fontSize: "0.85rem",
                  },
                }, connected
                  ? "Listening \u2014 your conversation will appear here."
                  : "Start a voice conversation to see the transcript.")
              : null,
            bubbles.map(function (bubble) {
              return h(LVTranscriptBubble, { key: bubble.id, bubble: bubble });
            }),
            partial
              ? h(LVTranscriptBubble, {
                  key: "lv-partial",
                  bubble: { speaker: partial.speaker, text: partial.text },
                  caret: true,
                })
              : null,
          ),
          h("div", {
            style: {
              display: "flex", alignItems: "center", gap: "0.5rem",
              marginTop: "1rem", flexWrap: "wrap",
            },
          },
            connected
              ? h(UI.Button, {
                  type: "button", size: "sm",
                  disabled: busyAction === "disconnect", onClick: disconnect,
                  title: "End voice; background tasks keep running.",
                }, busyAction === "disconnect" ? "Ending\u2026" : "End voice")
              : h(UI.Button, {
                  type: "button", size: "sm",
                  disabled: connectControl.disabled, onClick: connect,
                }, connectControl.label),
            connected && browserMicSupported ? LVIconButton({
              key: "lv-mic",
              disabled: busyAction === "microphone",
              title: microphone.active
                ? audioCapabilities.turnDetection === "disabled" ? "Stop & send turn" : "Pause microphone"
                : "Start microphone",
              ariaLabel: microphone.active ? "Pause microphone" : "Start microphone",
              onClick: microphone.active ? stopMicrophone : startMicrophone,
              paths: microphone.active ? LV_STOP_PATHS : LV_MIC_PATHS,
            }) : null,
            connected ? LVIconButton({
              key: "lv-interrupt",
              title: "Interrupt speech; background tasks keep running.",
              ariaLabel: "Interrupt speech",
              onClick: interruptSpeech,
              paths: LV_X_PATHS,
            }) : null,
            connected && sessionId
              ? h("a", {
                  href: "/chat?resume=" + encodeURIComponent(sessionId),
                  style: {
                    marginLeft: "auto", fontSize: "0.8rem",
                    color: "var(--text-secondary)",
                  },
                }, "Open in chat")
              : null,
          ),
          connected && microphone.active && audioCapabilities.turnDetection === "disabled"
            ? h("p", { style: { marginTop: "0.5rem", color: "var(--text-tertiary)", fontSize: "0.8rem" } },
                microphoneActiveGuidance("disabled"))
            : null,
          inboxItems.length ? h("details", { style: { marginTop: "1rem" }, "data-voice-tasks": true },
            h("summary", { style: { cursor: "pointer" } }, "Tasks \u00b7 " + taskInboxSummary(snapshot)),
            h("div", { style: { display: "grid", gap: "0.5rem", marginTop: "0.75rem", maxHeight: "45vh", overflow: "auto" } },
              inboxItems.map(TaskCard),
            ),
          ) : null,
          h("details", {
            style: { marginTop: "1rem" },
            "data-voice-transcripts": true,
            onToggle: function (event) {
              if (event.currentTarget.open && !transcripts) loadTranscripts();
            },
          },
            h("summary", { style: { cursor: "pointer" } },
              "Voice transcripts" +
                (transcripts && transcripts.entries.length
                  ? " \u00b7 " + transcripts.entries.length : ""),
            ),
            h("div", { style: { marginTop: "0.75rem", display: "grid", gap: "0.5rem" } },
              h("div", { style: { display: "flex", justifyContent: "flex-end" } },
                h(ControlButton, {
                  onClick: loadTranscripts,
                  ariaLabel: "Refresh transcripts",
                }, "Refresh"),
              ),
              transcripts === null
                ? h("p", { role: "status", style: { opacity: 0.7, fontSize: "0.85rem" } }, "Loading\u2026")
                : transcripts.entries.length === 0
                  ? h("p", { style: { opacity: 0.7, fontSize: "0.85rem" } },
                      transcripts.error
                        ? "Transcripts are not available right now."
                        : "No persisted voice sessions yet.")
                  : transcripts.entries.map(function (entry) {
                      const open = openTranscript && openTranscript.file === entry.file;
                      return h("div", {
                        key: entry.file,
                        style: {
                          border: "1px solid rgba(127,127,127,0.25)",
                          borderRadius: "10px", padding: "0.5rem 0.75rem",
                        },
                      },
                        h("button", {
                          type: "button",
                          "aria-expanded": open,
                          onClick: function () {
                            if (open) setOpenTranscript(null);
                            else openTranscriptFile(entry.file);
                          },
                          style: {
                            background: "none", border: "none", cursor: "pointer",
                            padding: 0, width: "100%", textAlign: "left",
                            color: "inherit", font: "inherit",
                          },
                        },
                          h("strong", { style: { fontSize: "0.85rem" } }, transcriptTime(entry)),
                          h("span", {
                            style: {
                              marginLeft: "0.5rem", opacity: 0.6, fontSize: "0.75rem",
                              overflowWrap: "anywhere",
                            },
                          }, entry.sessionId),
                          entry.turns
                            ? h("span", {
                                style: {
                                  marginLeft: "0.5rem", opacity: 0.6, fontSize: "0.75rem",
                                },
                              }, "\u00b7 " + entry.turns + (entry.turns === 1 ? " turn" : " turns"))
                            : null,
                        ),
                        open
                          ? h("div", { style: { marginTop: "0.5rem" } },
                              openTranscript.loading
                                ? h("p", { role: "status", style: { opacity: 0.7, fontSize: "0.8rem" } }, "Loading transcript\u2026")
                                : openTranscript.error
                                  ? h("p", { style: { opacity: 0.7, fontSize: "0.8rem" } }, "This transcript could not be loaded.")
                                  : h(LVTranscriptView, { transcript: openTranscript.transcript }),
                            )
                          : null,
                      );
                    }),
            ),
          ),
          notice ? h("div", {
            role: notice.tone === "danger" ? "alert" : "status",
            style: {
              display: "flex", alignItems: "center", gap: "0.5rem", marginTop: "0.75rem",
            },
          },
            h("span", { style: { flex: 1 } }, notice.text),
            h(ControlButton, { onClick: function () { setNotice(null); }, ariaLabel: "Dismiss message" }, "Dismiss"),
          ) : null,
        ),
      ),
    );
  }

  const registry = window.__HERMES_PLUGINS__;
  if (registry && typeof registry.register === "function") {
    registry.register(PLUGIN_NAME, LiveVoicePage);
  }
})();