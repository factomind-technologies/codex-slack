import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { Bridge } from '../src/bridge.ts';
import { Codex } from '../src/codex.ts';
import { Agent, AgentError } from '../src/agent.ts';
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
/** Prompt text without the bridge's verified-sender first line (added under openChannels). */
const strip = (text: string) => text.replace(/^\[Slack sender \(verified by bridge\): [^\n]*\n/, '');
const steered = (o: { text?: string }, text: string) => typeof o.text === 'string' && o.text.startsWith('Steered: ') && strip(o.text.slice(9)) === text;
const replied = (o: { text?: string }, text: string) => typeof o.text === 'string' && o.text.startsWith('Reply: ') && strip(o.text.slice(7)) === text;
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
  await until(() => outputs.some(o => replied(o, 'what does this repo do?')));
  assert.equal(bridge.ingest('T123', { user: 'UMEMBER', channel: 'C123', ts: '1.2', thread_ts: '1.1', text: 'and tests?' }), true);
  await until(() => outputs.some(o => replied(o, 'and tests?')));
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
  const asyncPending = bridge.interactions.lookup(String(button.value))!;
  assert.equal(bridge.canRespond(asyncPending, 'T123', 'UMEMBER'), true);
  assert.equal(bridge.canRespond(asyncPending, 'T123', 'UMEMBER', 'T123'), true);
  // Slack Connect guests cannot answer either; operators are unaffected by their home team.
  assert.equal(bridge.canRespond(asyncPending, 'T123', 'UGUEST', 'TEXT'), false);
  assert.equal(bridge.canRespond(asyncPending, 'T123', 'UKYLE', 'TEXT'), true);
  bridge.interactions.choose(String(button.value), String(button.action_id).slice(3), 'UMEMBER');
  await until(() => outputs.some(o => replied(o, 'Color?\nRed')));
  bridge.interactions.receive({ id: 'a', method: 'item/commandExecution/requestApproval', params: { threadId, command: 'make deploy' } });
  const approval = bridge.interactions.lookup(approvalToken(store))!;
  assert.equal(bridge.canRespond(approval, 'T123', 'UMEMBER'), false);
  assert.equal(bridge.canRespond(approval, 'T123', 'UOPS'), false);
  assert.equal(bridge.canRespond(approval, 'T123', 'UKYLE'), true);
  await assert.rejects(bridge.connectChoice('missing', 'T123', 'UMEMBER', 'C123'), /expired|not authorized/);
  await assert.rejects(new SlackService(bridge, {} as never).command({ action: 'context', session: threadId }), /No authorized Slack binding/);
});

test('openChannels refuses every mutating control-socket action, whatever session or user it claims', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'open-channels-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config: Config = { ...base, root: dir, channels: { C123: { cwd: dir } }, openChannels: true };
  const { store, bridge } = seeded(config, ['UKYLE']);
  const db = new ScheduleStore(':memory:');
  const scheduler = new Scheduler(bridge, db, async () => '1.1');
  t.after(async () => { scheduler.stop(); await bridge.stop(); db.close(); store.close(); });
  const calls: string[] = [];
  const service = new SlackService(bridge, { postMessage: async () => { calls.push('post'); return { ts: '2.2' }; } } as never);
  const job = { id: 'j', name: 'J', prompt: 'p', cwd: dir, cron: '0 9 * * 1', timezone: 'UTC', user: 'UKYLE',
    scheduledSandbox: 'danger-full-access', scheduledApprovalPolicy: 'never', condition: { executable: '/bin/true' } };
  // Even an operator-owned, operator-only session is no credential: the socket cannot tell agent from human.
  for (const action of ['put', 'run', 'resume', 'remove', 'pause', 'resolve']) {
    await assert.rejects(scheduler.command({ action, job, id: 'j', note: 'n', contextThread: 'thread-1' }), /disabled while openChannels/);
  }
  assert.equal(db.list().length, 0);
  for (const action of ['post-message', 'upload-file']) {
    await assert.rejects(service.command({ action, session: 'thread-1', destination: 'thread', id: 'op', text: 'hi', path: '/x.md' }), /disabled while openChannels/);
  }
  assert.deepEqual(calls, []);
  // Read-only actions remain available.
  assert.deepEqual(await scheduler.command({ action: 'list' }), []);
  assert.deepEqual(await scheduler.command({ action: 'history' }), []);
  assert.equal((await service.command({ action: 'context', session: 'thread-1' }) as { user: string }).user, 'UKYLE');
  // Restart is never authorized, before (advisory status) or after (no notice) the restart.
  assert.equal(restartAuthorized(bridge, 'thread-1'), false);
  assert.match(JSON.stringify(await scheduler.command({ action: 'status', restartSession: 'thread-1' })), /"restartAllowed":false/);
  store.mark('m0', 'done');
  store.prepareRestart('thread-1', 'old');
  recoverRestart(bridge, 'new');
  assert.equal(store.latestRestart()?.status, 'failed');
  assert.equal(store.pending().length, 0);
});

