/*
 * Isolated-world worker delivery/correlation controller for GitHub Editor v3.
 *
 * Narrowly adapted from the exact-chat command transaction and request-correlation
 * concepts in Chat On Steroids 2.0.2 (MIT). This script can only ask the background
 * service worker for the five allowlisted bridge operations used by this milestone.
 */
(() => {
  'use strict';

  const COMMAND_ID = /^[A-Za-z0-9-]{8,128}$/;
  const REQUEST_ID = /^[A-Za-z0-9_-]{1,100}$/;
  const CONVERSATION_ID = /^[A-Za-z0-9_-]{8,200}$/;
  const FIBER_SOURCE = 'gev3-fiber';
  const FIBER_REPLY = 'gev3-fiber-evidence';
  const FIBER_ASK_SOURCE = 'gev3-content';
  const FIBER_ASK = 'gev3-fiber-read';

  function cleanId(value, pattern) {
    return typeof value === 'string' && pattern.test(value) ? value : null;
  }

  function createContentController(options = {}) {
    const runtimeMessage = options.runtimeMessage || ((message) => chrome.runtime.sendMessage(message));
    const dom = options.dom || globalThis.GEV3_DOM;
    const windowObj = options.windowObj || (typeof window !== 'undefined' ? window : null);
    const sleep = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    const pendingCommands = new Set();
    const busyCommands = new Set();
    const confirmedRequests = new Set();
    let fiberPending = false;
    let started = false;
    let lastBoundConversation = null;

    async function sendRuntime(message) {
      try {
        return await runtimeMessage(message);
      } catch (error) {
        return { ok: false, error: String(error && error.message ? error.message : error) };
      }
    }

    async function durableAck(message) {
      for (let attempt = 0; attempt < 10; attempt++) {
        const reply = await sendRuntime({ type: 'ack', ...message });
        if (reply && reply.ok === true) return reply;
        await sleep(Math.min(250 * (attempt + 1), 1500));
      }
      return { ok: false, error: 'ack_unavailable' };
    }

    async function clearRecovery(id) {
      await sendRuntime({ type: 'recovery-clear', id });
    }

    async function waitForConversation(timeoutMs = 60_000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() <= deadline) {
        const current = cleanId(dom && dom.conversationId && dom.conversationId(), CONVERSATION_ID);
        if (current) return current;
        await sleep(100);
      }
      return null;
    }

    async function recoverSent(id, marker) {
      if (!marker || (marker.phase !== 'sent' && marker.phase !== 'sent_pending_route')) return null;
      let conversationId = cleanId(marker.conversationId, CONVERSATION_ID);
      if (marker.phase === 'sent_pending_route') {
        conversationId = await waitForConversation();
        if (!conversationId) return { ok: false, deferred: true, recovery: true };
        await sendRuntime({ type: 'recovery-set', id, phase: 'sent', conversationId });
      }
      if (!conversationId) return { ok: false, deferred: true, recovery: true };
      const ack = await durableAck({ id, status: 'sent', conversationId });
      if (!ack.ok) return { ok: false, deferred: true, recovery: true };
      await clearRecovery(id);
      return { ok: true, recovered: true, conversationId };
    }

    async function failRedeemedCommand(id, error) {
      await durableAck({ id, status: 'failed', error: String(error || 'browser delivery failed').slice(0, 500) });
      await clearRecovery(id);
      return { ok: false, failed: true, error };
    }

    async function executeCommand(idValue) {
      const id = cleanId(idValue, COMMAND_ID);
      if (!id) return { ok: false, error: 'bad_command_id' };
      if (busyCommands.has(id)) return { ok: false, busy: true };
      busyCommands.add(id);
      try {
        const recoveryReply = await sendRuntime({ type: 'recovery-get', id });
        const recovered = await recoverSent(id, recoveryReply && recoveryReply.ok === true ? recoveryReply.marker : null);
        if (recovered) return recovered;

        if (!dom || typeof dom.waitForSubmitReady !== 'function') return { ok: false, deferred: true };
        if (!await dom.waitForSubmitReady(30_000)) return { ok: false, deferred: true };

        const beforeConversation = cleanId(dom.conversationId && dom.conversationId(), CONVERSATION_ID);
        const claim = await sendRuntime({
          type: 'redeem',
          id,
          ...(beforeConversation ? { conversationId: beforeConversation } : {}),
        });
        if (!claim || claim.ok !== true) {
          if (claim && (claim.status === 404 || claim.status === 409)) return { ok: true, gone: true };
          return { ok: false, deferred: true, error: claim && claim.error };
        }
        const command = claim.data && claim.data.command;
        if (!command) return { ok: true, gone: true };
        if (command.id !== id || (command.type !== 'bootstrap-worker' && command.type !== 'message-worker') || typeof command.text !== 'string') {
          return await failRedeemedCommand(id, 'invalid command payload');
        }

        const targetConversation = cleanId(command.conversationId, CONVERSATION_ID);
        if (command.type === 'bootstrap-worker') {
          if (command.conversationId !== null || beforeConversation !== null) {
            return await failRedeemedCommand(id, 'bootstrap must target a fresh ChatGPT conversation');
          }
        } else if (!targetConversation || beforeConversation !== targetConversation) {
          return await failRedeemedCommand(id, 'message command is not in its exact worker conversation');
        }

        const currentConversation = cleanId(dom.conversationId && dom.conversationId(), CONVERSATION_ID);
        if (currentConversation !== beforeConversation) {
          return await failRedeemedCommand(id, 'conversation changed after command redemption');
        }
        if (typeof dom.composerSubmitReady !== 'function' || !dom.composerSubmitReady()) {
          return await failRedeemedCommand(id, 'composer stopped being submit-ready after command redemption');
        }
        if (typeof dom.insertPrompt !== 'function' || !dom.insertPrompt(command.text)) {
          return await failRedeemedCommand(id, 'could not insert command text into an empty composer');
        }
        if (typeof dom.composerText === 'function' && dom.composerText() !== command.text.trim()) {
          if (typeof dom.clearOwnedPrompt === 'function') dom.clearOwnedPrompt(command.text);
          return await failRedeemedCommand(id, 'inserted text did not match the browser command exactly');
        }
        if (typeof dom.send !== 'function' || !await dom.send()) {
          if (typeof dom.clearOwnedPrompt === 'function') dom.clearOwnedPrompt(command.text);
          return await failRedeemedCommand(id, 'ChatGPT did not accept the submitted command');
        }

        let conversationId = targetConversation;
        if (command.type === 'bootstrap-worker') {
          // The send already happened. Make that irreversible fact durable before waiting for
          // ChatGPT to assign its /c/<id> route, so a service-worker/content recovery cannot
          // replay the bootstrap into a second chat.
          await sendRuntime({ type: 'recovery-set', id, phase: 'sent_pending_route' });
          conversationId = await waitForConversation();
          if (!conversationId) return { ok: false, deferred: true, sent: true };
          await sendRuntime({ type: 'recovery-set', id, phase: 'sent', conversationId });
        } else {
          await sendRuntime({ type: 'recovery-set', id, phase: 'sent', conversationId });
        }

        const ack = await durableAck({ id, status: 'sent', conversationId });
        if (!ack.ok) return { ok: false, deferred: true, sent: true, conversationId };
        await clearRecovery(id);
        return { ok: true, sent: true, conversationId };
      } finally {
        busyCommands.delete(id);
      }
    }

    async function correlateTurns(turns) {
      const route = cleanId(dom && dom.conversationId && dom.conversationId(), CONVERSATION_ID);
      if (!route || !Array.isArray(turns)) return { ok: false, ignored: true };
      const requestIds = [];
      const seen = new Set();
      for (const turn of turns.slice(-6)) {
        if (!turn || turn.conflict === true || cleanId(turn.conversationId, CONVERSATION_ID) !== route) continue;
        for (const candidate of Array.isArray(turn.requestIds) ? turn.requestIds : []) {
          const requestId = cleanId(candidate, REQUEST_ID);
          if (!requestId || seen.has(requestId) || confirmedRequests.has(requestId)) continue;
          seen.add(requestId);
          requestIds.push(requestId);
          if (requestIds.length >= 64) break;
        }
      }
      if (requestIds.length === 0) return { ok: true, ignored: true };
      const reply = await sendRuntime({ type: 'correlate', conversationId: route, requestIds });
      const confirmed = reply && reply.ok === true && reply.data && Array.isArray(reply.data.confirmed) ? reply.data.confirmed : [];
      for (const requestId of confirmed) if (cleanId(requestId, REQUEST_ID)) confirmedRequests.add(requestId);
      return reply;
    }

    async function askFiber() {
      if (!windowObj || fiberPending) return null;
      fiberPending = true;
      const nonce = `gev3:${typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`}`;
      try {
        return await new Promise((resolve) => {
          let timer = null;
          const finish = (value) => {
            if (timer !== null) clearTimeout(timer);
            windowObj.removeEventListener('message', onMessage);
            resolve(value);
          };
          const onMessage = (event) => {
            if (event.source !== windowObj) return;
            const data = event.data;
            if (!data || data.source !== FIBER_SOURCE || data.type !== FIBER_REPLY || data.nonce !== nonce) return;
            const turns = Array.isArray(data.turns) ? data.turns.map((turn) => ({
              conversationId: cleanId(turn && turn.conversationId, CONVERSATION_ID),
              conflict: Boolean(turn && turn.conflict === true),
              requestIds: Array.isArray(turn && turn.requestIds)
                ? turn.requestIds.map((value) => cleanId(value, REQUEST_ID)).filter(Boolean).slice(0, 128)
                : [],
            })).slice(-6) : [];
            finish(turns);
          };
          windowObj.addEventListener('message', onMessage);
          timer = setTimeout(() => finish(null), 1500);
          windowObj.postMessage({ source: FIBER_ASK_SOURCE, type: FIBER_ASK, nonce }, '*');
        });
      } finally {
        fiberPending = false;
      }
    }

    function markerFromLocation() {
      if (typeof location === 'undefined') return null;
      try {
        const url = new URL(location.href);
        const direct = cleanId(url.searchParams.get('gev3_agent'), COMMAND_ID);
        if (direct) return direct;
        const hash = url.hash.startsWith('#') ? url.hash.slice(1) : url.hash;
        return cleanId(new URLSearchParams(hash).get('gev3_agent'), COMMAND_ID);
      } catch {
        return null;
      }
    }

    async function offerCommand(idValue, preferExisting = true) {
      const id = cleanId(idValue, COMMAND_ID);
      if (!id) return { ok: false, error: 'bad_command_id' };
      if (preferExisting) {
        const route = cleanId(dom && dom.conversationId && dom.conversationId(), CONVERSATION_ID);
        const prepared = await sendRuntime({ type: 'prepare-command', id, ...(route ? { targetConversationId: route } : {}) });
        if (prepared && prepared.ok === true && prepared.preferredElsewhere === true) {
          pendingCommands.delete(id);
          return prepared;
        }
      }
      pendingCommands.add(id);
      const result = await executeCommand(id);
      if (result && result.ok === true && (result.sent || result.recovered || result.gone)) pendingCommands.delete(id);
      if (result && result.failed) pendingCommands.delete(id);
      return result;
    }

    async function bindRoute() {
      const route = cleanId(dom && dom.conversationId && dom.conversationId(), CONVERSATION_ID);
      if (!route || route === lastBoundConversation) return;
      const reply = await sendRuntime({ type: 'bind', conversationId: route });
      if (reply && reply.ok === true) lastBoundConversation = route;
    }

    async function tick() {
      await bindRoute();
      const turns = await askFiber();
      if (turns) await correlateTurns(turns);
      for (const id of [...pendingCommands]) await offerCommand(id, false);
    }

    async function start() {
      if (started) return;
      started = true;
      if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
        chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
          if (!message || message.type !== 'run-command') return false;
          const id = cleanId(message.id, COMMAND_ID);
          if (!id) {
            sendResponse({ accepted: false });
            return false;
          }
          pendingCommands.add(id);
          sendResponse({ accepted: true });
          void offerCommand(id, false);
          return false;
        });
      }
      const marker = markerFromLocation();
      if (marker) void offerCommand(marker, true);
      void tick();
      const timer = setInterval(() => void tick(), 750);
      if (timer && typeof timer.unref === 'function') timer.unref();
    }

    return { start, executeCommand, correlateTurns, offerCommand };
  }

  globalThis.GEV3_CONTENT = { createContentController };

  if (!globalThis.__GEV3_NO_AUTOSTART__ && typeof chrome !== 'undefined' && globalThis.GEV3_DOM) {
    const controller = createContentController();
    void controller.start();
  }
})();
