/**
 * Reqall native plugin for OpenClaw.
 *
 * - before_prompt_build: Reqall policy as cacheable system context; the project
 *   binding, recall, updates and what survived compaction ahead of the prompt
 * - after_tool_call: tracks unsaved work, and what Reqall's own results prove
 *   was saved; delegated agents count toward the session that started them
 * - before_agent_finalize: a bounded revision pass while work is unsaved
 * - /reqall: status
 *
 * MCP tools come from the manifest's `reqall` server (or the operator's
 * `mcp.servers.reqall`), signed in by OpenClaw. Every Reqall call fails open.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractProjectHint, resolveProjectBinding } from '../lib/project-policy.mjs';
import { ReqallClient, checkServer, endSubscription, readSettings, resolveApiUrl, sessionLabel } from '../lib/reqall.mjs';
import {
  beginTurn, bindProject, delegateNote, newSession, noteReqall, noteWork, reqallCall, saveRequest, selectionText, statusText,
  turnContext,
} from '../lib/session.mjs';

const HOST = 'OpenClaw';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MAX_SESSIONS = 500;

function policy() {
  try {
    return readFileSync(join(ROOT, 'REQALL.md'), 'utf8').trim();
  } catch {
    return 'Use Reqall memory: load context before non-trivial work, record agreed intent, and persist outcomes before finishing.';
  }
}

/** Build the plugin entry. Tests inject `env` and `fetch`. */
export function createReqallPlugin({ env: baseEnv = process.env, fetch: fetchImpl } = {}) {
  return {
    id: 'reqall',
    name: 'Reqall',
    description: 'Persistent semantic project memory: recall before work, persist before done.',

    register(api) {
      const cfg = api.pluginConfig || {};
      // Environment wins over the host-scoped project setting (naming contract step 1).
      const env = { ...baseEnv };
      if (!env.REQALL_PROJECT_NAME?.trim() && typeof cfg.projectName === 'string' && cfg.projectName.trim()) {
        env.REQALL_PROJECT_NAME = cfg.projectName.trim();
      }
      checkServer(env, api.config?.mcp?.servers?.reqall?.url);
      const reqall = new ReqallClient({ env, ...(fetchImpl ? { fetch: fetchImpl } : {}) });
      const settings = readSettings(env, cfg);
      const guidance = policy();
      const sessions = new Map();
      const parents = new Map(); // delegated session → the session that started it

      // Heartbeat and cron runs share a conversation's key but are nobody's task.
      const unattended = new Set();
      const isUnattended = (ctx, runId = ctx.runId) => {
        if (/heartbeat|cron/i.test(String(ctx.trigger || ''))) {
          if (runId) unattended.add(runId);
          if (unattended.size > MAX_SESSIONS) unattended.delete(unattended.values().next().value);
          return true;
        }
        return Boolean(runId) && unattended.has(runId);
      };
      const keyOf = (ctx = {}) => ctx.sessionKey || ctx.sessionId || '';
      const rootOf = (key) => {
        let root = key;
        for (let i = 0; i < 10 && parents.has(root); i += 1) root = parents.get(root);
        return root;
      };
      const isDelegate = (key) => parents.has(key) || /:subagent:/.test(key);
      const labelOf = (key) => sessionLabel('openclaw', key);
      function session(key) {
        const state = sessions.get(key) ?? newSession();
        sessions.delete(key); // most recently used last
        sessions.set(key, state);
        if (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
        return state;
      }
      function bind(state, workspaceDir, prompt = '') {
        const chosen = selectionText(prompt);
        state.selected = extractProjectHint(chosen) || state.selected;
        bindProject(state, resolveProjectBinding(workspaceDir || process.cwd(), env, chosen, state.selected).name);
      }

      api.on('before_prompt_build', async (event = {}, ctx = {}) => {
        const key = keyOf(ctx);
        if (!key || isUnattended(ctx)) return undefined;
        const prompt = String(event.currentUserMessage ?? event.prompt ?? '').trim();
        if (prompt.startsWith('[reqall]')) return { appendSystemContext: guidance }; // our own save request
        const root = rootOf(key);
        if (root !== key && sessions.get(root)?.project) {
          return { appendSystemContext: guidance, prependContext: delegateNote(sessions.get(root), labelOf(root), HOST) };
        }
        const state = session(key);
        beginTurn(state);
        bind(state, ctx.workspaceDir, prompt);
        if (isDelegate(key)) { // started before the plugin could see by whom
          return { appendSystemContext: guidance, prependContext: delegateNote(state, labelOf(key), HOST) };
        }
        const context = await turnContext(reqall, state, { prompt, label: labelOf(key), host: HOST, settings });
        return { appendSystemContext: guidance, ...(context ? { prependContext: context } : {}) };
      }, { timeoutMs: 15_000 });

      api.on('after_tool_call', (event = {}, ctx = {}) => {
        if (isUnattended(ctx, ctx.runId ?? event.runId)) return;
        const key = keyOf(ctx);
        const root = rootOf(key);
        const state = sessions.get(root);
        if (!state) return;
        const failed = Boolean(event.error);
        const call = reqallCall(event.toolName, event.params);
        if (call) noteReqall(state, call, event.result, { failed, foreign: root !== key });
        else noteWork(state, event.toolName, event.params, { failed });
      });

      api.on('before_agent_finalize', (event = {}, ctx = {}) => {
        if (isUnattended(ctx, event.runId ?? ctx.runId)) return undefined;
        const key = event.sessionKey || event.sessionId || keyOf(ctx);
        const state = sessions.get(key);
        if (!state?.project || isDelegate(key) || settings.autoPersist === 'off') return undefined;
        const instruction = saveRequest(state, { label: labelOf(key), intervalMin: settings.persistInterval });
        if (!instruction) return undefined;
        return {
          action: 'revise',
          reason: 'Reqall: this session has work that memory does not cover yet.',
          retry: { instruction, idempotencyKey: `reqall-persist:${key}:${state.seq}`, maxAttempts: 1 },
        };
      });

      api.on('after_compaction', (_event = {}, ctx = {}) => {
        const state = sessions.get(keyOf(ctx));
        if (state) state.restore = true; // the next prompt gets the full context again
      });

      api.on('session_start', (event = {}, ctx = {}) => {
        const state = event.resumedFrom && sessions.get(event.sessionKey || keyOf(ctx));
        if (state) state.restore = true;
      });

      api.on('subagent_spawned', (event = {}, ctx = {}) => {
        const child = event.childSessionKey || ctx.childSessionKey;
        const parent = ctx.requesterSessionKey;
        if (child && parent && child !== parent) parents.set(child, parent);
      });

      api.on('subagent_ended', (event = {}) => {
        if (event.targetSessionKey) parents.delete(event.targetSessionKey);
      });

      api.on('session_end', async (event = {}, ctx = {}) => {
        if (event.reason === 'compaction') return; // the same conversation goes on
        const key = event.sessionKey || event.sessionId || keyOf(ctx);
        const state = sessions.get(key);
        sessions.delete(key);
        parents.delete(key);
        if (state) await endSubscription(reqall, { sub: state.sub, label: labelOf(key), signal: AbortSignal.timeout(2_000) });
      });

      api.registerCommand?.({
        name: 'reqall',
        description: 'Reqall status: sign-in, project, and work waiting to be saved',
        acceptsArgs: false,
        requireAuth: true,
        handler: async (ctx = {}) => {
          const key = rootOf(keyOf(ctx));
          const state = sessions.get(key) ?? newSession();
          const reachable = await reqall.check({ signal: AbortSignal.timeout(5_000) });
          return {
            text: statusText(state, {
              host: HOST, label: labelOf(key), configured: reqall.configured, reachable, settings, url: resolveApiUrl(env),
            }),
          };
        },
      });
    },
  };
}
