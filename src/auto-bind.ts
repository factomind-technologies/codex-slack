import { allowedDirectory, record, type Config } from './config.ts';

/** Bind mentioned, workspace-internal channels to autoBindCwd. Explicit bindings always win. */
export class AutoBind {
  private checked = new Map<string, { internal: boolean; expires: number }>();
  private bound = new Set<string>();
  constructor(private config: Config, private info: (channel: string) => Promise<unknown>,
    private ttl = 10 * 60_000, private now = Date.now) {}

  /** Returns true when the channel is (still) auto-bound after this call. */
  async prepare(team: unknown, channel: unknown): Promise<boolean> {
    const cwd = this.config.autoBindCwd;
    if (!cwd || team !== this.config.teamId || typeof channel !== 'string' || !/^[CG][A-Z0-9]+$/.test(channel)) return false;
    if (Object.hasOwn(this.config.channels, channel) && !this.bound.has(channel)) return false;
    let resolved: string | undefined;
    if (await this.internal(channel)) {
      try { resolved = allowedDirectory(this.config.root, cwd); }
      catch { console.error('autoBindCwd is unavailable or outside the configured root.'); }
    }
    // Re-check on the event loop: an explicit binding may have been saved during the lookup.
    if (Object.hasOwn(this.config.channels, channel) && !this.bound.has(channel)) return false;
    if (!resolved) {
      if (this.bound.delete(channel)) delete this.config.channels[channel];
      return false;
    }
    this.config.channels[channel] = { cwd: resolved };
    this.bound.add(channel);
    return true;
  }

  /** Slack Connect, org-shared, DM, and unverifiable channels are never auto-bound. */
  private async internal(channel: string): Promise<boolean> {
    const cached = this.checked.get(channel);
    if (cached && cached.expires > this.now()) return cached.internal;
    let response: Record<string, unknown>;
    try { response = record(await this.info(channel)); }
    catch { console.error('Could not verify a channel for automatic binding; it was not bound.'); return false; }
    const info = record(response.channel);
    if (response.ok === false || info.id !== channel) return false;
    // Unknown shapes fail closed: the sharing flags must be present and false.
    const internal = info.is_ext_shared === false && info.is_shared === false
      && ['is_org_shared', 'is_pending_ext_shared', 'is_im', 'is_mpim', 'is_archived'].every(field => info[field] !== true);
    this.checked.set(channel, { internal, expires: this.now() + this.ttl });
    return internal;
  }
}
