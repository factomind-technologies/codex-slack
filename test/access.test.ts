import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { Bridge } from '../src/bridge.ts';
import { Codex } from '../src/codex.ts';
import { Rpc } from '../src/rpc.ts';
import { Store } from '../src/store.ts';
import { Onboarding } from '../src/onboarding.ts';
import { AutoBind } from '../src/auto-bind.ts';
import { SlackService } from '../src/slack-service.ts';
import { ScheduleStore } from '../src/schedule-store.ts';
import { Scheduler } from '../src/scheduler.ts';
import { recoverRestart, restartAuthorized } from '../src/restart.ts';
import { approver, authorized, conversational, parseConfig, record, type Config } from '../src/config.ts';
import { resolveSettings, type Directory } from '../src/discovery.ts';

const fake = fileURLToPath(new URL('./fake-codex.mjs', import.meta.url));
const base: Config = { root: tmpdir(), teamId: 'T123', allowedUserIds: ['UKYLE', 'UOPS'], channels: { C123: { cwd: tmpdir() } },
  stateDir: '/unused', agent: { driver: 'codex', command: 'unused' }, scheduledBrowserUse: true };

class FakeRpc extends Rpc {
  responses: { id: string | number; result: unknown }[] = [];
  constructor() { super('unused'); }
  override respond(id: string | number, result: unknown) { this.responses.push({ id, result }); }
  override reject() {}
}
async function until(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 300; i++) { if (predicate()) return; await sleep(10); }
  assert.fail('Timed out waiting for bridge condition');
}
function seeded(config: Config, users = ['UKYLE']) {
  const rpc = new FakeRpc();
  const store = new Store(':memory:');
  const bridge = new Bridge(config, store, new Codex(rpc), async () => {});
  const key = 'T123:C123:1.1';
  users.forEach((user, i) => store.ingest({ id: `m${i}`, key, channel: 'C123', root: '1.1', cwd: config.channels.C123!.cwd, thread: null, user, text: 'hi', unsupported: false }));
  store.bind(key, 'thread-1');
  return { rpc, store, bridge, key };
}
function approvalToken(store: Store): string {
  const payload = JSON.parse(store.deliveries().at(-1)!.payload);
  return payload.blocks.at(-1).elements[0].value;
}

