'use strict';

const { randomUUID } = require('node:crypto');
const { startActivitySpool } = require('./activitySpool');
const feedPath = '/api/v1/request_activity';
const limit = 100;
const payloadLimit = 8192;
const heartbeatMs = 15000;
const activity = Symbol.for('idc.requestActivity');
const store = globalThis[activity] ||= { incoming: [], agents: new Map() };
const agents = {
  'zicb-agent': ['ZICB', 'ZICB_H2H_AGENT_KEY'],
  'izb-agent': ['IZB', 'BANK_PULL_API_KEY'],
  'zanaco-agent': ['ZANACO', 'BANK_PULL_API_KEY'],
};

function isBankPayloadRequest(method, path) {
  return method === 'POST' && /^(?:\/api\/v1\/(?:bank\/(?:other-bank-(?:rtgs|ddacc)-ft|internal-ft)\/callback|zicb\/h2h\/callback|izb\/payment-status|payments\/(?:status|by_date)|postCBTxn)|\/v1\/api\/postCBTxn)$/i.test(path);
}

function recordIncoming(id, { method, url, status, durationMs }, complete, payload, persist) {
  const path = url.split('?')[0];
  if (!path.startsWith('/') || !/^[A-Z-]{1,24}$/.test(method || '')) return;
  if (path === feedPath || path.startsWith('/_next/') || path.startsWith('/__nextjs')) return;
  const safePath = path.replace(/[^\x21-\x7e]/g, '').slice(0, 400);
  const entry = {
    eventId: randomUUID(), id, method, path: safePath, status: complete && status >= 100 && status <= 599 ? status : null,
    durationMs: Math.max(0, durationMs), timestamp: Date.now(),
    ...(payload ? { payload } : {}),
  };
  if (persist) return persist(entry);
  store.incoming.unshift(entry);
  if (store.incoming.length > limit) store.incoming.pop();
}

function startAgentActivity(service, fetch) {
  const agent = agents[service];
  const portal = process.env.APP_API_URL?.trim();
  if (!agent || !portal || !fetch) return;
  const [source, keyName] = agent;
  const key = process.env[keyName]?.trim();
  if (!key) return;
  let url;
  try {
    url = new URL(portal.replace(/\/$/, '') + feedPath);
    if (!['http:', 'https:'].includes(url.protocol)) return;
  } catch { return; }
  return startActivitySpool(async requests => {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-request-activity-key': key },
        body: JSON.stringify({ source, requests }),
        signal: AbortSignal.timeout(5000),
        redirect: 'error',
      });
      await response.body?.cancel();
      if (!response.ok) throw new Error('Portal did not acknowledge request activity');
  }, heartbeatMs, true);
}

function receiveAgentActivity(source, requests) {
  store.agents.set(source, { lastSeen: Date.now(), requests });
}

function getRequestActivity(enabledAgents) {
  const cutoff = Date.now() - 3 * heartbeatMs;
  return [
    { source: 'Portal', requests: store.incoming },
    ...enabledAgents.flatMap(source => {
      const agent = store.agents.get(source);
      return agent && agent.lastSeen > cutoff ? [{ source, requests: agent.requests }] : [];
    }),
  ];
}

module.exports = { feedPath, limit, payloadLimit, isBankPayloadRequest, recordIncoming, startAgentActivity, receiveAgentActivity, getRequestActivity };
