import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export type Channel = { cwd: string };
export type AgentConfig = { driver: 'codex' | 'claude'; command: string; model?: string; modelReasoningEffort?: string };
export type ModelOverrides = Pick<AgentConfig, 'model' | 'modelReasoningEffort'>;
export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';
export type ApprovalPolicy = 'never' | 'on-request' | 'untrusted';
export type AgentOptions = { unattended?: boolean; sandbox?: SandboxMode; approvalPolicy?: ApprovalPolicy; codexPermissions?: { sandbox?: SandboxMode; approvalPolicy?: ApprovalPolicy } };

export function validateScheduledPermissions(raw: Record<string, unknown>): void {
  if (raw.scheduledSandbox !== undefined && (typeof raw.scheduledSandbox !== 'string' || !['read-only', 'workspace-write', 'danger-full-access'].includes(raw.scheduledSandbox))) throw new Error('Invalid scheduledSandbox');
  if (raw.scheduledApprovalPolicy !== undefined && (typeof raw.scheduledApprovalPolicy !== 'string' || !['never', 'on-request', 'untrusted'].includes(raw.scheduledApprovalPolicy))) throw new Error('Invalid scheduledApprovalPolicy');
}
export type GithubTriageSkipRule = Partial<Record<'author' | 'title' | 'repo' | 'label' | 'body', string>>;
export type GithubConfig = { channel: string; owners: string[]; include: string[]; exclude: string[]; intervalSeconds: number; batchSize: number; codexHome?: string; skipTriage?: GithubTriageSkipRule[]; excludePullRequestAuthors?: string[] };
export type Config = {
  root: string;
  teamId: string;
  allowedUserIds: string[];
  channels: Record<string, Channel>;
  stateDir: string;
  agent: AgentConfig;
  scheduledBrowserUse: boolean;
  independentScheduleRoots?: string[];
  slackUploadRoots?: string[];
  scheduledSandbox?: SandboxMode;
  scheduledApprovalPolicy?: ApprovalPolicy;
  github?: GithubConfig;
  /** When set, only these operators may resolve approvals, permission grants, and agent server requests. */
  approverUserIds?: string[];
  /** When true, any workspace member in a bound channel may converse; operator actions stay restricted. */
  openChannels?: boolean;
  /** Directory used for mentioned, workspace-internal channels that have no explicit binding. */
  autoBindCwd?: string;
  /** Accept @mentions from other Slack bots/apps (true = any bot, or a list of bot IDs `B…` / bot user IDs `U…`). Requires openChannels. */
  allowBots?: true | string[];
  /** Working directory for direct messages (DM channels `D…`). Only operators may DM; DMs need no @mention. */
  dmCwd?: string;
  /** With openChannels, control-socket actions the agent may still use: Slack publication to its own channel, schedule changes. */
  agentControl?: ('publish' | 'schedule')[];
};

export function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

export function expandPath(value: string): string {
  return path.resolve(value === '~' ? homedir() : value.startsWith('~/') ? path.join(homedir(), value.slice(2)) : value);
}

