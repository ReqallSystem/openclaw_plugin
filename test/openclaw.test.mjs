import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import entry from '../index.js';
import { createReqallPlugin } from '../src/reqall-plugin.js';
import { fakeReqall, saved, testEnv } from './fake-reqall.mjs';

const manifest = JSON.parse(readFileSync(new URL('../openclaw.plugin.json', import.meta.url), 'utf8'));
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

function load({ config = {}, env = {}, reqall = {}, host = {} } = {}) {
  const fake = fakeReqall(reqall);
  const handlers = {};
  const options = {};
  const commands = {};
  createReqallPlugin({ env: testEnv(env), fetch: fake.fetch }).register({
    pluginConfig: config,
    config: host,
    on(name, handler, opts) {
      handlers[name] = handler;
      options[name] = opts;
    },
    registerCommand(command) { commands[command.name] = command; },
  });
  return { handlers, options, commands, fake };
}

const ctx = { sessionKey: 'agent:main:chat-1', sessionId: 's1', workspaceDir: '/tmp' };
const finalize = { sessionId: 's1', sessionKey: ctx.sessionKey, stopHookActive: false };
const prompt = (text) => ({ prompt: text, messages: [] });

test('entry and manifest agree and stay out of the memory slot', () => {
  assert.equal(entry.id, manifest.id);
  assert.equal(typeof entry.register, 'function');
  assert.equal(manifest.kind, undefined);
  assert.deepEqual(manifest.skills, ['./skills']);
  assert.equal(manifest.mcpServers.reqall.transport, 'streamable-http');
  assert.equal(manifest.mcpServers.reqall.auth, 'oauth');
  assert.deepEqual(manifest.contracts.conversationAccess, ['read']);
  assert.deepEqual(pkg.openclaw.extensions, ['./index.js']);
  assert.ok(pkg.files.includes('openclaw.plugin.json'));
  assert.equal(manifest.version, pkg.version);
  for (const [name, schema] of Object.entries(manifest.configSchema.properties)) {
    assert.equal(schema.default, undefined, `${name}: a schema default would hide the environment setting`);
  }
});

test('registers the lifecycle hooks it relies on', () => {
  const { handlers, options, commands } = load();
  assert.deepEqual(Object.keys(handlers).sort(), ['after_compaction', 'after_tool_call', 'before_agent_finalize', 'before_prompt_build',
    'session_end', 'session_start', 'subagent_ended', 'subagent_spawned']);
  assert.equal(options.before_prompt_build.timeoutMs, 15000);
  assert.equal(commands.reqall.requireAuth, true);
});

