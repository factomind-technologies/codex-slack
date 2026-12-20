import { AttachmentError, type Attachment, type LocalAttachment } from './attachments.ts';
import type { Config } from './config.ts';
import { allowedDirectory, approver, authorized, botSender, channelCwd, conversational, operator, record } from './config.ts';
import { Agent, AgentError } from './agent.ts';
import { turnError } from './turn-error.ts';
import { Interactions, type Pending } from './interactions.ts';
import { chunks, textMessage, type Message } from './messages.ts';
import type { ServerRequest } from './rpc.ts';
import { Store, type AgentDispatch, type Binding, type Incoming } from './store.ts';
import { ThreadStatus } from './thread-status.ts';
import type { KnownBlock } from '@slack/types';

export class ThreadCommandError extends Error {}

export class Bridge {
  readonly interactions: Interactions;
  addReceipt?: (args: { channel: string; timestamp: string; name: 'eyes' }) => Promise<unknown>;
  interfaceHint?: (session: string) => string;
  scheduledEvents?: {
    notification(method: string, params: Record<string, unknown>): Promise<boolean>;
    request(request: ServerRequest): Promise<boolean>;
  };
  private events = new Map<string, Promise<void>>();
  private event(thread: string, action: () => Promise<void>): void {
    const pending = (this.events.get(thread) ?? Promise.resolve()).then(action)
      .catch(() => console.error(`Could not process a ${this.agent.name} event`));
    this.events.set(thread, pending);
    void pending.finally(() => { if (this.events.get(thread) === pending) this.events.delete(thread); });
  }
  private queues = new Map<string, Promise<void>>();
  /** Non-operator messages held until the active turn of their agent thread completes (openChannels only). */
  private deferred = new Map<string, Set<string>>();
  /** Threads with a turn dispatched by this bridge; set before turn/started arrives, cleared on completion. */
  private busy = new Set<string>();
  private botStreak = new Map<string, number>();
  private botMessages = new Set<string>();
  private botStarts = new Map<string, number[]>();
  static readonly botStartsPerHour = 20;
  static readonly botStreakLimit = 10;
  /** This app's own bot identity; its own messages are never ingested. Set by main after auth. */
  self: { userId?: string; botId?: string } = {};
  private scheduled = new Set<string>();
  private outputRunning = false;
  private stopped = false;
  private running = new Set<string>();
  private isolatedThreads = new Set<string>();
  private status: ThreadStatus;
  constructor(readonly config: Config, readonly store: Store, readonly agent: Agent,
    private post: (binding: Binding, message: Message) => Promise<void>,
    setStatus: (binding: Binding, status: string) => Promise<void> = async () => {},
    private prepareAttachments: (files: Attachment[]) => Promise<LocalAttachment[]> = async () => {
      throw new AttachmentError('Attachment downloads are not configured. Restart the updated bridge and resend.');
    }, private isolatedAgent?: Agent) {
    this.status = new ThreadStatus(setStatus);
    this.interactions = new Interactions(agent, store, (binding, text, user, id) => {
      if (!this.enabled(binding) || !conversational(this.config, binding.key.split(':')[0], user, binding.channel)) throw new Error('Question binding is disabled or user is unauthorized.');
      this.store.ingest({ ...binding, id: id + ':answer', user, text, unsupported: false });
      this.drain();
    }, (pending, user) => this.canRespond(pending, pending.binding.key.split(':')[0], user));
    agent.on('notification', (method: string, params: Record<string, unknown>) => {
      if (this.scheduledEvents) {
        this.event(String(params.threadId ?? ''), async () => {
          if (!await this.scheduledEvents!.notification(method, params)) this.notification(method, params);
        });
      } else {
        try { this.notification(method, params); }
        catch { console.error(`Could not record a ${this.agent.name} notification`); }
      }
    });
    agent.on('request', (request: ServerRequest) => {
      const receive = async () => {
        try {
          if (await this.scheduledEvents?.request(request)) return;
          const binding = this.store.byThread(String(record(request.params).threadId ?? ''));
          if (binding && !this.enabled(binding)) { agent.reject(request.id, 'Channel binding is disabled'); return; }
          this.interactions.receive(request);
        }
        catch {
          agent.reject(request.id, 'Bridge could not display the request');
          console.error(`Could not display a ${agent.name} request`);
        }
        await this.flush();
      };
      if (this.scheduledEvents) this.event(String(request.params.threadId ?? ''), receive);
      else void receive();
    });
    // Registered separately so scheduler-consumed notifications still release deferred messages.
    agent.on('notification', (method: string, params: Record<string, unknown>) => {
      if (method !== 'turn/completed') return;
      const thread = String(params.threadId ?? '');
      this.busy.delete(thread); this.release(thread);
    });
    agent.on('disconnect', () => {
      this.busy.clear();
      for (const thread of [...this.deferred.keys()]) this.release(thread);
      this.interactions.clear();
      for (const thread of this.running) {
        if (this.isolatedThreads.has(thread)) continue;
        const binding = this.store.byThread(thread);
        if (binding) {
          this.status.set(binding, false);
          if (!this.stopped) this.say(binding.key, `The ${agent.name} connection ended during work. Your session is saved; send !status before continuing. Work was not automatically restarted.`);
        }
        this.running.delete(thread);
      }
      void this.flush();
      // Session IDs remain durable; next input resumes via the public protocol.
    });
    if (isolatedAgent && isolatedAgent !== agent) {
      isolatedAgent.on('notification', (method: string, params: Record<string, unknown>) => {
        try { this.notification(method, params); }
        catch { console.error(`Could not record an isolated ${isolatedAgent.name} notification`); }
      });
      isolatedAgent.on('request', (request: ServerRequest) => {
        isolatedAgent.reject(request.id, 'Automatic triage does not accept interactive requests');
      });
      isolatedAgent.on('disconnect', () => {
        for (const thread of this.running) {
          if (!this.isolatedThreads.has(thread)) continue;
          const binding = this.store.byThread(thread);
          if (binding) {
            this.status.set(binding, false);
            if (!this.stopped) this.say(binding.key, `The isolated ${isolatedAgent.name} connection ended during automatic triage. Work was not automatically restarted.`);
          }
          this.running.delete(thread); this.isolatedThreads.delete(thread);
        }
        void this.flush();
      });
    }
  }
  get activeSize(): number { return this.agent.active.size + (this.isolatedAgent?.active.size ?? 0); }
  start(): void { this.store.recover(this.agent.name); this.drain(); void this.flush(); }
  /** Drain a newly queued local follow-up without replaying crash recovery. */
  wake(): void { this.drain(); }
  enabled(binding: Binding): boolean {
    if (this.store.disabled(binding.key) || binding.key.split(':')[0] !== this.config.teamId || !channelCwd(this.config, binding.channel)) return false;
    try { allowedDirectory(this.config.root, binding.cwd); }
    catch { return false; }
    return true;
  }
  /** Async questions are conversation; every agent server request (approvals, permissions, MCP, user input) needs an approver.
   * userTeam is the clicking user's home workspace; Slack Connect guests are excluded like on ingest. */
  canRespond(pending: Pending, team: unknown, user: unknown, userTeam?: unknown): boolean {
    if (!this.enabled(pending.binding) || team !== pending.binding.key.split(':')[0]) return false;
    if (userTeam !== undefined && userTeam !== team && !operator(this.config, team, user)) return false;
    return pending.asyncId && !pending.request
      ? conversational(this.config, team, user, pending.binding.channel)
      : approver(this.config, team, user, pending.binding.channel);
  }
  async disableChannels(channels: string[]): Promise<void> {
    for (const thread of this.running) {
      const binding = this.store.byThread(thread);
      if (!binding || !channels.includes(binding.channel)) continue;
      this.status.set(binding, false);
      this.interactions.clear(thread);
      try { await (this.isolatedThreads.has(thread) ? this.isolatedAgent ?? this.agent : this.agent).interrupt(thread); }
      catch { console.error('Could not confirm interruption of disabled channel work.'); }
    }
  }
  async stop(): Promise<void> {
    this.stopped = true;
    await this.status.clear();
    this.agent.close();
    if (this.isolatedAgent && this.isolatedAgent !== this.agent) this.isolatedAgent.close();
    await Promise.allSettled([...this.queues.values(), ...this.events.values()]);
  }
  ingest(team: unknown, value: unknown): boolean {
    return this.ingestWithDispatch(team, value);
  }
  /** Queue a bridge-owned synthetic event with enforced agent-session settings. */
  ingestSystem(team: unknown, value: unknown, agentDispatch: AgentDispatch): boolean {
    return this.ingestWithDispatch(team, value, agentDispatch);
  }
  private ingestWithDispatch(team: unknown, value: unknown, agentDispatch?: AgentDispatch): boolean {
    const event = record(value);
    const fromBot = Boolean(event.bot_id || event.bot_profile || event.subtype === 'bot_message');
    const user = fromBot ? botSender(this.config, event, this.self) : event.user;
    if (!user || !conversational(this.config, team, user, event.channel) || event.hidden) return false;
    // Shared-channel guests carry their home workspace; only operators bypass this check.
    const senderTeam = event.user_team ?? event.team;
    if (senderTeam !== undefined && senderTeam !== team && !operator(this.config, team, user)) return false;
    // Bots need a positive same-workspace signal (legacy integrations may omit team fields).
    if (fromBot && (record(event.bot_profile).team_id ?? event.team ?? event.user_team) !== team) return false;
    if (event.subtype && event.subtype !== 'file_share' && !(fromBot && event.subtype === 'bot_message')) return false;
    if (typeof event.ts !== 'string' || !/^\d+\.\d+$/.test(event.ts)) return false;
    const channel = String(event.channel);
    const root = typeof event.thread_ts === 'string' ? event.thread_ts : event.ts;
    if (!/^\d+\.\d+$/.test(root)) return false;
    const text = typeof event.text === 'string' ? event.text : '';
    const files = Array.isArray(event.files) ? event.files.map(file => ({ id: String(record(file).id ?? '') })) : [];
    const unsupported = false;
    if (!text.trim() && !files.length) return false;
    const key = `${String(team)}:${channel}:${root}`;
    // Two agents that keep mentioning each other would loop forever; a human message resets the count.
    // Bots are also limited in how many new threads they can start per channel per hour.
    const id = `${String(team)}:${channel}:${event.ts}`;
    if (fromBot) {
      if ((this.botStreak.get(key) ?? 0) >= Bridge.botStreakLimit) return false;
      if (root === event.ts) {
        const now = Date.now();
        const starts = (this.botStarts.get(channel) ?? []).filter(at => now - at < 3_600_000);
        if (starts.length >= Bridge.botStartsPerHour) { this.botStarts.set(channel, starts); return false; }
        starts.push(now); this.botStarts.set(channel, starts);
      }
    }
    const added = this.store.ingest({ id, key, channel, root,
      cwd: channelCwd(this.config, channel)!, thread: null, user: String(user), text, unsupported, files, agentDispatch });
    if (added && fromBot) {
      if (this.botStreak.size > 10_000) this.botStreak.clear();
      const count = (this.botStreak.get(key) ?? 0) + 1;
      this.botStreak.set(key, count);
      if (count === Bridge.botStreakLimit) console.warn(`Ignoring further bot messages in ${key} until a human mentions the agent`);
      this.botMessages.add(id);
    } else if (added) this.botStreak.delete(key);
    if (added) {
      if (!agentDispatch && this.addReceipt) void this.acknowledge(channel, event.ts);
      this.drain();
    }
    return added;
  }
  private async acknowledge(channel: string, timestamp: string): Promise<void> {
    try {
      await this.addReceipt?.({ channel, timestamp, name: 'eyes' });
    } catch (error) {
      const code = record(record(error).data).error;
      if (code === 'already_reacted') return;
      console.warn(code === 'missing_scope' ? 'Slack receipts require reactions:write' : 'Could not add Slack receipt');
    }
  }
  static readonly approveReactions = new Set(['white_check_mark', 'heavy_check_mark', 'ballot_box_with_check', '+1', 'thumbsup', 'ok']);
  static readonly declineReactions = new Set(['x', 'no_entry_sign', 'no_entry', '-1', 'thumbsdown']);
  /** An approver's reaction on one of this app's messages in a session thread, passed to that session as a
   * bridge-verified line, so the agent can ask "merge PR 12?" and the approver answers with one click.
   * `message` is the reacted message as fetched from Slack (conversations.replies by its ts). */
  ingestReaction(team: unknown, value: unknown, message: { ts?: unknown; thread_ts?: unknown; user?: unknown; text?: unknown }): boolean {
    const event = record(value);
    const item = record(event.item);
    const reaction = typeof event.reaction === 'string' ? event.reaction.split('::')[0]! : '';
    const decision = Bridge.approveReactions.has(reaction) ? 'approve' : Bridge.declineReactions.has(reaction) ? 'decline' : undefined;
    const user = event.user;
    const channel = item.channel;
    if (!decision || !this.config.approverUserIds || item.type !== 'message' || typeof channel !== 'string') return false;
    if (!approver(this.config, team, user, channel)) return false;
    // Only reactions on this app's own messages count (the question the agent asked).
    if (!this.self.userId || event.item_user !== this.self.userId || message.user !== this.self.userId) return false;
    if (typeof item.ts !== 'string' || message.ts !== item.ts || !/^\d+\.\d+$/.test(item.ts)) return false;
    const root = typeof message.thread_ts === 'string' ? message.thread_ts : item.ts;
    if (!/^\d+\.\d+$/.test(root)) return false;
    const key = `${String(team)}:${channel}:${root}`;
    const binding = this.store.get(key);
    if (!binding?.thread || !this.enabled(binding)) return false;
    const text = typeof message.text === 'string' ? message.text : '';
    const quoted = (text.length > 1500 ? text.slice(0, 1497) + '...' : text).replaceAll('\n', '\n> ');
    const line = `[Slack reaction (verified by bridge): <@${String(user)}> reacted :${reaction}: = ${decision} to your message `
      + `(channel ${channel}, message ts ${item.ts}, thread ts ${root})]`;
    const added = this.store.ingest({ id: `${String(team)}:${channel}:${item.ts}:reaction:${String(user)}:${reaction}`, key, channel, root,
      cwd: binding.cwd, thread: null, user: String(user), text: `${line}\n> ${quoted}`, unsupported: false, files: [] });
    if (added) this.drain();
    return added;
  }
  private release(thread: string): void {
    if (!this.deferred.delete(thread)) return;
    queueMicrotask(() => this.drain());
  }
  private held(id: string): boolean { return [...this.deferred.values()].some(ids => ids.has(id)); }
  private drain(): void {
    if (this.stopped) return;
    for (const message of this.store.pending()) {
      if (this.scheduled.has(message.id) || this.held(message.id)) continue;
      this.scheduled.add(message.id);
      const previous = this.queues.get(message.key) ?? Promise.resolve();
      const next = previous.catch(() => {}).then(() => this.dispatch(message)).finally(() => {
        this.scheduled.delete(message.id);
        if (this.queues.get(message.key) === next) this.queues.delete(message.key);
        // A release during dispatch skipped this still-scheduled message; pick it up now.
        if (!this.stopped && !this.held(message.id) && this.store.inboxStatus(message.id) === 'pending') queueMicrotask(() => this.drain());
      });
      this.queues.set(message.key, next);
      void next.catch(() => console.error('Failed to persist message processing state'));
    }
  }
  private async dispatch(message: Incoming): Promise<void> {
    if (this.stopped) return;
    this.store.mark(message.id, 'dispatching');
    const binding = this.store.get(message.key)!;
    try {
      if (!this.enabled(binding) || !conversational(this.config, message.key.split(':')[0], message.user, binding.channel)) {
        this.store.mark(message.id, 'failed'); return;
      }
      const sessionCommand = !message.files?.length && /^!threads?(?:\s|$)/.test(message.text.trim());
      if (sessionCommand && !operator(this.config, message.key.split(':')[0], message.user)) {
        throw new ThreadCommandError('Only configured operators can list or connect saved sessions.');
      }
      if (message.unsupported) {
        throw new AttachmentError('This attachment was received by an older bridge without file metadata. Resend the message with its attachments.');
      } else if (!message.files?.length && message.text.trim() === '!help') {
        this.say(binding.key, `Top-level messages start ${this.agent.name} sessions; thread replies continue or steer them. Commands: ${this.agent.capabilities.threadDiscovery ? '!threads lists saved conversations for this channel\'s project; !thread <UUID> connects one; ' : ''}!status, !stop, !help. Use !bind in an unbound channel to choose its directory.`);
      } else if (!message.files?.length && message.text.trim() === '!threads') {
        await this.listThreads(binding);
      } else if (!message.files?.length && /^!thread(?:\s|$)/.test(message.text.trim())) {
        if (!this.agent.capabilities.threadDiscovery) throw new ThreadCommandError(`${this.agent.name} session discovery is not available through this driver.`);
        const thread = message.text.trim().slice('!thread'.length).trim();
        if (!thread) throw new ThreadCommandError('Usage: !thread <UUID>');
        await this.connectThread(binding, thread);
      } else if (!message.files?.length && message.text.trim() === '!status') {
        this.say(binding.key, binding.thread ? await this.agent.status(binding.thread, binding.cwd) : `No ${this.agent.name} session yet. Directory: ${binding.cwd}`);
      } else if (!message.files?.length && message.text.trim() === '!stop') {
        const interrupted = binding.thread && await this.agent.interrupt(binding.thread);
        this.say(binding.key, interrupted ? 'Interruption requested.' : 'No active turn to interrupt.');
      } else {
        // A non-operator must not steer a turn whose approvals or turn-scoped grants they did not receive.
        if (this.config.openChannels && binding.thread && !message.agentDispatch?.isolated
          && (this.busy.has(binding.thread) || this.agent.active.has(binding.thread))
          && !operator(this.config, message.key.split(':')[0], message.user)) {
          this.store.mark(message.id, 'pending');
          const ids = this.deferred.get(binding.thread) ?? new Set<string>();
          ids.add(message.id); this.deferred.set(binding.thread, ids);
          this.say(binding.key, `Queued until the current ${this.agent.name} turn finishes.`, `${message.id}:deferred`);
          await this.flush();
          return;
        }
        const files = message.files?.length ? await this.prepareAttachments(message.files) : [];
        if (this.stopped || !this.enabled(binding)) { this.store.mark(message.id, 'failed'); return; }
        const agent = message.agentDispatch?.isolated ? this.isolatedAgent ?? this.agent : this.agent;
        if (!binding.thread) {
          binding.thread = await agent.create(binding.cwd, { codexPermissions: message.agentDispatch?.codexPermissions });
          if (agent === this.isolatedAgent) this.isolatedThreads.add(binding.thread);
          if (message.agentDispatch?.transient) this.store.bindTransient(binding.key, binding.thread);
          else {
            this.store.bind(binding.key, binding.thread);
            this.say(binding.key, `Session started in ${binding.cwd}`);
          }
        }
        if (!this.enabled(binding)) { this.store.mark(message.id, 'failed'); return; }
        const hint = !message.agentDispatch?.transient ? this.interfaceHint?.(binding.thread) : undefined;
        const body = hint ? `${message.text.trim() ? message.text : 'Please inspect the attached files.'}\n\n${hint}` : message.text;
        const prompt = this.config.openChannels ? `${this.senderLine(String(message.key.split(':')[0]), message.user, binding.channel, this.botMessages.delete(message.id))}\n${body}` : body;
        const thread = binding.thread;
        if (agent === this.agent) this.busy.add(thread);
        try { await agent.input(thread, binding.cwd, prompt, files); }
        catch (error) {
          // No turn is known to be running: do not hold queued messages behind a failed start.
          if (!this.agent.active.has(thread)) { this.busy.delete(thread); this.release(thread); }
          throw error;
        }
      }
      this.store.mark(message.id, 'done');
    } catch (error) {
      this.store.mark(message.id, error instanceof AgentError || error instanceof AttachmentError || error instanceof ThreadCommandError ? 'failed' : 'uncertain');
      // Protocol errors may contain shell output, secrets, or private paths; keep logs generic.
      this.say(binding.key, error instanceof ThreadCommandError ? error.message : error instanceof AttachmentError
        ? `${error.message} This message was not sent to ${this.agent.name}.`
        : error instanceof AgentError
        ? `${this.agent.name} rejected this instruction. It was not retried and the session binding was preserved. Use !status, then send a new instruction when ready.`
        : `Could not confirm delivery to ${this.agent.name}. This instruction may have been accepted; it was not resent. Use !status before continuing.`);
    }
    await this.flush();
  }
  /** With openChannels anyone may talk to the agent, so tell it who this message is from (bridge-verified, first line only). */
  private senderLine(team: string, user: string, channel: string, fromBot: boolean): string {
    const role = fromBot || user.startsWith('B') ? 'bot (another Slack app; not a person)'
      : approver(this.config, team, user, channel) && this.config.approverUserIds ? 'approver'
      : operator(this.config, team, user) ? 'operator' : 'member (not an operator)';
    return `[Slack sender (verified by bridge): <@${user}> — ${role}]`;
  }
  private threadLabel(thread: { name?: string; preview?: string }): string {
    const value = thread.name || thread.preview?.split('\n')[0] || '(untitled)';
    return value.length > 100 ? `${value.slice(0, 97)}...` : value;
  }
  private async listThreads(binding: Binding): Promise<void> {
    if (!this.agent.capabilities.threadDiscovery) throw new ThreadCommandError(`${this.agent.name} session discovery is not available through this driver.`);
    let result;
    try { result = await this.agent.list(binding.cwd); }
    catch { throw new ThreadCommandError(`Could not list saved ${this.agent.name} sessions. Try again in a moment.`); }
    if (!result.threads.length) { this.say(binding.key, `No saved ${this.agent.name} sessions found for ${binding.cwd}.`); return; }
    for (let offset = 0; offset < result.threads.length; offset += 20) {
      const page = result.threads.slice(offset, offset + 20);
      const blocks: KnownBlock[] = [{ type: 'header', text: { type: 'plain_text', text: offset ? `More ${this.agent.name} sessions` : `Saved ${this.agent.name} sessions` } }];
      const lines: string[] = [];
      for (const thread of page) {
        const existing = this.store.byThread(thread.id);
        const timestamp = thread.updatedAt ?? thread.createdAt;
        const when = timestamp ? new Date(timestamp * 1000).toISOString().slice(0, 16).replace('T', ' ') + 'Z' : 'unknown time';
        const detail = `${this.threadLabel(thread)}\n${thread.id} · ${when}${existing ? ' · already connected' : ''}`;
        lines.push(detail);
        const accessory = !binding.thread && !existing ? { type: 'button' as const,
          text: { type: 'plain_text' as const, text: 'Connect' }, action_id: 'tc:connect',
          value: this.store.addThreadChoice(binding.key, thread.id) } : undefined;
        blocks.push({ type: 'section', text: { type: 'plain_text', text: detail }, ...(accessory ? { accessory } : {}) });
      }
      if (offset === 0 && binding.thread) blocks.splice(1, 0, { type: 'context', elements: [{ type: 'plain_text', text: 'This Slack conversation is already connected. Start a new top-level !threads message to use Connect.' }] });
      if (offset + page.length === result.threads.length && result.more) blocks.push({ type: 'context', elements: [{ type: 'plain_text', text: 'Showing the 100 most recently updated threads.' }] });
      this.store.enqueue(binding.key, { text: lines.join('\n\n'), blocks });
    }
  }
  private async checkedThread(binding: Binding, threadId: string) {
    let thread;
    try { thread = await this.agent.read(threadId); }
    catch { throw new ThreadCommandError(`No saved ${this.agent.name} session matched that UUID. Run !threads to choose one.`); }
    if (thread.cwd !== binding.cwd) throw new ThreadCommandError(`That ${this.agent.name} session belongs to a different project. Run !threads in its project channel.`);
    const existing = this.store.byThread(thread.id);
    if (existing && existing.key !== binding.key) throw new ThreadCommandError(`That ${this.agent.name} session is already connected in <#${existing.channel}>.`);
    if (this.agent.active.has(thread.id) && !existing) throw new ThreadCommandError(`That ${this.agent.name} session is currently active. Stop its work before connecting it here.`);
    return thread;
  }
  private async connectThread(binding: Binding, threadId: string): Promise<void> {
    if (binding.thread) throw new ThreadCommandError(`This Slack conversation is already connected to ${binding.thread}. Start a new top-level message to connect another thread.`);
    const thread = await this.checkedThread(binding, threadId);
    try { this.store.bind(binding.key, thread.id); }
    catch { throw new ThreadCommandError(`That ${this.agent.name} session was connected elsewhere before this request completed. Run !threads again.`); }
    binding.thread = thread.id;
    this.say(binding.key, `Connected to ${this.agent.name} session ${thread.id}. Reply here to continue: ${this.threadLabel(thread)}`);
  }
  async connectChoice(token: string, team: unknown, user: unknown, channel: unknown): Promise<string> {
    const choice = this.store.threadChoice(token);
    const binding = choice && this.store.get(choice.key);
    if (!choice || !binding) throw new ThreadCommandError('This thread choice has expired. Run !threads again.');
    if (!authorized(this.config, team, user, channel) || binding.channel !== channel || !this.enabled(binding)) {
      throw new ThreadCommandError('You are not authorized to connect this thread.');
    }
    if (binding.thread) throw new ThreadCommandError(`This Slack conversation is already connected to a ${this.agent.name} session.`);
    const thread = await this.checkedThread(binding, choice.thread);
    let connected: Binding;
    try { connected = this.store.bindChoice(token); }
    catch (error) {
      const message = error instanceof Error && error.message.startsWith('This Slack conversation')
        ? error.message : `That ${this.agent.name} session was connected elsewhere before this request completed. Run !threads again.`;
      throw new ThreadCommandError(message);
    }
    this.say(connected.key, `Connected to ${this.agent.name} session ${thread.id}. Reply here to continue: ${this.threadLabel(thread)}`);
    await this.flush();
    return `Connected to ${thread.id}.`;
  }
  private notification(method: string, params: Record<string, unknown>): void {
    const thread = String(params.threadId ?? '');
    if (method === 'turn/started') this.running.add(thread);
    if (method === 'turn/completed') this.running.delete(thread);
    if (method === 'serverRequest/resolved') this.interactions.resolved(params.requestId, thread);
    if (method === 'item/started') this.interactions.observe(thread, String(params.turnId), record(params.item));
    const binding = this.store.byThread(thread);
    if (!binding) return;
    if (method === 'turn/completed') this.status.set(binding, false);
    if (!this.enabled(binding)) {
      this.interactions.clear(thread);
      if (method === 'turn/started') void (this.isolatedThreads.has(thread) ? this.isolatedAgent ?? this.agent : this.agent)
        .interrupt(thread).catch(() => console.error('Could not interrupt disabled channel work.'));
      return;
    }
    if (method === 'turn/started' && !this.stopped) this.status.set(binding, true);
    if (method === 'item/completed') {
      const item = record(params.item);
      if (item.type === 'agentMessage' && typeof item.text === 'string') {
        const hasQuestions = this.interactions.receiveAsync(thread, item);
        if (!hasQuestions || item.text.trim()) this.say(binding.key, item.text, `${thread}:${String(params.turnId)}:${String(item.id)}`);
      }
    }
    if (method === 'turn/completed') {
      const turn = record(params.turn);
      this.interactions.clear(thread, String(turn.id));
      if (turn.status === 'failed' || turn.status === 'interrupted') {
        this.say(binding.key, turn.status === 'failed' ? `${this.agent.name} turn failed. ${turnError(turn).summary} Use !status to inspect the session.` : `${this.agent.name} turn interrupted.`, `${thread}:${String(turn.id)}:status`);
      }
      this.store.releaseTransient(thread);
      this.isolatedThreads.delete(thread);
    }
    void this.flush();
  }
  say(key: string, text: string, id?: string): void {
    chunks(text).forEach((chunk, i) => this.store.enqueue(key, textMessage(chunk), id ? `${id}:${i}` : undefined));
  }
  async flush(): Promise<void> {
    if (this.outputRunning || this.stopped) return;
    this.outputRunning = true;
    try {
      let batch;
      while ((batch = this.store.deliveries()).length && !this.stopped) {
        for (const delivery of batch) {
          const binding = this.store.get(delivery.key);
          if (!binding || !this.enabled(binding)) { this.store.deliveryStatus(delivery.id, 'failed'); continue; }
          this.store.deliveryStatus(delivery.id, 'sending');
          try {
            await this.post(binding, JSON.parse(delivery.payload) as Message);
            this.status.afterMessage(binding);
            this.store.deliveryStatus(delivery.id, 'sent');
          } catch {
            // Don't replay an ambiguous Slack write. A user can recover via !status.
            this.store.deliveryStatus(delivery.id, 'failed');
            console.error(`Slack delivery failed; retained in outbox: ${delivery.id}`);
          }
        }
      }
    } finally { this.outputRunning = false; }
  }
}