test('without openChannels the control socket keeps accepting operator schedule changes and restart checks', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'closed-channels-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config: Config = { ...base, root: dir, channels: { C123: { cwd: dir } } };
  const { store, bridge } = seeded(config, ['UKYLE']);
  const db = new ScheduleStore(':memory:');
  const scheduler = new Scheduler(bridge, db, async () => '1.1');
  t.after(async () => { scheduler.stop(); await bridge.stop(); db.close(); store.close(); });
  const saved = await scheduler.command({ action: 'put', job: { id: 'j', name: 'J', prompt: 'p', cwd: dir, cron: '0 9 * * 1', timezone: 'UTC' }, contextThread: 'thread-1' });
  assert.equal(record(saved).user, 'UKYLE');
  assert.equal(restartAuthorized(bridge, 'thread-1'), true);
  assert.match(JSON.stringify(await scheduler.command({ action: 'status', restartSession: 'thread-1' })), /"restartAllowed":true/);
});

test('openChannels: a member reply never steers an active turn; it is queued until the turn completes', async t => {
  const config: Config = { ...base, openChannels: true };
  const { agent, store, outputs, bridge } = liveBridge(t, config);
  bridge.ingest('T123', { user: 'UKYLE', channel: 'C123', ts: '1.1', text: 'hold' });
  await until(() => outputs.some(o => o.text === 'Session started in ' + tmpdir()));
  const threadId = store.get('T123:C123:1.1')!.thread!;
  await until(() => agent.active.has(threadId));
  bridge.ingest('T123', { user: 'UMEMBER', channel: 'C123', ts: '1.2', thread_ts: '1.1', text: 'member follow-up' });
  await until(() => outputs.some(o => o.text === 'Queued until the current Codex turn finishes.'));
  assert.equal(outputs.some(o => o.text.startsWith('Steered: member follow-up')), false);
  assert.equal(store.inboxStatus('T123:C123:1.2'), 'pending');
  // Operators can still steer and stop while the member message waits.
  bridge.ingest('T123', { user: 'UKYLE', channel: 'C123', ts: '1.3', thread_ts: '1.1', text: 'operator steer' });
  await until(() => outputs.some(o => steered(o, 'operator steer')));
  bridge.ingest('T123', { user: 'UKYLE', channel: 'C123', ts: '1.4', thread_ts: '1.1', text: '!stop' });
  await until(() => outputs.some(o => replied(o, 'member follow-up')));
  assert.equal(outputs.some(o => o.text.startsWith('Steered: member follow-up')), false);
  assert.equal(store.inboxStatus('T123:C123:1.2'), 'done');
});

test('without openChannels an operator follow-up still steers the active turn', async t => {
  const { agent, store, outputs, bridge } = liveBridge(t, { ...base, allowedUserIds: ['UKYLE', 'UOPS'] });
  bridge.ingest('T123', { user: 'UKYLE', channel: 'C123', ts: '1.1', text: 'hold' });
  await until(() => !!store.get('T123:C123:1.1')?.thread && agent.active.has(store.get('T123:C123:1.1')!.thread!));
  bridge.ingest('T123', { user: 'UOPS', channel: 'C123', ts: '1.2', thread_ts: '1.1', text: 'ops steer' });
  await until(() => outputs.some(o => steered(o, 'ops steer')));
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
  const store = new Store(':memory:');
  const autoBind = new AutoBind(config, store, async channel => { calls++; return info(channel); }, 1000, () => time);
  return { dir, team, explicit, config, store, autoBind, calls: () => calls, advance: (ms: number) => { time += ms; } };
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
  await until(() => outputs.some(o => replied(o, 'hello team')));
});

