/*
 * GitHub Editor v3 browser bridge service worker.
 *
 * Narrowly adapted from the pairing, durable command-ACK outbox, and exact-tab reuse
 * concepts in Chat On Steroids 2.0.2 (MIT). This file intentionally does not carry over
 * transcript recording, settings mutation, shell/filesystem access, generic browser
 * automation, Electron integration, or goal/compaction features.
 */

const DEFAULT_PORTS = [17831, 17832, 17833, 17834, 17835];
const APP_ID = "github-editor-v3-agent-bridge";
const BRIDGE_PROTOCOL = 1;
const BRIDGE_KEY = "gev3Bridge";
const ACK_KEY = "gev3AckOutbox";
const TAB_KEY = "gev3TabConversations";
const RECOVERY_KEY = "gev3CommandRecovery";
const MAX_ACKS = 128;
const MAX_RECOVERY = 128;
const CONVERSATION_ID = /^[A-Za-z0-9_-]{8,200}$/;
const REQUEST_ID = /^[A-Za-z0-9_-]{1,100}$/;
const COMMAND_ID = /^[A-Za-z0-9-]{8,128}$/;

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function senderClient(sender) {
  if (sender && typeof sender.documentId === "string" && sender.documentId.length > 0 && sender.documentId.length <= 128) {
    return sender.documentId;
  }
  const tabId = sender && sender.tab && Number.isInteger(sender.tab.id) ? sender.tab.id : null;
  return tabId === null ? null : `tab:${tabId}`;
}

function cleanConversationId(value) {
  return typeof value === "string" && CONVERSATION_ID.test(value) ? value : null;
}

function cleanRequestIds(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (const candidate of value) {
    if (typeof candidate !== "string" || !REQUEST_ID.test(candidate) || seen.has(candidate)) continue;
    seen.add(candidate);
    out.push(candidate);
    if (out.length >= 64) break;
  }
  return out;
}

function cleanCommandId(value) {
  return typeof value === "string" && COMMAND_ID.test(value) ? value : null;
}

function safeError(error) {
  return String(error && error.message ? error.message : error || "unknown error").slice(0, 500);
}

async function storageGet(area, keys) {
  return await area.get(keys);
}

