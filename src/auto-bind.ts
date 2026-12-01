import { allowedDirectory, record, type Config } from './config.ts';
import type { Store } from './store.ts';

type Verdict = 'internal' | 'refused' | 'unknown';

/** Bind mentioned, workspace-internal channels to autoBindCwd. Explicit and saved bindings always win. */
export class AutoBind {
  private checked = new Map<string, { verdict: Verdict; expires: number }>();
  private bound = new Set<string>();
  constructor(private config: Config, private store: Pick<Store, 'overrides' | 'channelSetups'>,
    private info: (channel: string) => Promise<unknown>, private ttl = 10 * 60_000, private now = Date.now) {}

  /** Returns true when the channel is (still) auto-bound after this call. */
  async prepare(team: unknown, channel: unknown): Promise<boolean> {
    const cwd = this.config.autoBindCwd;
    if (!cwd || team !== this.config.teamId || typeof channel !== 'string' || !/^[CG][A-Z0-9]+$/.test(channel)) return false;
    if (this.explicit(channel)) return false;
    const verdict = await this.verdict(channel);
    // Re-check on the event loop: an explicit binding may have been saved during the lookup.
    if (this.explicit(channel)) return false;
    // A transient lookup failure keeps an existing auto-binding but never creates one.
    if (verdict === 'unknown') return this.bound.has(channel);
    let resolved: string | undefined;
    if (verdict === 'internal') {
      try { resolved = allowedDirectory(this.config.root, cwd); }
      catch { console.error('autoBindCwd is unavailable or outside the configured root.'); }
    }
    if (!resolved) {
      if (this.bound.delete(channel)) delete this.config.channels[channel];
      return false;
    }
    this.config.channels[channel] = { cwd: resolved };
    this.bound.add(channel);
    return true;
  }

  /** Configured, restored, or saved (even if unrestorable) bindings are never taken over. */
  private explicit(channel: string): boolean {
    if (Object.hasOwn(this.config.channels, channel) && !this.bound.has(channel)) return true;
    const team = this.config.teamId;
    return this.store.overrides(team).some(row => row.channel === channel)
      || this.store.channelSetups(team).some(setup => setup.channel === channel && setup.cwd);
  }

  /** Slack Connect, org-shared, archived, DM, and missing channels are refused; anything unverifiable is unknown. */
  private async verdict(channel: string): Promise<Verdict> {
    const cached = this.checked.get(channel);
    if (cached && cached.expires > this.now()) return cached.verdict;
    let response: Record<string, unknown>;
    try { response = record(await this.info(channel)); }
    catch (error) {
      // The Slack client throws for ok:false responses; only a missing channel is a definite answer.
      if (record(record(error).data).error === 'channel_not_found') return this.remember(channel, 'refused');
      console.error('Could not verify a channel for automatic binding.');
      return 'unknown';
    }
    if (response.ok === false) return response.error === 'channel_not_found' ? this.remember(channel, 'refused') : 'unknown';
    const info = record(response.channel);
    if (info.id !== channel) return 'unknown';
    if (['is_ext_shared', 'is_shared', 'is_org_shared', 'is_pending_ext_shared', 'is_im', 'is_mpim', 'is_archived'].some(field => info[field] === true)) {
      return this.remember(channel, 'refused');
    }
    // Unknown shapes fail closed: the sharing flags must be present and false.
    return info.is_ext_shared === false && info.is_shared === false ? this.remember(channel, 'internal') : 'unknown';
  }
  private remember(channel: string, verdict: Verdict): Verdict {
    this.checked.set(channel, { verdict, expires: this.now() + this.ttl });
    return verdict;
  }
}