test('autoBindCwd rejects shared channels and failed lookups, and explicit bindings win', async t => {
  const shared = autoFixture(async channel => ({ ok: true, channel: { id: channel, is_ext_shared: true, is_shared: true } }));
  const orgShared = autoFixture(async channel => ({ ok: true, channel: { id: channel, is_ext_shared: false, is_shared: false, is_org_shared: true } }));
  const failing = autoFixture(async () => { throw new Error('ratelimited'); });
  const malformed = autoFixture(async channel => ({ ok: true, channel: { id: channel } }));
  const refused = autoFixture(async () => ({ ok: false, error: 'channel_not_found' }));
  const thrownMissing = autoFixture(async () => { throw Object.assign(new Error('An API error occurred'), { data: { ok: false, error: 'channel_not_found' } }); });
  const archived = autoFixture(async channel => ({ ok: true, channel: { id: channel, is_ext_shared: false, is_shared: false, is_archived: true } }));
  t.after(() => { for (const f of [shared, orgShared, failing, malformed, refused, thrownMissing, archived]) rmSync(f.dir, { recursive: true, force: true }); });
  for (const f of [shared, orgShared, failing, malformed, refused, thrownMissing, archived]) {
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

test('a transient lookup failure keeps an existing auto-binding; definite answers unbind', async t => {
  let mode: 'ok' | 'ratelimited' | 'missing' = 'ok';
  const f = autoFixture(async channel => {
    if (mode === 'ratelimited') throw Object.assign(new Error('rate limited'), { data: { ok: false, error: 'ratelimited' } });
    if (mode === 'missing') throw Object.assign(new Error('An API error occurred'), { data: { ok: false, error: 'channel_not_found' } });
    return internalInfo(channel);
  });
  t.after(() => rmSync(f.dir, { recursive: true, force: true }));
  assert.equal(await f.autoBind.prepare('T123', 'CTEAM'), true);
  mode = 'ratelimited'; f.advance(1001);
  assert.equal(await f.autoBind.prepare('T123', 'CTEAM'), true);
  assert.deepEqual(f.config.channels.CTEAM, { cwd: f.team });
  // ...but a transient failure never creates a new binding.
  assert.equal(await f.autoBind.prepare('T123', 'CNEW'), false);
  assert.equal(Object.hasOwn(f.config.channels, 'CNEW'), false);
  mode = 'missing';
  assert.equal(await f.autoBind.prepare('T123', 'CTEAM'), false);
  assert.equal(Object.hasOwn(f.config.channels, 'CTEAM'), false);
});

test('auto-bind never takes over a channel with a saved binding or override, even one that failed to restore', async t => {
  const f = autoFixture(internalInfo);
  t.after(() => { f.store.close(); rmSync(f.dir, { recursive: true, force: true }); });
  const setup = f.store.ensureChannelSetup('T123', 'CSAVED');
  f.store.bindDirectory(setup.token, path.join(f.dir, 'explicit'));
  assert.equal(Object.hasOwn(f.config.channels, 'CSAVED'), false);
  assert.equal(await f.autoBind.prepare('T123', 'CSAVED'), false);
  assert.equal(Object.hasOwn(f.config.channels, 'CSAVED'), false);
  assert.equal(f.calls(), 0);
  // A pending, never-completed setup prompt is not a binding and does not block auto-bind.
  f.store.ensureChannelSetup('T123', 'CPROMPTED');
  assert.equal(await f.autoBind.prepare('T123', 'CPROMPTED'), true);
});

/** Acknowledges turn/start immediately but leaves turn/started to the test, like Codex's notification lag. */
class LaggingAgent extends Agent {
  readonly name = 'Codex';
  readonly active = new Map<string, string>();
  readonly capabilities = { threadDiscovery: false, interactiveRequests: false };
  inputs: string[] = [];
  async start() {} async check() {} close() {}
  async create() { return 'thread-lag'; }
  async resume() {}
  async read(thread: string) { return { id: thread, cwd: tmpdir() }; }
  async list() { return { threads: [], more: false }; }
  async input(_thread: string, _cwd: string, text: string) { this.inputs.push(text); }
  async interrupt() { return false; }
  async status() { return 'idle'; }
  respond() {} reject() {}
  complete() { this.emit('notification', 'turn/completed', { threadId: 'thread-lag', turn: { id: 't', status: 'completed' } }); }
}
function laggingBridge(t: TestContext, post: (text: string) => Promise<void> = async () => {}) {
  const agent = new LaggingAgent();
  const store = new Store(':memory:');
  const outputs: string[] = [];
  const bridge = new Bridge({ ...base, openChannels: true }, store, agent, async (_, message) => { await post(message.text); outputs.push(message.text); });
  t.after(async () => { await bridge.stop(); store.close(); });
  return { agent, store, outputs, bridge };
}

test('openChannels holds a member reply between turn/start acknowledgement and turn/started', async t => {
  const { agent, store, outputs, bridge } = laggingBridge(t);
  bridge.ingest('T123', { user: 'UKYLE', channel: 'C123', ts: '1.1', text: 'operator task' });
  bridge.ingest('T123', { user: 'UMEMBER', channel: 'C123', ts: '1.2', thread_ts: '1.1', text: 'member reply' });
  await until(() => outputs.includes('Queued until the current Codex turn finishes.'));
  assert.equal(agent.active.size, 0);
  assert.deepEqual(agent.inputs.map(strip), ['operator task']);
  assert.equal(store.inboxStatus('T123:C123:1.2'), 'pending');
  agent.complete();
  await until(() => agent.inputs.length === 2);
  assert.equal(strip(agent.inputs[1]!), 'member reply');
  await until(() => store.inboxStatus('T123:C123:1.2') === 'done');
});

test('a turn completing while the queued notice is being posted still wakes the held message', async t => {
  let open!: () => void;
  const gate = new Promise<void>(resolve => { open = resolve; });
  let blocked = false;
  const { agent, store, bridge } = laggingBridge(t, async text => {
    if (text.startsWith('Queued')) { blocked = true; await gate; }
  });
  bridge.ingest('T123', { user: 'UKYLE', channel: 'C123', ts: '1.1', text: 'operator task' });
  await until(() => agent.inputs.length === 1 && store.inboxStatus('T123:C123:1.1') === 'done');
  bridge.ingest('T123', { user: 'UMEMBER', channel: 'C123', ts: '1.2', thread_ts: '1.1', text: 'member reply' });
  await until(() => blocked);
  agent.complete(); // release() runs while the held message is still scheduled
  await sleep(20);
  open();
  await until(() => agent.inputs.length === 2);
  assert.equal(strip(agent.inputs[1]!), 'member reply');
  await until(() => store.inboxStatus('T123:C123:1.2') === 'done');
});

test('a failed turn start does not hold later member replies', async t => {
  const { agent, store, bridge } = laggingBridge(t);
  const original = agent.input.bind(agent);
  let fail = true;
  agent.input = async (thread: string, cwd: string, text: string) => {
    if (fail) { fail = false; throw new AgentError('rejected'); }
    return original(thread, cwd, text);
  };
  bridge.ingest('T123', { user: 'UKYLE', channel: 'C123', ts: '1.1', text: 'operator task' });
  await until(() => store.inboxStatus('T123:C123:1.1') === 'failed');
  bridge.ingest('T123', { user: 'UMEMBER', channel: 'C123', ts: '1.2', thread_ts: '1.1', text: 'member reply' });
  await until(() => agent.inputs.map(strip).includes('member reply'));
});

test('allowBots is validated, requires openChannels, and is absent when unset', () => {
  assert.equal('allowBots' in parseConfig({ ...base, openChannels: true }), false);
  assert.equal('allowBots' in parseConfig({ ...base, openChannels: true, allowBots: false }), false);
  assert.equal(parseConfig({ ...base, openChannels: true, allowBots: true }).allowBots, true);
  assert.deepEqual(parseConfig({ ...base, openChannels: true, allowBots: ['B1', 'UBOT'] }).allowBots, ['B1', 'UBOT']);
  assert.throws(() => parseConfig({ ...base, allowBots: true }), /requires openChannels/);
  assert.throws(() => parseConfig({ ...base, openChannels: true, allowBots: [] }), /allowBots/);
  assert.throws(() => parseConfig({ ...base, openChannels: true, allowBots: ['bot'] }), /allowBots/);
});

test('allowBots: other bots converse as non-operators; own messages, guests and unlisted bots are ignored', async t => {
  const store = new Store(':memory:');
  const bridge = new Bridge({ ...base, openChannels: true, allowBots: true }, store, new Codex(new FakeRpc()), async () => {});
  t.after(() => bridge.stop());
  bridge.self = { userId: 'USELF', botId: 'BSELF' };
  assert.equal(bridge.ingest('T123', { user: 'UBOT', bot_id: 'B1', team: 'T123', bot_profile: {}, channel: 'C123', ts: '1.1', text: '<@USELF> status?' }), true);
  assert.equal(bridge.ingest('T123', { subtype: 'bot_message', bot_id: 'B2', team: 'T123', channel: 'C123', ts: '1.2', text: '<@USELF> legacy' }), true);
  assert.equal(store.pending().find(m => m.text === '<@USELF> legacy')?.user, 'B2');
  assert.equal(bridge.ingest('T123', { user: 'USELF', bot_id: 'BSELF', team: 'T123', channel: 'C123', ts: '1.3', text: '<@USELF> me' }), false);
  assert.equal(bridge.ingest('T123', { user: 'UOTHER', bot_id: 'BSELF', team: 'T123', channel: 'C123', ts: '1.4', text: '<@USELF> me' }), false);
  assert.equal(bridge.ingest('T123', { user: 'UBOT', bot_id: 'B1', team: 'TGUEST', channel: 'C123', ts: '1.5', text: '<@USELF> x' }), false);
  assert.equal(bridge.ingest('T123', { user: 'UBOT', bot_id: 'B1', team: 'T123', subtype: 'message_changed', channel: 'C123', ts: '1.6', text: 'x' }), false);
  assert.equal(approver({ ...base, openChannels: true, allowBots: true }, 'T123', 'B2', 'C123'), false);

  const listed = new Bridge({ ...base, openChannels: true, allowBots: ['B1'] }, new Store(':memory:'), new Codex(new FakeRpc()), async () => {});
  t.after(() => listed.stop());
  assert.equal(listed.ingest('T123', { user: 'UBOT', bot_id: 'B1', team: 'T123', channel: 'C123', ts: '2.1', text: 'ok' }), true);
  assert.equal(listed.ingest('T123', { user: 'UBOT2', bot_id: 'B9', team: 'T123', channel: 'C123', ts: '2.2', text: 'no' }), false);

  const closed = new Bridge({ ...base, openChannels: true }, new Store(':memory:'), new Codex(new FakeRpc()), async () => {});
  t.after(() => closed.stop());
  assert.equal(closed.ingest('T123', { user: 'UBOT', bot_id: 'B1', team: 'T123', channel: 'C123', ts: '3.1', text: 'x' }), false);
});

test('allowBots stops a bot ping-pong after the streak limit until a human replies', async t => {
  const store = new Store(':memory:');
  const bridge = new Bridge({ ...base, openChannels: true, allowBots: true }, store, new Codex(new FakeRpc()), async () => {});
  t.after(() => bridge.stop());
  const bot = (n: number) => bridge.ingest('T123', { user: 'UBOT', bot_id: 'B1', team: 'T123', channel: 'C123', ts: `1.${n + 100}`, thread_ts: '1.1', text: `ping ${n}` });
  for (let i = 0; i < Bridge.botStreakLimit; i++) assert.equal(bot(i), true);
  assert.equal(bot(50), false);
  assert.equal(bridge.ingest('T123', { user: 'UMEMBER', channel: 'C123', ts: '1.900', thread_ts: '1.1', text: 'go on' }), true);
  assert.equal(bot(60), true);
});

test('openChannels prefixes each prompt with the bridge-verified sender and role', async t => {
  const config: Config = { ...base, openChannels: true, approverUserIds: ['UKYLE'], allowBots: true };
  const { outputs, bridge } = liveBridge(t, config);
  bridge.self = { userId: 'USELF', botId: 'BSELF' };
  const header = (text: string) => outputs.find(o => o.text.startsWith('Reply: ') && o.text.endsWith(`\n${text}`))?.text.slice(7).split('\n')[0];
  const cases: [Record<string, unknown>, string, string][] = [
    [{ user: 'UKYLE' }, 'a', '<@UKYLE> — approver'],
    [{ user: 'UOPS' }, 'b', '<@UOPS> — operator'],
    [{ user: 'UMEMBER' }, 'c', '<@UMEMBER> — member (not an operator)'],
    [{ user: 'UBOT', bot_id: 'B1', team: 'T123' }, 'd', '<@UBOT> — bot (another Slack app; not a person)'],
  ];
  for (const [i, [who, text, role]] of cases.entries()) {
    assert.equal(bridge.ingest('T123', { ...who, channel: 'C123', ts: `${i + 1}.1`, text }), true);
    await until(() => header(text) !== undefined);
    assert.equal(header(text), `[Slack sender (verified by bridge): ${role}]`);
  }
});

test('allowBots never lets a bot event act as an operator, requires a same-team signal, and rate-limits new bot threads', async t => {
  const store = new Store(':memory:');
  const bridge = new Bridge({ ...base, openChannels: true, allowBots: true }, store, new Codex(new FakeRpc()), async () => {});
  t.after(() => bridge.stop());
  // An app posting with an operator's user token.
  assert.equal(bridge.ingest('T123', { user: 'UKYLE', bot_id: 'B1', team: 'T123', channel: 'C123', ts: '1.1', text: 'steer' }), false);
  // Legacy integration without any team field, and one from another workspace via bot_profile.
  assert.equal(bridge.ingest('T123', { subtype: 'bot_message', bot_id: 'B2', channel: 'C123', ts: '1.2', text: 'x' }), false);
  assert.equal(bridge.ingest('T123', { user: 'UBOT', bot_id: 'B3', bot_profile: { team_id: 'TOTHER' }, channel: 'C123', ts: '1.3', text: 'x' }), false);
  assert.equal(bridge.ingest('T123', { user: 'UBOT', bot_id: 'B3', bot_profile: { team_id: 'T123' }, channel: 'C123', ts: '1.4', text: 'x' }), true);
  for (let i = 1; i < Bridge.botStartsPerHour; i++) assert.equal(bridge.ingest('T123', { user: 'UBOT', bot_id: 'B3', team: 'T123', channel: 'C123', ts: `2.${i}`, text: 'new' }), true);
  assert.equal(bridge.ingest('T123', { user: 'UBOT', bot_id: 'B3', team: 'T123', channel: 'C123', ts: '3.1', text: 'one too many' }), false);
  // A duplicate delivery does not consume the per-thread streak.
  assert.equal(bridge.ingest('T123', { user: 'UBOT', bot_id: 'B3', team: 'T123', channel: 'C123', ts: '1.5', thread_ts: '1.4', text: 'r' }), true);
  assert.equal(bridge.ingest('T123', { user: 'UBOT', bot_id: 'B3', team: 'T123', channel: 'C123', ts: '1.5', thread_ts: '1.4', text: 'r' }), false);
});

test('dmCwd: operators can DM the bot; members, bots and other D channels without dmCwd cannot', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dm-cwd-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.throws(() => parseConfig({ ...base, dmCwd: '' }), /dmCwd/);
  assert.equal('dmCwd' in parseConfig(base), false);
  const config: Config = { ...parseConfig({ ...base, root: tmpdir(), dmCwd: dir }), openChannels: true, allowBots: true };
  assert.equal(conversational(config, 'T123', 'UKYLE', 'D123'), true);
  assert.equal(conversational(config, 'T123', 'UMEMBER', 'D123'), false);
  assert.equal(approver({ ...config, approverUserIds: ['UKYLE'] }, 'T123', 'UKYLE', 'D123'), true);
  assert.equal(conversational({ ...config, dmCwd: undefined }, 'T123', 'UKYLE', 'D123'), false);
  const store = new Store(':memory:');
  const bridge = new Bridge(config, store, new Codex(new FakeRpc()), async () => {});
  t.after(() => bridge.stop());
  assert.equal(bridge.ingest('T123', { user: 'UMEMBER', channel: 'D123', channel_type: 'im', ts: '1.1', text: 'hi' }), false);
  assert.equal(bridge.ingest('T123', { user: 'UBOT', bot_id: 'B1', team: 'T123', channel: 'D123', ts: '1.2', text: 'hi' }), false);
  assert.equal(bridge.ingest('T123', { user: 'UKYLE', channel: 'D123', channel_type: 'im', ts: '1.3', text: 'hi' }), true);
  const message = store.pending().find(m => m.channel === 'D123')!;
  assert.equal(message.cwd, realpathSync(dir));
  assert.equal(bridge.enabled({ key: 'T123:D123:1.3', channel: 'D123', root: '1.3', cwd: realpathSync(dir), thread: null }), true);
});

test('an approver reaction on the app\'s own message reaches that session as a bridge-verified line', t => {
  const config: Config = { ...base, openChannels: true, approverUserIds: ['UKYLE'] };
  const { store, bridge } = seeded(config);
  t.after(() => bridge.stop());
  bridge.self = { userId: 'USELF', botId: 'BSELF' };
  const asked = { ts: '1.5', thread_ts: '1.1', user: 'USELF', text: 'mmm 1328 PR 머지할까요?\nhttps://github.com/o/mmm/pull/1328' };
  const react = (user: string, reaction: string, extra: Record<string, unknown> = {}) =>
    ({ user, reaction, item_user: 'USELF', item: { type: 'message', channel: 'C123', ts: '1.5' }, ...extra });
  const queued = () => store.pending().filter(m => m.id.includes(':reaction:'));
  // Members, operators that are not approvers, other emoji, other authors and unknown threads are ignored.
  assert.equal(bridge.ingestReaction('T123', react('UMEMBER', 'white_check_mark'), asked), false);
  assert.equal(bridge.ingestReaction('T123', react('UOPS', 'white_check_mark'), asked), false);
  assert.equal(bridge.ingestReaction('T123', react('UKYLE', 'eyes'), asked), false);
  assert.equal(bridge.ingestReaction('T123', react('UKYLE', 'white_check_mark', { item_user: 'UOTHER' }), { ...asked, user: 'UOTHER' }), false);
  assert.equal(bridge.ingestReaction('T123', react('UKYLE', 'white_check_mark'), { ...asked, user: 'UOTHER' }), false);
  assert.equal(bridge.ingestReaction('T123', react('UKYLE', 'white_check_mark'), { ...asked, ts: '1.6' }), false);
  assert.equal(bridge.ingestReaction('T123', react('UKYLE', 'white_check_mark'), { ...asked, thread_ts: '9.9' }), false);
  assert.equal(bridge.ingestReaction('TOTHER', react('UKYLE', 'white_check_mark'), asked), false);
  assert.equal(bridge.ingestReaction('T123', react('UKYLE', 'white_check_mark'), asked), true);
  // Slack may redeliver the event; the same reaction is queued once. Skin tones count as the base emoji.
  assert.equal(bridge.ingestReaction('T123', react('UKYLE', 'white_check_mark'), asked), false);
  assert.equal(bridge.ingestReaction('T123', react('UKYLE', '+1::skin-tone-3'), asked), true);
  const [first, second] = queued();
  assert.equal(first!.key, 'T123:C123:1.1');
  assert.equal(first!.user, 'UKYLE');
  assert.equal(first!.text, '[Slack reaction (verified by bridge): <@UKYLE> reacted :white_check_mark: = approve to your message '
    + '(channel C123, message ts 1.5, thread ts 1.1)]\n> mmm 1328 PR 머지할까요?\n> https://github.com/o/mmm/pull/1328');
  assert.match(second!.text, /reacted :\+1: = approve/);
  assert.equal(bridge.ingestReaction('T123', react('UKYLE', 'x'), asked), true);
  assert.match(queued().at(-1)!.text, /reacted :x: = decline/);
  // Without approverUserIds there is no single approver, so reactions are not approvals.
  const open = seeded({ ...base, openChannels: true });
  t.after(() => open.bridge.stop());
  open.bridge.self = { userId: 'USELF' };
  assert.equal(open.bridge.ingestReaction('T123', react('UKYLE', 'white_check_mark'), asked), false);
});

test('agentControl opts specific control-socket actions back in under openChannels; restart stays refused', async t => {
  assert.throws(() => parseConfig({ ...base, agentControl: ['publish'] }), /requires openChannels/);
  assert.throws(() => parseConfig({ ...base, openChannels: true, agentControl: [] }), /agentControl/);
  assert.throws(() => parseConfig({ ...base, openChannels: true, agentControl: ['restart'] }), /agentControl/);
  assert.deepEqual(parseConfig({ ...base, openChannels: true, agentControl: ['publish', 'publish'] }).agentControl, ['publish']);
  assert.equal('agentControl' in parseConfig({ ...base, openChannels: true }), false);
  const dir = mkdtempSync(path.join(tmpdir(), 'agent-control-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const refused = /disabled while openChannels/;
  for (const agentControl of [['publish'], ['schedule']] as ('publish' | 'schedule')[][]) {
    const config: Config = { ...base, root: dir, channels: { C123: { cwd: dir } }, openChannels: true, agentControl };
    const { store, bridge } = seeded(config, ['UKYLE']);
    const db = new ScheduleStore(':memory:');
    const scheduler = new Scheduler(bridge, db, async () => '1.1');
    const service = new SlackService(bridge, { postMessage: async () => ({ ts: '2.2' }) } as never);
    const job = { id: 'j', name: 'J', prompt: 'p', cwd: dir, cron: '0 9 * * 1', timezone: 'UTC', user: 'UKYLE' };
    const outcome = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch (e) { return String((e as Error).message); } };
    const put = await outcome(scheduler.command({ action: 'put', job, contextThread: 'thread-1' }));
    const post = await outcome(service.command({ action: 'post-message', session: 'thread-1', destination: 'thread', id: 'op', text: 'hi' }));
    if (agentControl[0] === 'publish') { assert.match(put, refused); assert.doesNotMatch(post, refused); }
    else { assert.doesNotMatch(put, refused); assert.match(post, refused); }
    assert.equal(restartAuthorized(bridge, 'thread-1'), false);
    scheduler.stop(); await bridge.stop(); db.close(); store.close();
  }
});

test('receipt targets each accepted message once even when Slack fails', async () => {
  const { bridge, store } = seeded(base);
  await bridge.stop();
  const receipts: unknown[] = [];
  bridge.addReceipt = async args => {
    receipts.push(args);
    throw { data: { error: 'missing_scope' } };
  };
  const event = { channel: 'C123', user: 'UKYLE', ts: '2.1', text: 'hello' };
  assert.equal(bridge.ingest('T123', { ...event, user: 'UGUEST' }), false);
  assert.equal(bridge.ingest('T123', event), true);
  assert.equal(bridge.ingest('T123', event), false);
  assert.equal(bridge.ingest('T123', { ...event, ts: '2.2', thread_ts: '2.1' }), true);
  assert.deepEqual(receipts, [
    { channel: 'C123', timestamp: '2.1', name: 'eyes' },
    { channel: 'C123', timestamp: '2.2', name: 'eyes' },
  ]);
  store.close();
});