export function createBackgroundController({ chromeApi, fetchImpl = fetch, ports = DEFAULT_PORTS } = {}) {
  if (!chromeApi) throw new Error("chromeApi is required");

  let loaded = false;
  let started = false;
  let bridge = null;
  let ackOutbox = [];
  let tabConversations = {};
  let recovery = {};
  let pairing = null;
  let flushing = null;

  async function load() {
    if (loaded) return;
    const local = await storageGet(chromeApi.storage.local, [BRIDGE_KEY, ACK_KEY, RECOVERY_KEY]);
    const session = await storageGet(chromeApi.storage.session, [TAB_KEY]);
    const savedBridge = local[BRIDGE_KEY];
    bridge = savedBridge && Number.isInteger(savedBridge.port) && typeof savedBridge.token === "string"
      ? { port: savedBridge.port, token: savedBridge.token }
      : null;
    ackOutbox = Array.isArray(local[ACK_KEY]) ? local[ACK_KEY].filter((entry) => entry && typeof entry.id === "string").slice(-MAX_ACKS) : [];
    const savedRecovery = local[RECOVERY_KEY];
    recovery = savedRecovery && typeof savedRecovery === "object" && !Array.isArray(savedRecovery) ? { ...savedRecovery } : {};
    const savedTabs = session[TAB_KEY];
    tabConversations = savedTabs && typeof savedTabs === "object" && !Array.isArray(savedTabs) ? { ...savedTabs } : {};
    loaded = true;
  }

  async function persistBridge() {
    if (bridge) await chromeApi.storage.local.set({ [BRIDGE_KEY]: cloneJson(bridge) });
    else await chromeApi.storage.local.remove(BRIDGE_KEY);
  }

  async function persistAcks() {
    await chromeApi.storage.local.set({ [ACK_KEY]: cloneJson(ackOutbox) });
  }

  async function persistTabs() {
    await chromeApi.storage.session.set({ [TAB_KEY]: cloneJson(tabConversations) });
  }

  async function persistRecovery() {
    const entries = Object.entries(recovery).slice(-MAX_RECOVERY);
    recovery = Object.fromEntries(entries);
    await chromeApi.storage.local.set({ [RECOVERY_KEY]: cloneJson(recovery) });
  }

  async function hello(port) {
    try {
      const response = await fetchImpl(`http://127.0.0.1:${port}/hello`, { method: "GET", cache: "no-store" });
      if (!response.ok) return null;
      const body = await response.json().catch(() => ({}));
      return body && body.app === APP_ID && Number(body.protocol) === BRIDGE_PROTOCOL ? body : null;
    } catch {
      return null;
    }
  }

  async function discover() {
    await load();
    if (bridge && await hello(bridge.port)) return bridge.port;
    const preferred = bridge && Number.isInteger(bridge.port) ? [bridge.port, ...ports.filter((port) => port !== bridge.port)] : [...ports];
    for (const port of preferred) {
      if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
      if (await hello(port)) return port;
    }
    return null;
  }

  async function provision() {
    await load();
    if (pairing) return pairing;
    pairing = (async () => {
      const port = await discover();
      if (port === null) return { ok: false, status: 0, error: "bridge_not_found" };
      try {
        const response = await fetchImpl(`http://127.0.0.1:${port}/pair`, {
          method: "POST",
          cache: "no-store",
          headers: { "content-type": "application/json" },
          body: "{}",
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || typeof data.token !== "string" || data.token.length < 32) {
          return { ok: false, status: response.status, error: data.error || "pair_failed" };
        }
        bridge = { port, token: data.token };
        await persistBridge();
        return { ok: true, status: response.status };
      } catch (error) {
        return { ok: false, status: 0, error: safeError(error) };
      }
    })();
    try {
      return await pairing;
    } finally {
      pairing = null;
    }
  }

  async function call(path, init = {}, retried = false) {
    await load();
    if (!bridge || typeof bridge.token !== "string") {
      const paired = await provision();
      if (!paired.ok) return paired;
    }
    try {
      const response = await fetchImpl(`http://127.0.0.1:${bridge.port}${path}`, {
        ...init,
        cache: "no-store",
        headers: {
          ...(init.body ? { "content-type": "application/json" } : {}),
          ...(init.headers || {}),
          authorization: `Bearer ${bridge.token}`,
        },
      });
      const data = await response.json().catch(() => ({}));
      if (response.status === 401 && !retried) {
        bridge = null;
        await persistBridge();
        const paired = await provision();
        if (!paired.ok) return paired;
        return await call(path, init, true);
      }
      return { ok: response.ok, status: response.status, data, error: response.ok ? undefined : data.error || `HTTP ${response.status}` };
    } catch (error) {
      return { ok: false, status: 0, error: safeError(error) };
    }
  }

  async function correlate(message) {
    const conversationId = cleanConversationId(message && message.conversationId);
    const requestIds = cleanRequestIds(message && message.requestIds);
    if (!conversationId || requestIds.length === 0) return { ok: false, status: 400, error: "bad_correlation_evidence" };
    return await call("/correlations", {
      method: "POST",
      body: JSON.stringify({ conversationId, requestIds }),
    });
  }

  async function redeem(message, sender) {
    const id = cleanCommandId(message && message.id);
    const client = senderClient(sender);
    const conversationId = cleanConversationId(message && message.conversationId);
    if (!id || !client) return { ok: false, status: 400, error: "bad_command_claim" };
    const body = { id, client };
    if (conversationId) body.conversationId = conversationId;
    return await call("/commands/redeem", { method: "POST", body: JSON.stringify(body) });
  }

  async function flushAckOutbox(targetId = null) {
    await load();
    if (flushing) return await flushing;
    flushing = (async () => {
      let targetResult = null;
      for (const entry of [...ackOutbox]) {
        const result = await call("/commands/ack", { method: "POST", body: JSON.stringify(entry) });
        if (entry.id === targetId) targetResult = result;
        if (result.ok || result.status === 404 || result.status === 409) {
          ackOutbox = ackOutbox.filter((candidate) => candidate.id !== entry.id);
          await persistAcks();
          continue;
        }
        break;
      }
      return targetResult || { ok: true, queued: ackOutbox.length > 0, pending: ackOutbox.length };
    })();
    try {
      return await flushing;
    } finally {
      flushing = null;
    }
  }

  async function ack(message, sender) {
    const id = cleanCommandId(message && message.id);
    const client = senderClient(sender);
    const status = message && message.status === "failed" ? "failed" : message && message.status === "sent" ? "sent" : null;
    const conversationId = cleanConversationId(message && message.conversationId);
    const error = typeof (message && message.error) === "string" ? message.error.slice(0, 500) : undefined;
    if (!id || !client || !status || (status === "sent" && !conversationId)) {
      return { ok: false, status: 400, error: "bad_command_ack" };
    }
    const payload = {
      id,
      client,
      status,
      ...(conversationId ? { conversationId } : {}),
      ...(error ? { error } : {}),
    };
    ackOutbox = [...ackOutbox.filter((entry) => entry.id !== id), payload].slice(-MAX_ACKS);
    // This write is the irreversible custody boundary. It must complete before HTTP is tried.
    await persistAcks();
    const result = await flushAckOutbox(id);
    if (result && result.ok) return result;
    // Once browser-owned durability succeeded, a transport failure must not invite the page to
    // redeem/send again. The outbox is now the only recovery path.
    return { ok: true, queued: true, pending: ackOutbox.length, transportError: result && result.error };
  }

  async function bindConversation(message, sender) {
    const conversationId = cleanConversationId(message && message.conversationId);
    const tabId = sender && sender.tab && Number.isInteger(sender.tab.id) ? sender.tab.id : null;
    if (!conversationId || tabId === null) return { ok: false, error: "bad_tab_binding" };
    tabConversations[String(tabId)] = conversationId;
    await persistTabs();
    return { ok: true };
  }

  async function prepareCommand(message, sender) {
    const id = cleanCommandId(message && message.id);
    const targetConversationId = cleanConversationId(message && message.targetConversationId);
    const senderTabId = sender && sender.tab && Number.isInteger(sender.tab.id) ? sender.tab.id : null;
    if (!id) return { ok: false, error: "bad_command_id" };
    if (!targetConversationId || senderTabId === null) return { ok: true, preferredElsewhere: false };

    let tabs = [];
    try {
      tabs = await chromeApi.tabs.query({ url: ["https://chatgpt.com/*", "https://chat.openai.com/*"] });
    } catch {
      tabs = [];
    }
    const preferred = tabs.find((tab) =>
      tab && Number.isInteger(tab.id) && tab.id !== senderTabId && tabConversations[String(tab.id)] === targetConversationId);
    if (!preferred) return { ok: true, preferredElsewhere: false };
    try {
      const response = await chromeApi.tabs.sendMessage(preferred.id, { type: "run-command", id });
      if (response && response.accepted === true) return { ok: true, preferredElsewhere: true, tabId: preferred.id };
    } catch {
      // A stale tab binding is not authority. Fall back to the exact marked document, which
      // still has to pass the bridge's conversation fence before it may redeem anything.
    }
    return { ok: true, preferredElsewhere: false };
  }

  async function recoverySet(message) {
    const id = cleanCommandId(message && message.id);
    if (!id) return { ok: false, error: "bad_command_id" };
    const phase = message && (message.phase === "sent" || message.phase === "sent_pending_route") ? message.phase : null;
    const conversationId = cleanConversationId(message && message.conversationId);
    if (!phase || (phase === "sent" && !conversationId)) return { ok: false, error: "bad_recovery_marker" };
    recovery[id] = { phase, ...(conversationId ? { conversationId } : {}), updatedAt: Date.now() };
    await persistRecovery();
    return { ok: true };
  }

  async function recoveryGet(message) {
    const id = cleanCommandId(message && message.id);
    if (!id) return { ok: false, error: "bad_command_id" };
    return { ok: true, marker: recovery[id] || null };
  }

  async function recoveryClear(message) {
    const id = cleanCommandId(message && message.id);
    if (!id) return { ok: false, error: "bad_command_id" };
    delete recovery[id];
    await persistRecovery();
    return { ok: true };
  }

  async function handleMessage(message, sender = {}) {
    const type = message && typeof message.type === "string" ? message.type : "";
    if (type === "correlate") return await correlate(message);
    if (type === "redeem") return await redeem(message, sender);
    if (type === "ack") return await ack(message, sender);
    if (type === "bind") return await bindConversation(message, sender);
    if (type === "prepare-command") return await prepareCommand(message, sender);
    if (type === "recovery-set") return await recoverySet(message);
    if (type === "recovery-get") return await recoveryGet(message);
    if (type === "recovery-clear") return await recoveryClear(message);
    return { ok: false, status: 400, error: "unknown_message" };
  }

  async function start() {
    if (started) return;
    started = true;
    // Prevent content scripts from reading the bearer token that must persist in storage.local.
    if (chromeApi.storage.local && typeof chromeApi.storage.local.setAccessLevel === "function") {
      try {
        await chromeApi.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
      } catch {
        // Older Chromium builds may not implement this; manifest minimum is chosen so current
        // supported Chrome does. A failure does not copy the token into page-visible messages.
      }
    }
    await load();
    if (chromeApi.runtime && chromeApi.runtime.onMessage && typeof chromeApi.runtime.onMessage.addListener === "function") {
      chromeApi.runtime.onMessage.addListener((message, sender, sendResponse) => {
        void handleMessage(message, sender).then(sendResponse, (error) => sendResponse({ ok: false, error: safeError(error) }));
        return true;
      });
    }
    if (ackOutbox.length > 0) await flushAckOutbox().catch(() => undefined);
  }

  return {
    start,
    handleMessage,
    flushAckOutbox,
    _state: () => ({ bridge: cloneJson(bridge), ackOutbox: cloneJson(ackOutbox), tabConversations: cloneJson(tabConversations), recovery: cloneJson(recovery) }),
  };
}

if (typeof chrome !== "undefined" && chrome.runtime && chrome.storage) {
  const controller = createBackgroundController({ chromeApi: chrome, fetchImpl: fetch });
  void controller.start();
}
