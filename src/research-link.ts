import { approver, record, type Config } from './config.ts';
import type { Store } from './store.ts';

// A one-way read from the reviewed public HL ALO project into Hermes management.
// Never infer workspace membership from a URL, or use the URL as a network target.
const team = 'T0CUN9U5L0Y';
const management = 'C0CV2SE6TTJ';
const project = 'C0CTZT7MAHZ';
const owners = ['U0CTRVAE1AS', 'U0CV2PP6HCG'];

export function researchLink(config: Config, store: Store, session: string, link: string) {
  const binding = store.byThread(session);
  if (config.teamId !== team || !binding || binding.thread !== session || binding.channel !== management
    || binding.key !== `${team}:${management}:${binding.root}`) return;
  const match = /^https:\/\/(?:kylesagenthome\.slack\.com\/archives|app\.slack\.com\/archives\/T0CUN9U5L0Y)\/C0CTZT7MAHZ\/p(\d{10})(\d{6})(?:\?thread_ts=(\d{10}\.\d{6})(?:(?:&|&amp;)cid=C0CTZT7MAHZ)?)?$/.exec(link);
  if (!match || !config.approverUserIds || !owners.some(user =>
    approver(config, team, user, management) && store.receivedLink(binding.key, user, link))) return;
  return { channel: project, ts: match[3] ?? `${match[1]}.${match[2]}` };
}

export function internalChannel(response: unknown, id: string) {
  const info = record(record(response).channel);
  return record(response).ok === true && info.id === id && info.context_team_id === team
    && info.is_channel === true && info.is_member === true
    && (id !== project || (info.is_private === false && info.name === 'r-hl-alo-replication'))
    && ['is_shared', 'is_org_shared', 'is_ext_shared', 'is_pending_ext_shared', 'is_archived']
      .every(flag => info[flag] === false);
}