test('before_prompt_build adds the policy and task context', async () => {
  const { handlers, fake } = load();
  const result = await handlers.before_prompt_build(prompt('Add CSV export to widgets'), ctx);
  assert.match(result.appendSystemContext, /Reqall Memory Autopilot/);
  assert.match(result.prependContext, /#7 spec\/open/);
  assert.match(result.prependContext, /session_id="openclaw:[0-9a-f]{32}"/);
  assert.match(result.prependContext, /reqall-intend/);
  assert.equal(fake.named('upsert_project')[0].args.name, 'acme/widgets');

  assert.equal((await handlers.before_prompt_build(prompt('thanks'), ctx)).prependContext, undefined);
  assert.equal(await handlers.before_prompt_build(prompt('Implement x'), { ...ctx, trigger: 'heartbeat' }), undefined);
});

test('configured projectName applies only when the environment has none', async () => {
  const configured = load({ config: { projectName: 'acme/assistant' }, env: { REQALL_PROJECT_NAME: '' } });
  await configured.handlers.before_prompt_build(prompt('Plan the week'), ctx);
  assert.equal(configured.fake.named('upsert_project')[0].args.name, 'acme/assistant');
  const env = load({ config: { projectName: 'acme/assistant' } });
  await env.handlers.before_prompt_build(prompt('Plan the week'), ctx);
  assert.equal(env.fake.named('upsert_project')[0].args.name, 'acme/widgets');
});

test('finalize asks for a save only while real work is unsaved', async () => {
  const { handlers } = load();
  await handlers.before_prompt_build(prompt('Refactor the exporter'), ctx);
  const ask = () => handlers.before_agent_finalize(finalize, ctx);
  const tool = (toolName, params, rest = {}) => handlers.after_tool_call({ toolName, params, ...rest }, ctx);
  assert.equal(ask(), undefined, 'clean turn');
  tool('exec', { command: 'git status' });
  tool('edit', { path: 'src/a.ts' }, { error: 'denied' });
  assert.equal(ask(), undefined, 'reading and failed edits are not work');

  tool('apply_patch', {});
  tool('reqall__remember', {}, { error: 'duplicate_candidate' });
  tool('reqall__remember', {}, { result: { content: [{ type: 'text', text: '{"ok":false}' }] } });
  const decision = ask();
  assert.equal(decision.action, 'revise');
  assert.match(decision.retry.instruction, /reqall-persist/);
  assert.equal(decision.retry.maxAttempts, 1);
  assert.equal(ask(), undefined, 'once');
  const before = await handlers.before_prompt_build(prompt(decision.retry.instruction), ctx);
  assert.equal(before.prependContext, undefined, 'its own request is not a user prompt');

  tool('write', { path: 'b.ts' });
  tool('reqall__remember', {}, { result: saved({ id: 9, kind: 'work', status: 'resolved', title: 'W' }) });
  await handlers.before_prompt_build(prompt('Now add tests'), ctx);
  assert.equal(ask(), undefined, 'saved');
});

test('autoPersist off never revises; session_end clears state, but a compaction does not', async () => {
  const off = load({ config: { autoPersist: 'off' } });
  await off.handlers.before_prompt_build(prompt('Refactor'), ctx);
  off.handlers.after_tool_call({ toolName: 'write', params: { path: 'a' } }, ctx);
  assert.equal(off.handlers.before_agent_finalize(finalize, ctx), undefined);

  const { handlers, fake } = load();
  await handlers.before_prompt_build(prompt('Refactor'), ctx);
  handlers.after_tool_call({ toolName: 'write', params: { path: 'a.ts' } }, ctx);
  await handlers.session_end({ ...finalize, reason: 'compaction' }, ctx);
  handlers.after_compaction({}, ctx);
  const restored = await handlers.before_prompt_build(prompt('Continue with it'), ctx);
  assert.match(restored.prependContext, /Not saved yet: a\.ts/);
  assert.match(restored.prependContext, /### Procedures/);
  await handlers.session_end({ ...finalize, reason: 'reset' }, ctx);
  assert.equal(handlers.before_agent_finalize(finalize, ctx), undefined);
  assert.equal(fake.named('unsubscribe_project').length, 1);
});

test('delegated agents get the binding, and their work counts for the session that started them', async () => {
  const { handlers } = load();
  await handlers.before_prompt_build(prompt('Refactor'), ctx);
  const child = { sessionKey: 'agent:main:subagent:1', sessionId: 's2', workspaceDir: '/elsewhere' };
  handlers.subagent_spawned({ childSessionKey: child.sessionKey }, { requesterSessionKey: ctx.sessionKey });
  const seen = await handlers.before_prompt_build(prompt('Do part of it'), child);
  assert.match(seen.prependContext, /project_name="acme\/widgets"/);
  handlers.after_tool_call({ toolName: 'write', params: { path: 'c.ts' } }, child);
  assert.equal(handlers.before_agent_finalize({ sessionKey: child.sessionKey }, child), undefined);
  handlers.subagent_ended({ targetSessionKey: child.sessionKey });
  assert.match(handlers.before_agent_finalize(finalize, ctx).retry.instruction, /c\.ts/);
});

test('/reqall reports status without a key and when Reqall is down', async () => {
  const keyless = load({ env: { REQALL_API_KEY: '' } });
  assert.match((await keyless.handlers.before_prompt_build(prompt('Refactor'), ctx)).prependContext, /Run reqall-context/);
  assert.match((await keyless.commands.reqall.handler(ctx)).text, /no REQALL_API_KEY.*Project: acme\/widgets/s);
  assert.equal(keyless.fake.calls.length, 0);
  const down = load({ reqall: { fail: true } });
  assert.match((await down.handlers.before_prompt_build(prompt('Refactor'), ctx)).prependContext, /tell the user that memory was not used/);
  assert.match((await down.commands.reqall.handler(ctx)).text, /could not be reached/);
});

test('heartbeat and cron runs leave the conversation alone', async () => {
  const { handlers } = load();
  await handlers.before_prompt_build(prompt('Implement x'), ctx);
  const beat = { ...ctx, runId: 'r2', trigger: 'heartbeat' };
  await handlers.before_prompt_build(prompt('Check in'), beat);
  handlers.after_tool_call({ toolName: 'exec', params: { command: 'npm run cleanup' } }, { ...ctx, runId: 'r2' });
  assert.equal(handlers.before_agent_finalize({ ...finalize, runId: 'r2' }, { ...ctx, runId: 'r2' }), undefined);
  assert.equal(handlers.before_agent_finalize({ ...finalize, runId: 'r3' }, { ...ctx, runId: 'r3' }), undefined, 'nothing was left behind');
});

test('the key is not sent past the Reqall server the operator configured', async () => {
  const { handlers, fake } = load({ env: { REQALL_URL: '' }, host: { mcp: { servers: { reqall: { url: 'https://proxy.example.com/custom' } } } } });
  const { prependContext } = await handlers.before_prompt_build(prompt('Implement x'), ctx);
  assert.match(prependContext, /has not looked anything up/);
  assert.equal(fake.calls.length, 0, 'the key goes nowhere else');
});