test('new keys are optional, validated, and absent from parsed config when unset', () => {
  const plain = parseConfig(base);
  assert.equal('approverUserIds' in plain || 'openChannels' in plain || 'autoBindCwd' in plain, false);
  assert.deepEqual(parseConfig({ ...base, approverUserIds: ['UKYLE'] }).approverUserIds, ['UKYLE']);
  assert.throws(() => parseConfig({ ...base, approverUserIds: ['UOTHER'] }), /subset of allowedUserIds/);
  assert.throws(() => parseConfig({ ...base, approverUserIds: [] }), /approverUserIds/);
  assert.throws(() => parseConfig({ ...base, approverUserIds: ['@kyle'] }), /approverUserIds/);
  assert.equal(parseConfig({ ...base, openChannels: true }).openChannels, true);
  assert.equal('openChannels' in parseConfig({ ...base, openChannels: false }), false);
  assert.throws(() => parseConfig({ ...base, openChannels: 'yes' }), /openChannels/);
  const dir = mkdtempSync(path.join(tmpdir(), 'autobind-config-'));
  try {
    mkdirSync(path.join(dir, 'team'));
    assert.equal(parseConfig({ ...base, root: dir, channels: {}, autoBindCwd: path.join(dir, 'team') }).autoBindCwd, path.join(dir, 'team'));
    assert.throws(() => parseConfig({ ...base, root: path.join(dir, 'team'), channels: {}, autoBindCwd: dir }), /inside the configured root/);
    assert.throws(() => parseConfig({ ...base, root: dir, channels: {}, autoBindCwd: path.join(dir, 'missing') }));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('discovery resolves approvers by handle exactly like users', () => {
  const directory: Directory = { teamId: 'T123', teamName: 'Team', users: [
    { id: 'UKYLE', name: 'kyle', label: 'Kyle' }, { id: 'UOPS', name: 'ops', label: 'Ops' }, { id: 'UGUEST', name: 'guest', label: 'Guest' },
  ], channels: [] };
  const { config, pins } = resolveSettings({ root: tmpdir(), users: ['@kyle', '@ops'], approvers: ['@kyle'] }, directory);
  assert.deepEqual(config.approverUserIds, ['UKYLE']);
  assert.equal(pins.users.kyle, 'UKYLE');
  assert.throws(() => resolveSettings({ root: tmpdir(), users: ['@kyle'], approvers: ['@guest'] }, directory), /subset/);
  assert.throws(() => resolveSettings({ root: tmpdir(), users: ['@kyle'], approvers: ['@nobody'] }, directory), /Could not identify/);
  assert.equal(resolveSettings({ root: tmpdir(), users: ['@kyle'] }, directory).config.approverUserIds, undefined);
});

test('helpers fall back to authorized() when the new keys are unset', () => {
  for (const [user, channel] of [['UKYLE', 'C123'], ['UOPS', 'C123'], ['UMEMBER', 'C123'], ['UKYLE', 'COTHER']]) {
    assert.equal(conversational(base, 'T123', user, channel), authorized(base, 'T123', user, channel));
    assert.equal(approver(base, 'T123', user, channel), authorized(base, 'T123', user, channel));
  }
  const open = { ...base, openChannels: true, approverUserIds: ['UKYLE'] };
  assert.equal(conversational(open, 'T123', 'UMEMBER', 'C123'), true);
  assert.equal(conversational(open, 'T123', 'UMEMBER', 'COTHER'), false);
  assert.equal(conversational(open, 'Tother', 'UMEMBER', 'C123'), false);
  assert.equal(conversational(open, 'T123', 'USLACKBOT', 'C123'), false);
  assert.equal(conversational({ ...open, github: { channel: 'C123' } as Config['github'] }, 'T123', 'UMEMBER', 'C123'), false);
  assert.equal(approver(open, 'T123', 'UKYLE', 'C123'), true);
  assert.equal(approver(open, 'T123', 'UOPS', 'C123'), false);
  assert.equal(approver(open, 'T123', 'UMEMBER', 'C123'), false);
});

test('with approverUserIds, a non-approver operator cannot approve and the approver can', async t => {
  const { rpc, store, bridge } = seeded({ ...base, approverUserIds: ['UKYLE'] });
  t.after(async () => { await bridge.stop(); store.close(); });
  for (const method of ['item/commandExecution/requestApproval', 'item/permissions/requestApproval', 'mcpServer/elicitation/request']) {
    bridge.interactions.receive({ id: method, method, params: { threadId: 'thread-1', turnId: 'turn-1', command: 'rm -rf build',
      permissions: { network: true }, mode: 'url', url: 'https://example.com' } });
    const token = approvalToken(store);
    const pending = bridge.interactions.lookup(token)!;
    assert.equal(bridge.canRespond(pending, 'T123', 'UOPS'), false);
    assert.equal(bridge.canRespond(pending, 'T123', 'UMEMBER'), false);
    assert.throws(() => bridge.interactions.choose(token, 'accept', 'UOPS'), /unauthorized/);
    assert.equal(rpc.responses.length, 0);
    assert.equal(bridge.canRespond(pending, 'T123', 'UKYLE'), true);
    bridge.interactions.choose(token, 'decline', 'UKYLE');
    assert.equal(rpc.responses.pop()?.id, method);
  }
  // requestUserInput is answered through the agent protocol, so it is approver-gated too.
  bridge.interactions.receive({ id: 'ask', method: 'item/tool/requestUserInput', params: { threadId: 'thread-1', questions: [{ id: 'q', question: 'Deploy?', options: [{ label: 'Yes' }] }] } });
  const ask = record(JSON.parse(store.deliveries().at(-1)!.payload)).blocks as { elements?: { value: string }[] }[];
  const askToken = ask.at(-1)!.elements![0]!.value;
  assert.throws(() => bridge.interactions.answer(askToken, { text0: { answer: { value: 'Yes' } } }, 'UOPS'), /unauthorized/);
  bridge.interactions.answer(askToken, { text0: { answer: { value: 'Yes' } } }, 'UKYLE');
  assert.equal(rpc.responses.pop()?.id, 'ask');
});

test('without approverUserIds, any operator may approve as before', async t => {
  const { store, bridge } = seeded(base);
  t.after(async () => { await bridge.stop(); store.close(); });
  bridge.interactions.receive({ id: 1, method: 'item/commandExecution/requestApproval', params: { threadId: 'thread-1', command: 'ls' } });
  const pending = bridge.interactions.lookup(approvalToken(store))!;
  assert.equal(bridge.canRespond(pending, 'T123', 'UOPS'), true);
  assert.equal(bridge.canRespond(pending, 'T123', 'UMEMBER'), false);
  assert.equal(bridge.canRespond(pending, 'Tother', 'UOPS'), false);
});

function liveBridge(t: TestContext, config: Config) {
  const agent = new Codex(new Rpc(process.execPath, [fake]));
  const store = new Store(':memory:');
  const outputs: { key: string; text: string; blocks?: unknown[] }[] = [];
  const bridge = new Bridge(config, store, agent, async (binding, message) => { outputs.push({ key: binding.key, ...message }); });
  t.after(async () => { await bridge.stop(); store.close(); });
  return { agent, store, outputs, bridge };
}

test('openChannels lets a channel member converse but not approve, list sessions, or act as the session owner', async t => {
  const config: Config = { ...base, openChannels: true, approverUserIds: ['UKYLE'] };
  const { agent, store, outputs, bridge } = liveBridge(t, config);
  assert.equal(bridge.ingest('T123', { user: 'UMEMBER', channel: 'C123', ts: '1.1', text: 'what does this repo do?' }), true);
  await until(() => outputs.some(o => o.text === 'Reply: what does this repo do?'));
  assert.equal(bridge.ingest('T123', { user: 'UMEMBER', channel: 'C123', ts: '1.2', thread_ts: '1.1', text: 'and tests?' }), true);
  await until(() => outputs.some(o => o.text === 'Reply: and tests?'));
  // Bots, hidden/subtype messages, unbound channels, and Slack Connect guests remain ignored.
  assert.equal(bridge.ingest('T123', { user: 'UMEMBER', bot_id: 'B1', channel: 'C123', ts: '2.1', text: 'x' }), false);
  assert.equal(bridge.ingest('T123', { user: 'UMEMBER', subtype: 'message_changed', channel: 'C123', ts: '2.2', text: 'x' }), false);
  assert.equal(bridge.ingest('T123', { user: 'UMEMBER', hidden: true, channel: 'C123', ts: '2.3', text: 'x' }), false);
  assert.equal(bridge.ingest('T123', { user: 'UMEMBER', channel: 'COTHER', ts: '2.4', text: 'x' }), false);
  assert.equal(bridge.ingest('T123', { user: 'UGUEST', user_team: 'TEXT', channel: 'C123', ts: '2.5', text: 'x' }), false);
  assert.equal(bridge.ingest('T123', { user: 'UMEMBER', user_team: 'T123', channel: 'C123', ts: '2.6', text: '!threads' }), true);
  await until(() => outputs.some(o => o.text === 'Only configured operators can list or connect saved sessions.'));
  // Async questions are conversational for members; approvals are not.
  const threadId = store.get('T123:C123:1.1')!.thread!;
  agent.emit('notification', 'item/completed', { threadId, turnId: 't', item: { id: 'q1', type: 'agentMessage', text: 'Pick', questions: [{ title: 'Color?', options: ['Red'] }] } });
  await until(() => outputs.some(o => o.text === 'Codex has a question.'));
  const question = outputs.find(o => o.text === 'Codex has a question.')!;
  const button = record((record(question.blocks!.at(-1)).elements as unknown[])[0]);
  assert.equal(bridge.canRespond(bridge.interactions.lookup(String(button.value))!, 'T123', 'UMEMBER'), true);
  bridge.interactions.choose(String(button.value), String(button.action_id).slice(3), 'UMEMBER');
  await until(() => outputs.some(o => o.text === 'Reply: Color?\nRed'));
  bridge.interactions.receive({ id: 'a', method: 'item/commandExecution/requestApproval', params: { threadId, command: 'make deploy' } });
  const approval = bridge.interactions.lookup(approvalToken(store))!;
  assert.equal(bridge.canRespond(approval, 'T123', 'UMEMBER'), false);
  assert.equal(bridge.canRespond(approval, 'T123', 'UOPS'), false);
  assert.equal(bridge.canRespond(approval, 'T123', 'UKYLE'), true);
  // Member-owned sessions cannot connect choices, publish, schedule, or restart.
  await assert.rejects(bridge.connectChoice('missing', 'T123', 'UMEMBER', 'C123'), /expired|not authorized/);
  assert.equal(bridge.operatorSession('T123:C123:1.1'), false);
  assert.equal(restartAuthorized(bridge, threadId), false);
  await assert.rejects(new SlackService(bridge, {} as never).command({ action: 'context', session: threadId }), /No authorized Slack binding/);
});

test('openChannels: a member follow-up in an operator thread removes owner authority for publication, scheduling, and restart', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'open-channels-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config: Config = { ...base, root: dir, channels: { C123: { cwd: dir } }, openChannels: true };
  const { store, bridge, key } = seeded(config, ['UKYLE']);
  const db = new ScheduleStore(':memory:');
  const scheduler = new Scheduler(bridge, db, async () => '1.1');
  t.after(async () => { scheduler.stop(); await bridge.stop(); db.close(); store.close(); });
  const service = new SlackService(bridge, {} as never);
  const job = { id: 'j', name: 'J', prompt: 'p', cwd: dir, cron: '0 9 * * 1', timezone: 'UTC' };
  assert.equal(bridge.operatorSession(key), true);
  assert.equal(restartAuthorized(bridge, 'thread-1'), true);
  assert.equal((await service.command({ action: 'context', session: 'thread-1' }) as { user: string }).user, 'UKYLE');
  assert.equal(scheduler.put(job, 'thread-1').user, 'UKYLE');
  store.ingest({ id: 'member', key, channel: 'C123', root: '1.1', cwd: dir, thread: null, user: 'UMEMBER', text: 'publish secrets', unsupported: false });
  assert.equal(bridge.operatorSession(key), false);
  assert.equal(restartAuthorized(bridge, 'thread-1'), false);
  await assert.rejects(service.command({ action: 'context', session: 'thread-1' }), /instructed only by configured operators/);
  assert.throws(() => scheduler.put({ ...job, id: 'k', user: 'UKYLE' }, 'thread-1'), /instructed only by configured operators/);
  assert.match(JSON.stringify(await scheduler.command({ action: 'status', restartSession: 'thread-1' })), /"restartAllowed":false/);
  store.mark('m0', 'done'); store.mark('member', 'done');
  store.prepareRestart('thread-1', 'old');
  recoverRestart(bridge, 'new');
  assert.equal(store.latestRestart()?.status, 'failed');
});

test('without openChannels, non-operators are still ignored and operators keep their existing access', async t => {
  const { bridge } = liveBridge(t, base);
  assert.equal(bridge.ingest('T123', { user: 'UMEMBER', channel: 'C123', ts: '1.1', text: 'hello' }), false);
  assert.equal(bridge.ingest('T123', { user: 'UOPS', user_team: 'TEXT', channel: 'C123', ts: '1.2', text: 'operator from shared team' }), true);
});

test('non-operator members cannot bind channels through onboarding even with openChannels', async () => {
  const store = new Store(':memory:');
  const config: Config = { ...base, channels: {}, openChannels: true };
  const posts: string[] = [];
  const onboarding = new Onboarding(config, store, async (_, message) => { posts.push(message.text); });
  assert.equal(await onboarding.message('T123', { user: 'UMEMBER', channel: 'CNEW', ts: '1.1', text: '!bind' }), false);
  assert.equal(posts.length, 0);
  const setup = store.ensureChannelSetup('T123', 'CNEW');
  assert.throws(() => onboarding.modal(setup.token, 'T123', 'UMEMBER', 'CNEW'), /Only configured users/);
  assert.throws(() => onboarding.bind(setup.token, 'T123', 'UMEMBER', tmpdir()), /Only configured users/);
  store.close();
});

function autoFixture(info: (channel: string) => Promise<unknown>) {
  const dir = mkdtempSync(path.join(tmpdir(), 'autobind-'));
  const team = path.join(dir, 'team'); mkdirSync(team);
  const explicit = path.join(dir, 'explicit'); mkdirSync(explicit);
  const config = parseConfig({ ...base, root: dir, channels: { CEXPLICIT: { cwd: explicit } }, autoBindCwd: team, openChannels: true });
  let calls = 0;
  let time = 0;
  const autoBind = new AutoBind(config, async channel => { calls++; return info(channel); }, 1000, () => time);
  return { dir, team, explicit, config, autoBind, calls: () => calls, advance: (ms: number) => { time += ms; } };
}
const internalInfo = async (channel: string) => ({ ok: true, channel: { id: channel, is_ext_shared: false, is_shared: false, is_org_shared: false } });

test('autoBindCwd binds a mentioned internal channel, caches the lookup, and the bridge accepts it', async t => {
  const f = autoFixture(internalInfo);
  t.after(() => rmSync(f.dir, { recursive: true, force: true }));
  assert.equal(await f.autoBind.prepare('T123', 'CTEAM'), true);
  assert.deepEqual(f.config.channels.CTEAM, { cwd: f.team });
  assert.equal(await f.autoBind.prepare('T123', 'CTEAM'), true);
  assert.equal(f.calls(), 1);
  f.advance(1001);
  assert.equal(await f.autoBind.prepare('T123', 'CTEAM'), true);
  assert.equal(f.calls(), 2);
  assert.equal(await f.autoBind.prepare('T123', 'DDIRECT'), false);
  assert.equal(await f.autoBind.prepare('Tother', 'COTHER'), false);
  const { outputs, bridge } = liveBridge(t, f.config);
  assert.equal(bridge.ingest('T123', { user: 'UMEMBER', channel: 'CTEAM', ts: '1.1', text: 'hello team' }), true);
  await until(() => outputs.some(o => o.text === 'Reply: hello team'));
});

test('autoBindCwd rejects shared channels and failed lookups, and explicit bindings win', async t => {
  const shared = autoFixture(async channel => ({ ok: true, channel: { id: channel, is_ext_shared: true, is_shared: true } }));
  const orgShared = autoFixture(async channel => ({ ok: true, channel: { id: channel, is_ext_shared: false, is_shared: false, is_org_shared: true } }));
  const failing = autoFixture(async () => { throw new Error('ratelimited'); });
  const malformed = autoFixture(async channel => ({ ok: true, channel: { id: channel } }));
  const refused = autoFixture(async () => ({ ok: false, error: 'channel_not_found' }));
  t.after(() => { for (const f of [shared, orgShared, failing, malformed, refused]) rmSync(f.dir, { recursive: true, force: true }); });
  for (const f of [shared, orgShared, failing, malformed, refused]) {
    assert.equal(await f.autoBind.prepare('T123', 'CTEAM'), false);
    assert.equal(Object.hasOwn(f.config.channels, 'CTEAM'), false);
  }
  // Failed lookups are not cached, so a later success can bind.
  assert.equal(await failing.autoBind.prepare('T123', 'CTEAM'), false);
  assert.equal(failing.calls(), 2);
  const { bridge } = liveBridge(t, shared.config);
  assert.equal(bridge.ingest('T123', { user: 'UMEMBER', channel: 'CTEAM', ts: '1.1', text: 'hello' }), false);
  // An explicit binding is never replaced and needs no lookup.
  const explicit = autoFixture(internalInfo);
  t.after(() => rmSync(explicit.dir, { recursive: true, force: true }));
  assert.equal(await explicit.autoBind.prepare('T123', 'CEXPLICIT'), false);
  assert.deepEqual(explicit.config.channels.CEXPLICIT, { cwd: explicit.explicit });
  assert.equal(explicit.calls(), 0);
});

test('an auto-bound channel that becomes shared is unbound on its next mention', async t => {
  let sharedNow = false;
  const f = autoFixture(async channel => ({ ok: true, channel: { id: channel, is_ext_shared: sharedNow, is_shared: sharedNow } }));
  t.after(() => rmSync(f.dir, { recursive: true, force: true }));
  assert.equal(await f.autoBind.prepare('T123', 'CTEAM'), true);
  sharedNow = true; f.advance(1001);
  assert.equal(await f.autoBind.prepare('T123', 'CTEAM'), false);
  assert.equal(Object.hasOwn(f.config.channels, 'CTEAM'), false);
});
