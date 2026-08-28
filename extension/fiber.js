/*
 * MAIN-world ChatGPT identity reader for GitHub Editor v3.
 *
 * Narrowly adapted from the least-trusted Fiber/request-correlation design in
 * Chat On Steroids 2.0.2 (MIT). The allowlist here is intentionally much smaller:
 * only opaque metadata.request_id values plus conversation identity/conflict evidence
 * may cross from ChatGPT's page world into the extension isolated world.
 */
(() => {
  'use strict';

  const ACTIVE = '__gev3FiberHelperV1';
  if (window[ACTIVE]) return;
  window[ACTIVE] = true;

  const ASK = 'gev3-fiber-read';
  const REPLY = 'gev3-fiber-evidence';
  const SOURCE_ASK = 'gev3-content';
  const SOURCE_REPLY = 'gev3-fiber';
  const TURN_SECTION = 'section[data-testid^="conversation-turn"]';
  const MAX_CLIMB = 80;
  const MAX_TURNS = 6;
  const MAX_REQUESTS = 128;
  const REQUEST_ID = /^[A-Za-z0-9_-]{1,100}$/;
  const CONVERSATION_ID = /^[A-Za-z0-9_-]{8,200}$/;
  const NONCE = /^[A-Za-z0-9_.:-]{8,160}$/;
  const post = window.postMessage.bind(window);

  function safeString(value, pattern) {
    return typeof value === 'string' && pattern.test(value) ? value : null;
  }

  function fiberOf(node) {
    if (!node || typeof node !== 'object') return null;
    for (const key in node) {
      if (key.indexOf('__reactFiber$') === 0) return node[key];
    }
    return null;
  }

  function turnMessagesOf(fiber) {
    let at = fiber;
    for (let up = 0; at && up < MAX_CLIMB; up++, at = at.return) {
      const props = at.memoizedProps;
      if (!props || typeof props !== 'object') continue;
      const turn = props.turn && typeof props.turn === 'object' ? props.turn : null;
      if (turn && Array.isArray(turn.messages)) return turn.messages;
      if (Array.isArray(props.allMessages)) return props.allMessages;
    }
    return null;
  }

  function conversationEvidenceOf(fiber) {
    let found = null;
    let at = fiber;
    for (let up = 0; at && up < MAX_CLIMB; up++, at = at.return) {
      const props = at.memoizedProps;
      if (!props || typeof props !== 'object') continue;
      const turn = props.turn && typeof props.turn === 'object' ? props.turn : null;
      const candidates = [
        props.clientThreadId,
        props.conversationId,
        turn && turn.clientThreadId,
        turn && turn.conversationId,
      ];
      for (const candidate of candidates) {
        const value = safeString(candidate, CONVERSATION_ID);
        if (!value) continue;
        if (found && found !== value) return { conversationId: null, conflict: true };
        found = value;
      }
    }
    return { conversationId: found, conflict: false };
  }

  function requestIdsOf(messages) {
    if (!Array.isArray(messages)) return [];
    const out = [];
    const seen = new Set();
    for (let index = 0; index < messages.length && out.length < MAX_REQUESTS; index++) {
      const message = messages[index];
      if (!message || typeof message !== 'object') continue;
      const metadata = message.metadata && typeof message.metadata === 'object' ? message.metadata : null;
      const requestId = safeString(metadata && metadata.request_id, REQUEST_ID);
      if (!requestId || seen.has(requestId)) continue;
      seen.add(requestId);
      out.push(requestId);
    }
    return out;
  }

  function scanTurns() {
    let sections;
    try {
      sections = document.querySelectorAll(TURN_SECTION);
    } catch {
      return [];
    }
    const groups = [];
    for (let index = 0; index < sections.length; index++) {
      const section = sections[index];
      const turnId = typeof section.getAttribute === 'function' ? section.getAttribute('data-turn-id') : null;
      const previous = groups[groups.length - 1];
      if (turnId && previous && previous.turnId === turnId) previous.sections.push(section);
      else groups.push({ turnId, sections: [section] });
    }
    const out = [];
    const first = Math.max(0, groups.length - MAX_TURNS);
    for (let index = first; index < groups.length; index++) {
      const section = groups[index].sections[0];
      try {
        const fiber = fiberOf(section);
        if (!fiber) continue;
        const messages = turnMessagesOf(fiber);
        const requestIds = requestIdsOf(messages);
        if (requestIds.length === 0) continue;
        const conversation = conversationEvidenceOf(fiber);
        out.push({
          conversationId: conversation.conversationId,
          conflict: conversation.conflict,
          requestIds,
        });
      } catch {
        // One unreadable turn must never cause a guess for another one.
      }
    }
    return out;
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== SOURCE_ASK || data.type !== ASK) return;
    const nonce = safeString(data.nonce, NONCE);
    if (!nonce) return;
    post({ source: SOURCE_REPLY, type: REPLY, nonce, turns: scanTurns() }, '*');
  });
})();
