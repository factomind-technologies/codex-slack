import { canReadLink, researchLink } from './research-link.ts';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath, stat as fileStat } from 'node:fs/promises';
import path from 'node:path';
import { allowedDirectory, authorized, record } from './config.ts';
import type { Bridge } from './bridge.ts';
import { textMessage, type Message } from './messages.ts';
import type { FilesCompleteUploadExternalArguments } from '@slack/web-api';

export type SlackContext = { team: string; channel: string; root: string | null; cwd: string; user: string; auditChannel?: string };
export type SlackClient = {
  postMessage(args: Message & { channel: string; thread_ts?: string; unfurl_links: false; unfurl_media: false; parse: 'none' }): Promise<{ channel?: string; ts?: string }>;
  getUploadURL(args: { filename: string; length: number }): Promise<{ file_id?: string; upload_url?: string }>;
  completeUpload(args: FilesCompleteUploadExternalArguments): Promise<{ files?: { id?: string }[] }>;
  members?(channel: string, cursor?: string): Promise<unknown>;
  info?(channel: string): Promise<unknown>;
  replies(args: { channel: string; ts: string; limit: number; cursor?: string }): Promise<{ messages?: unknown[]; has_more?: boolean; response_metadata?: { next_cursor?: string } }>;
};
type Operation = {
  id: string; action: string; channel: string; threadTs?: string; status: 'running' | 'completed' | 'failed' | 'uncertain';
  stage: string; ts?: string; fileId?: string; uploaded?: boolean; shared?: boolean; sha256?: string; error?: string;
};
const researchTeam = 'T0CUN9U5L0Y';
const adminChannel = 'C0CV2SE6TTJ'; // #hermes-admin-ops
class InputError extends Error {}
function required(raw: Record<string, unknown>, name: string, limit = 200): string {
  const value = raw[name];
  if (typeof value !== 'string' || !value.trim() || value.length > limit) throw new InputError(`Invalid ${name}`);
  return value;
}
function timestamp(value: unknown): string {
  if (typeof value !== 'string' || !/^\d+\.\d+$/.test(value)) throw new InputError('Invalid thread timestamp');
  return value;
}
function slackError(error: unknown, upload = false): string {
  if (error instanceof InputError) return error.message;
  const code = record(record(error).data).error;
  if (typeof code === 'string' && ['missing_scope', 'not_authed', 'invalid_auth', 'token_revoked', 'not_in_channel', 'channel_not_found', 'thread_not_found', 'ratelimited', 'file_not_found', 'not_allowed_token_type', 'no_permission'].includes(code)) {
    return `Slack API: ${code}${code === 'missing_scope' ? upload
      ? ' (uploads require files:write; update the manifest and reauthorize the app)'
      : ' (check the installed app’s OAuth scopes)' : ''}`;
  }
  return 'Slack request failed; inspect operation status before any new send. No automatic retry was attempted.';
}
function within(root: string, filename: string): boolean {
  const relative = path.relative(root, filename);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** Uses only the daemon's Slack client. The agent receives no token or upload URL. */
export class SlackService {
  private active = new Set<string>();
  constructor(private bridge: Bridge, private client: SlackClient,
    private scheduledContext: (session: string) => SlackContext | undefined = () => undefined,
    private upload: (url: string, bytes: Uint8Array) => Promise<void> = async (url, bytes) => {
      const target = new URL(url);
      if (target.protocol !== 'https:' || !target.hostname.endsWith('.slack.com')) throw new InputError('Invalid Slack upload URL');
      const response = await fetch(target, { method: 'POST', body: bytes as BodyInit,
        redirect: 'error', signal: AbortSignal.timeout(15_000), headers: { 'Content-Type': 'application/octet-stream' } });
      if (!response.ok) throw new Error('Upload failed');
      await response.body?.cancel();
    }) {}

  context(session: string): SlackContext {
    const { store, config } = this.bridge;
    const binding = store.byThread(session);
    if (binding && binding.thread !== session) throw new InputError('Restricted automatic sessions cannot use the Slack publication interface');
    if (binding && !this.bridge.enabled(binding)) throw new InputError('Slack session binding is disabled');
    const user = binding && store.owner(binding.key);
    const scheduled = this.scheduledContext(session);
    const context = scheduled
      ? { ...scheduled, user: user ?? scheduled.user }
      : binding && user
        ? { team: binding.key.split(':')[0]!, channel: binding.channel, root: binding.root, cwd: binding.cwd, user }
        : undefined;
    if (!context || !authorized(config, context.team, context.user, context.channel)) throw new InputError('No authorized Slack binding for this session');
    if (context.auditChannel && !authorized(config, context.team, context.user, context.auditChannel)) throw new InputError('No authorized Slack audit binding for this session');
    try { allowedDirectory(config.root, context.cwd); }
    catch { throw new InputError('Slack session directory is unavailable or outside the configured root'); }
    return context;
  }
  // Auto-bound channels may not be in memory after a restart. Verify the fixed target directly.
  private async verifyAdmin(session: string): Promise<void> {
    if (!this.client.info) throw new InputError('Admin channel lookup unavailable');
    const result = record(await this.client.info(adminChannel));
    const info = record(result.channel);
    if (result.ok !== true || info.id !== adminChannel || info.context_team_id !== researchTeam
      || info.is_member !== true || info.is_channel !== true || info.is_archived !== false
      || info.is_shared !== false || info.is_ext_shared !== false || info.is_org_shared === true
      || info.is_pending_ext_shared === true || this.context(session).team !== researchTeam) {
      throw new InputError('Could not verify internal research admin channel');
    }
  }
  private inspect(session: string, id: string): Operation {
    const row = this.bridge.store.slackOperation(session, id);
    if (!row) throw new InputError('Unknown Slack operation ID');
    const operation = JSON.parse(row.document) as Operation;
    if (operation.status === 'running' && !this.active.has(`${session}:${id}`)) operation.status = 'uncertain';
    return operation;
  }
  async command(value: unknown): Promise<unknown> {
    const raw = record(value);
    const session = required(raw, 'session');
    // The socket cannot tell an operator shell from an agent steered by a channel member (same uid,
    // forgeable session IDs), so openChannels refuses every publishing action daemon-side unless the
    // operator opted in with agentControl: ["publish"].
    const publishEnabled = !this.bridge.config.openChannels || this.bridge.config.agentControl?.includes('publish');
    if (!publishEnabled
      && (raw.action === 'post-message' || raw.action === 'upload-file')) {
      throw new InputError('Slack publication through the control socket is disabled while openChannels is enabled');
    }
    if (raw.permalink !== undefined && raw.action !== 'thread-replies') throw new InputError('Permalinks are read-only');
    const context = this.context(session);
    if (raw.action === 'context') return { session, ...context,
      ...(context.team === researchTeam && publishEnabled ? { adminChannel } : {}),
      capabilities: ['post-message', 'upload-file', 'thread-replies', 'operation'],
      uploadRoots: this.bridge.config.slackUploadRoots ?? [], uploadTypes: ['.md'], maxUploadBytes: 25 * 1024 * 1024,
      note: 'Slack API scopes and token type may limit uploads or history; API errors are reported explicitly.' };
    const threadChannel = context.auditChannel ?? context.channel;
    const admin = raw.destination === 'admin';
    if (admin && (context.team !== researchTeam || (raw.action !== 'post-message' && raw.action !== 'upload-file'))) {
      throw new InputError('Admin destination is only available for research publication');
    }
    const channel = admin ? adminChannel : raw.destination === 'thread' || raw.action === 'thread-replies' ? threadChannel : context.channel;
    if (raw.channel !== undefined && raw.channel !== channel) throw new InputError('Destination must be the session’s bound channel for this action');
    if (raw.action === 'operation') {
      const operation = this.inspect(session, required(raw, 'id'));
      const adminPost = !operation.threadTs && context.team === researchTeam && operation.channel === adminChannel;
      if (!adminPost && operation.channel !== (operation.threadTs ? threadChannel : context.channel)) throw new InputError('Operation destination no longer matches this binding');
      return operation;
    }
    if (raw.action === 'thread-replies') {
      let channel = threadChannel;
      let ts = timestamp(raw.root ?? context.root);
      if (raw.permalink !== undefined) {
        const target = researchLink(this.bridge.config, this.bridge.store, session, required(raw, 'permalink', 512));
        if (!target || this.scheduledContext(session) || raw.root !== undefined || raw.channel !== undefined
          || raw.destination !== undefined || !this.client.info) throw new InputError('Research link not authorized');
        channel = target.channel;
        ts = target.ts;
        try {
          if (!await canReadLink(this.client.info, this.client.members, threadChannel, channel, target.sender)) {
            throw new InputError('Research channel verification failed: check workspace, membership and audience');
          }
          this.context(session);
        } catch (error) { throw new InputError(slackError(error)); }
      }
      const limit = raw.limit ?? 15;
      if (!Number.isInteger(limit) || Number(limit) < 1 || Number(limit) > 100) throw new InputError('limit must be 1–100');
      const cursor = raw.cursor === undefined ? undefined : required(raw, 'cursor', 2000);
      try {
        const result = await this.client.replies({ channel, ts, limit: Number(limit), ...(cursor ? { cursor } : {}) });
        if (raw.permalink !== undefined && result.messages?.some(value => {
          const message = record(value);
          return (message.channel !== undefined && message.channel !== channel)
            || (message.ts !== ts && message.thread_ts !== ts)
            || (message.thread_ts !== undefined && message.thread_ts !== ts);
        })) throw new InputError('Unexpected research thread');
        return { channel, root: ts, messages: (result.messages ?? []).slice(0, Number(limit)).map(value => {
          const message = record(value);
          return { ts: message.ts, user: message.user, botId: message.bot_id,
            text: typeof message.text === 'string' ? message.text.slice(0, 12_000) : '', threadTs: message.thread_ts };
        }), hasMore: Boolean(result.has_more || result.response_metadata?.next_cursor), nextCursor: result.response_metadata?.next_cursor || null };
      } catch (error) { throw new InputError(slackError(error)); }
    }
    if (raw.action !== 'post-message' && raw.action !== 'upload-file') throw new InputError('Unknown Slack action');
    if (!admin && raw.destination !== 'channel' && raw.destination !== 'thread') throw new InputError('destination must be channel, thread or an available admin route');
    const threadTs = raw.destination === 'thread' ? timestamp(context.root) : undefined;
    const id = required(raw, 'id', 128);
    const text = raw.action === 'post-message' ? required(raw, 'text', 12_000) : undefined;
    const filename = raw.action === 'upload-file' ? required(raw, 'path', 4096) : undefined;
    const fingerprint = createHash('sha256').update(JSON.stringify({ action: raw.action, channel, threadTs, text, filename })).digest('hex');
    const operation: Operation = { id, action: raw.action, channel, ...(threadTs ? { threadTs } : {}), status: 'running', stage: 'validating' };
    const { store } = this.bridge;
    if (!store.claimSlackOperation(session, id, fingerprint, JSON.stringify(operation))) {
      if (store.slackOperation(session, id)!.fingerprint !== fingerprint) throw new InputError('Operation ID already used with different arguments');
      return this.inspect(session, id);
    }
    const activeKey = `${session}:${id}`;
    this.active.add(activeKey);
    const save = (stage: string) => { operation.stage = stage; store.saveSlackOperation(session, id, JSON.stringify(operation)); };
    let attempted = false;
    try {
      if (admin) await this.verifyAdmin(session);
      if (text !== undefined) {
        save('posting'); attempted = true;
        const result = await this.client.postMessage({ ...textMessage(text), channel,
          ...(threadTs ? { thread_ts: threadTs } : {}), unfurl_links: false, unfurl_media: false, parse: 'none' });
        if (!result.ts) throw new Error('Missing Slack timestamp');
        operation.ts = result.ts;
      } else {
        const report = await this.report(filename!);
        // File validation is async; recheck binding before publishing.
        this.context(session);
        operation.sha256 = createHash('sha256').update(report.bytes).digest('hex');
        save('requesting-upload'); attempted = true;
        const result = await this.client.getUploadURL({ filename: report.name, length: report.bytes.length });
        if (!result.file_id || !result.upload_url) throw new Error('Missing upload details');
        operation.fileId = result.file_id;
        save('uploading');
        await this.upload(result.upload_url, report.bytes);
        operation.uploaded = true;
        save('completing-upload');
        if (admin) await this.verifyAdmin(session);
        else this.context(session);
        const complete = await this.client.completeUpload({ files: [{ id: result.file_id, title: report.name }], channel_id: channel,
          ...(threadTs ? { thread_ts: threadTs } : {}) });
        if (!complete.files?.some(file => file.id === result.file_id)) throw new Error('Upload completion not confirmed');
        operation.shared = true;
      }
      operation.status = 'completed'; save('completed');
    } catch (error) {
      // Only preflight failures are known to have no Slack side effect. All ambiguous
      // external writes stay inspectable, including partially uploaded file IDs.
      const rejected = typeof record(record(error).data).error === 'string';
      operation.status = attempted && !rejected && !(error instanceof InputError) ? 'uncertain' : 'failed';
      operation.error = slackError(error, operation.action === 'upload-file');
      save(operation.stage);
    } finally { this.active.delete(activeKey); }
    return operation;
  }
  private async report(filename: string): Promise<{ name: string; bytes: Buffer }> {
    if (!path.isAbsolute(filename) || path.extname(filename).toLowerCase() !== '.md') throw new InputError('Supply an absolute path to a Markdown (.md) report');
    let resolved: string;
    try { resolved = await realpath(filename); }
    catch { throw new InputError('Report file is unavailable'); }
    if (path.extname(resolved).toLowerCase() !== '.md') throw new InputError('Resolved report must be a Markdown (.md) file');
    const roots = this.bridge.config.slackUploadRoots ?? [];
    const canonicalRoots = await Promise.all(roots.map(root => realpath(root)));
    if (!canonicalRoots.some(root => within(root, resolved))) throw new InputError('Report is outside configured slackUploadRoots');
    let file;
    try { file = await open(resolved, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch { throw new InputError('Report file cannot be opened'); }
    try {
      const stat = await file.stat();
      const verified = await realpath(resolved);
      const current = await fileStat(verified);
      if (!canonicalRoots.some(root => within(root, verified)) || current.dev !== stat.dev || current.ino !== stat.ino) throw new InputError('Report path changed while being opened');
      if (!stat.isFile() || stat.size === 0 || stat.size > 25 * 1024 * 1024) throw new InputError('Report must be a nonempty regular file up to 25 MiB');
      // Bounded read also covers a file growing after stat().
      const bytes = Buffer.alloc(Math.min(stat.size + 1, 25 * 1024 * 1024 + 1));
      let length = 0;
      while (length < bytes.length) {
        const read = await file.read(bytes, length, bytes.length - length);
        if (!read.bytesRead) break;
        length += read.bytesRead;
      }
      if (length !== stat.size) throw new InputError('Report changed while being read; validate it again');
      return { name: path.basename(resolved), bytes: bytes.subarray(0, length) };
    } finally { await file.close(); }
  }
}