/** Validate resolved IDs, filesystem boundaries, agent settings, and optional integrations. */
export function parseConfig(value: unknown): Config {
  const raw = record(value);
  if (typeof raw.teamId !== 'string' || !/^T[A-Z0-9]+$/.test(raw.teamId)) throw new Error('teamId must be a Slack workspace ID');
  if (!Array.isArray(raw.allowedUserIds) || !raw.allowedUserIds.length || raw.allowedUserIds.some(id => typeof id !== 'string' || !/^[UW][A-Z0-9]+$/.test(id))) {
    throw new Error('allowedUserIds must contain explicit Slack member IDs');
  }
  const channels: Record<string, Channel> = {};
  if (raw.root !== undefined && (typeof raw.root !== 'string' || !raw.root.trim())) throw new Error('Invalid root');
  const root = realpathSync(expandPath(raw.root as string ?? '~'));
  if (!statSync(root).isDirectory()) throw new Error('root must be a directory');
  for (const [id, value] of Object.entries(record(raw.channels))) {
    const cwd = record(value).cwd;
    if (!/^[CG][A-Z0-9]+$/.test(id) || typeof cwd !== 'string' || !cwd.trim()) throw new Error(`Invalid channel configuration: ${id}`);
    const resolved = realpathSync(expandPath(cwd));
    if (!statSync(resolved).isDirectory()) throw new Error(`Channel ${id} cwd is not a directory`);
    allowedDirectory(root, resolved);
    channels[id] = { cwd: resolved };
  }
  const independent = raw.independentScheduleRoots;
  if (independent !== undefined && (!Array.isArray(independent)
    || independent.some(dir => typeof dir !== 'string' || !dir.trim()))) {
    throw new Error('independentScheduleRoots must be an array of existing directories');
  }
  const independentScheduleRoots = independent?.map(dir => allowedDirectory(root, expandPath(dir)));
  let slackUploadRoots: string[] | undefined;
  if (raw.slackUploadRoots !== undefined) {
    if (!Array.isArray(raw.slackUploadRoots) || raw.slackUploadRoots.some(root => typeof root !== 'string' || !root.trim())) throw new Error('slackUploadRoots must be an array of existing directories');
    slackUploadRoots = raw.slackUploadRoots.map((root: string) => {
      const resolved = realpathSync(expandPath(root));
      if (!statSync(resolved).isDirectory()) throw new Error('slackUploadRoots must contain directories');
      return resolved;
    });
  }
  if (raw.stateDir !== undefined && (typeof raw.stateDir !== 'string' || !raw.stateDir.trim())) throw new Error('Invalid stateDir');
  if (raw.agent !== undefined && (typeof raw.agent !== 'object' || raw.agent === null || Array.isArray(raw.agent))) throw new Error('Invalid agent');
  const agentRaw = record(raw.agent);
  const driver = agentRaw.driver ?? 'codex';
  if (driver !== 'codex' && driver !== 'claude') throw new Error('agent.driver must be codex or claude');
  if (agentRaw.command !== undefined && (typeof agentRaw.command !== 'string' || !agentRaw.command.trim())) throw new Error('Invalid agent.command');
  if (agentRaw.model !== undefined && (typeof agentRaw.model !== 'string' || !agentRaw.model.trim())) throw new Error('Invalid agent.model');
  if (agentRaw.model !== undefined && driver !== 'codex') throw new Error('agent.model requires the Codex driver');
  if (agentRaw.modelReasoningEffort !== undefined && (typeof agentRaw.modelReasoningEffort !== 'string' || !agentRaw.modelReasoningEffort.trim())) throw new Error('Invalid agent.modelReasoningEffort');
  if (agentRaw.modelReasoningEffort !== undefined && driver !== 'codex') throw new Error('agent.modelReasoningEffort requires the Codex driver');
  if (raw.codexBin !== undefined && (typeof raw.codexBin !== 'string' || !raw.codexBin.trim())) throw new Error('Invalid codexBin');
  if (raw.codexBin !== undefined && raw.agent !== undefined) throw new Error('Use agent.command instead of codexBin when agent is configured');
  if (raw.scheduledBrowserUse !== undefined && typeof raw.scheduledBrowserUse !== 'boolean') throw new Error('scheduledBrowserUse must be boolean');
  validateScheduledPermissions(raw);
  let approverUserIds: string[] | undefined;
  if (raw.approverUserIds !== undefined) {
    if (!Array.isArray(raw.approverUserIds) || !raw.approverUserIds.length || raw.approverUserIds.some(id => typeof id !== 'string' || !/^[UW][A-Z0-9]+$/.test(id))) {
      throw new Error('approverUserIds must contain explicit Slack member IDs');
    }
    if (raw.approverUserIds.some(id => !(raw.allowedUserIds as string[]).includes(id as string))) throw new Error('approverUserIds must be a subset of allowedUserIds');
    approverUserIds = [...new Set(raw.approverUserIds as string[])];
  }
  if (raw.openChannels !== undefined && typeof raw.openChannels !== 'boolean') throw new Error('openChannels must be boolean');
  let allowBots: true | string[] | undefined;
  if (raw.allowBots !== undefined && raw.allowBots !== false) {
    if (raw.allowBots === true) allowBots = true;
    else if (Array.isArray(raw.allowBots) && raw.allowBots.length && raw.allowBots.every(id => typeof id === 'string' && /^[BUW][A-Z0-9]+$/.test(id))) allowBots = [...new Set(raw.allowBots as string[])];
    else throw new Error('allowBots must be true or a list of Slack bot IDs');
    if (raw.openChannels !== true) throw new Error('allowBots requires openChannels');
  }
  let agentControl: ('publish' | 'schedule')[] | undefined;
  if (raw.agentControl !== undefined) {
    if (!Array.isArray(raw.agentControl) || !raw.agentControl.length || raw.agentControl.some(a => a !== 'publish' && a !== 'schedule')) {
      throw new Error('agentControl must be a non-empty list of "publish" and/or "schedule"');
    }
    if (raw.openChannels !== true) throw new Error('agentControl requires openChannels (without it every control action is already allowed)');
    agentControl = [...new Set(raw.agentControl as ('publish' | 'schedule')[])];
  }
  let dmCwd: string | undefined;
  if (raw.dmCwd !== undefined) {
    if (typeof raw.dmCwd !== 'string' || !raw.dmCwd.trim()) throw new Error('Invalid dmCwd');
    dmCwd = allowedDirectory(root, raw.dmCwd);
  }
  let autoBindCwd: string | undefined;
  if (raw.autoBindCwd !== undefined) {
    if (typeof raw.autoBindCwd !== 'string' || !raw.autoBindCwd.trim()) throw new Error('Invalid autoBindCwd');
    autoBindCwd = allowedDirectory(root, raw.autoBindCwd);
  }
  let github: GithubConfig | undefined;
  if (raw.github !== undefined) {
    if (driver !== 'codex') throw new Error('github feed requires the Codex driver for enforced read-only triage');
    if (!raw.github || typeof raw.github !== 'object' || Array.isArray(raw.github)) throw new Error('Invalid github configuration');
    const feed = record(raw.github);
    if (typeof feed.channel !== 'string' || !channels[feed.channel]) throw new Error('github.channel must be a bound Slack channel');
    const names = (field: string, pattern: RegExp): string[] => {
      const values = feed[field] ?? [];
      if (!Array.isArray(values) || values.some(value => typeof value !== 'string' || !pattern.test(value))) throw new Error(`Invalid github.${field}`);
      return [...new Set(values.map(value => String(value).toLowerCase()))];
    };
    const owners = names('owners', /^[a-z0-9][a-z0-9-]*$/i);
    if (!owners.length) throw new Error('github.owners must identify primary-maintainer accounts/organizations');
    const include = names('include', /^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i);
    const exclude = names('exclude', /^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i);
    const intervalSeconds = feed.intervalSeconds ?? 300;
    const batchSize = feed.batchSize ?? 3;
    if (!Number.isInteger(intervalSeconds) || Number(intervalSeconds) < 60) throw new Error('github.intervalSeconds must be an integer >= 60');
    if (!Number.isInteger(batchSize) || Number(batchSize) < 1 || Number(batchSize) > 10) throw new Error('github.batchSize must be between 1 and 10');
    github = { channel: feed.channel, owners, include, exclude, intervalSeconds: Number(intervalSeconds), batchSize: Number(batchSize) };
    if (feed.codexHome !== undefined) {
      if (typeof feed.codexHome !== 'string' || !feed.codexHome.trim()) throw new Error('Invalid github.codexHome');
      const codexHome = realpathSync(expandPath(feed.codexHome));
      if (!statSync(codexHome).isDirectory()) throw new Error('github.codexHome must be a directory');
      github.codexHome = codexHome;
    }
    if (feed.excludePullRequestAuthors !== undefined) {
      if (!Array.isArray(feed.excludePullRequestAuthors)) throw new Error('Invalid github.excludePullRequestAuthors');
      github.excludePullRequestAuthors = names('excludePullRequestAuthors', /^[a-z0-9][a-z0-9-]*(?:\[bot\])?$/i);
    }
    if (feed.skipTriage !== undefined) {
      if (!Array.isArray(feed.skipTriage)) throw new Error('github.skipTriage must be an array of regex rules');
      github.skipTriage = feed.skipTriage.map((value, index) => {
        const entries = Object.entries(record(value));
        if (!entries.length) throw new Error(`github.skipTriage[${index}] must contain at least one regex field`);
        for (const [field, pattern] of entries) {
          if (!['author', 'title', 'repo', 'label', 'body'].includes(field) || typeof pattern !== 'string' || !pattern.length) throw new Error(`Invalid github.skipTriage[${index}].${field}`);
          try { new RegExp(pattern, 'i'); }
          catch { throw new Error(`Invalid regex in github.skipTriage[${index}].${field}`); }
        }
        return Object.fromEntries(entries) as GithubTriageSkipRule;
      });
    }
  }
  return {
    root, teamId: raw.teamId, allowedUserIds: raw.allowedUserIds as string[], channels,
    stateDir: expandPath(raw.stateDir as string ?? '~/.local/state/codex-slack'),
    agent: { driver, command: String(agentRaw.command ?? raw.codexBin ?? driver),
      ...(agentRaw.model === undefined ? {} : { model: (agentRaw.model as string).trim() }),
      ...(agentRaw.modelReasoningEffort === undefined ? {} : { modelReasoningEffort: (agentRaw.modelReasoningEffort as string).trim() }) },
    scheduledBrowserUse: raw.scheduledBrowserUse as boolean ?? true,
    ...(independentScheduleRoots ? { independentScheduleRoots } : {}),
    ...(slackUploadRoots ? { slackUploadRoots } : {}),
    scheduledSandbox: raw.scheduledSandbox as SandboxMode ?? 'workspace-write',
    scheduledApprovalPolicy: raw.scheduledApprovalPolicy as ApprovalPolicy ?? 'on-request',
    ...(github ? { github } : {}),
    ...(approverUserIds ? { approverUserIds } : {}),
    ...(raw.openChannels === true ? { openChannels: true } : {}),
    ...(autoBindCwd ? { autoBindCwd } : {}),
    ...(allowBots ? { allowBots } : {}),
    ...(dmCwd ? { dmCwd } : {}),
    ...(agentControl ? { agentControl } : {}),
  };
}

