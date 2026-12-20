import { approver, record, type Config } from './config.ts';
import type { Store } from './store.ts';

const team = 'T0CUN9U5L0Y';
const owners = ['U0CTRVAE1AS', 'U0CV2PP6HCG'];

// Parse identifiers only. Never request a URL supplied in a message.
export function researchLink(config: Config, store: Store, session: string, link: string) {
  const binding = store.byThread(session);
  if (config.teamId !== team || !binding || binding.thread !== session || !config.approverUserIds
    || binding.key !== `${team}:${binding.channel}:${binding.root}`) return;
  const match = /^https:\/\/(?:kylesagenthome\.slack\.com\/archives|app\.slack\.com\/archives\/T0CUN9U5L0Y)\/([CGD][A-Z0-9]+)\/p(\d{10})(\d{6})(?:\?([^\s<>#]+))?$/.exec(link);
  if (!match) return;
  const channel = match[1]!;
  const query = new URLSearchParams(match[4]?.replaceAll('&amp;', '&'));
  const root = query.get('thread_ts') ?? `${match[2]}.${match[3]}`;
  if (!/^\d{10}\.\d{6}$/.test(root) || query.getAll('thread_ts').length > 1
    || query.getAll('cid').some(id => id !== channel)) return;
  const sender = owners.find(user => approver(config, team, user, binding.channel)
    && store.receivedLink(binding.key, user, link));
  if (sender) return { channel, ts: root, sender };
}

function audience(response: unknown, id: string, sender: string) {
  const info = record(record(response).channel);
  if (record(response).ok !== true || info.id !== id || info.context_team_id !== team) return;
  if (id.startsWith('D')) return info.is_im === true && info.user === sender ? 'direct' : undefined;
  if (info.is_member !== true || !['is_shared', 'is_org_shared', 'is_ext_shared', 'is_pending_ext_shared']
    .every(flag => info[flag] === false)) return;
  if (info.is_private === true && (info.is_channel === true || info.is_group === true || info.is_mpim === true)) return 'private';
  if (info.is_channel === true && info.is_private === false && !info.is_mpim && !info.is_group) return 'public';
}

type Members = (channel: string, cursor?: string) => Promise<unknown>;

async function participants(fetch: Members, channel: string) {
  const users = new Set<string>();
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = record(await fetch(channel, cursor));
    if (page.ok !== true || !Array.isArray(page.members) || !page.members.length) return;
    for (const user of page.members) {
      if (typeof user !== 'string' || !user) return;
      users.add(user);
    }
    const next = record(page.response_metadata).next_cursor;
    if (typeof next !== 'string' || seen.has(next) || seen.size >= 100) return;
    seen.add(next);
    cursor = next;
  } while (cursor);
  return users;
}

export async function canReadLink(info: (id: string) => Promise<unknown>, members: Members | undefined,
  current: string, target: string, sender: string) {
  // Same-channel history is already available via thread-replies.
  if (current === target) return true;
  const destination = audience(await info(current), current, sender);
  if (!destination) return false;
  const source = audience(await info(target), target, sender);
  if (source === 'public') return true;
  if (source !== 'private' || destination === 'public' || !members) return false;
  const allowed = await participants(members, target);
  if (!allowed?.has(sender)) return false;
  if (destination === 'direct') return true;
  const recipients = await participants(members, current);
  return !!recipients?.has(sender) && [...recipients].every(user => allowed.has(user));
}