export function allowedDirectory(root: string, folder: string): string {
  const resolved = realpathSync(expandPath(folder));
  if (!statSync(resolved).isDirectory()) throw new Error('Directory does not exist.');
  const relative = path.relative(root, resolved);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error('Directory must be inside the configured root.');
  return resolved;
}

export function authorized(config: Config, team: unknown, user: unknown, channel: unknown): boolean {
  return operator(config, team, user)
    && typeof channel === 'string' && (Object.hasOwn(config.channels, channel) || dmChannel(config, channel));
}

/** A direct-message channel the bridge serves (dmCwd set). DMs are operator-only, whatever openChannels says. */
export function dmChannel(config: Config, channel: unknown): channel is string {
  return Boolean(config.dmCwd) && typeof channel === 'string' && /^D[A-Z0-9]+$/.test(channel);
}

/** Working directory for a channel: its binding, or dmCwd for a DM. */
export function channelCwd(config: Config, channel: string): string | undefined {
  return config.channels[channel]?.cwd ?? (dmChannel(config, channel) ? config.dmCwd : undefined);
}

export function operator(config: Config, team: unknown, user: unknown): boolean {
  return team === config.teamId && typeof user === 'string' && config.allowedUserIds.includes(user);
}

/** Who may start or continue agent conversation. Equals authorized() unless openChannels is set. */
export function conversational(config: Config, team: unknown, user: unknown, channel: unknown): boolean {
  if (!config.openChannels || channel === config.github?.channel || dmChannel(config, channel)) return authorized(config, team, user, channel);
  return team === config.teamId && typeof user === 'string' && (config.allowBots ? /^[UWB][A-Z0-9]+$/ : /^[UW][A-Z0-9]+$/).test(user) && user !== 'USLACKBOT'
    && typeof channel === 'string' && Object.hasOwn(config.channels, channel);
}

/** Who may resolve approvals and agent server requests. Equals authorized() unless approverUserIds is set. */
export function approver(config: Config, team: unknown, user: unknown, channel: unknown): boolean {
  return authorized(config, team, user, channel) && (!config.approverUserIds || config.approverUserIds.includes(user as string));
}

/** Sender ID for a bot-authored message event, or undefined when bot messages from it are not accepted. */
export function botSender(config: Config, event: Record<string, unknown>, self: { userId?: string; botId?: string } = {}): string | undefined {
  if (!config.allowBots) return undefined;
  const botId = typeof event.bot_id === 'string' ? event.bot_id : undefined;
  const user = typeof event.user === 'string' ? event.user : undefined;
  if ((user && user === self.userId) || (botId && botId === self.botId)) return undefined;
  // An app posting with a person's user token carries that person's ID; never let it act as an operator.
  if (user && config.allowedUserIds.includes(user)) return undefined;
  if (config.allowBots !== true && !config.allowBots.some(id => id === botId || id === user)) return undefined;
  return user ?? botId;
}
