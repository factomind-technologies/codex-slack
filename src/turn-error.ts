import { record } from './config.ts';

const modelRejection = /The '[a-zA-Z0-9_.-]+' model is not supported when using Codex with a ChatGPT account\./;
const usageLimit = /\b(?:hit|reached) your usage limit\b/i;
// Only plain date/duration characters are copied into the public summary.
const retryAt = /\btry again (at|in) ([A-Za-z0-9 ,:]{1,60}?)(?:\.(?:\s|$)|$)/;

function usageLimitSummary(message: string, info: unknown): string | null {
  const flagged = typeof info === 'string' && /^usage_?limit_?exceeded$/i.test(info)
    || (typeof info === 'object' && info !== null && Object.keys(info).some((key) => /^usage_?limit_?exceeded$/i.test(key)));
  if (!flagged && !usageLimit.test(message)) return null;
  const retry = retryAt.exec(message);
  if (!retry) return 'Codex usage limit reached.';
  const when = (retry[2] ?? '').trim();
  if (retry[1] === 'in') return `Codex usage limit reached; try again in ${when}.`;
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'unknown';
  return `Codex usage limit reached; try again at ${when} (bridge host time zone: ${zone}).`;
}

/** Full details stay in private run history; public diagnostics use known safe wording. */
export function turnError(turn: Record<string, unknown>): { detail: string; summary: string } {
  const error = record(turn.error);
  const message = typeof error.message === 'string' ? error.message : '';
  const info = error.codexErrorInfo ?? error.codex_error_info;
  const summary = modelRejection.exec(message)?.[0]
    ?? usageLimitSummary(message, info)
    ?? 'No safe error description is available; inspect the saved session or local run history.';
  return { detail: message.slice(0, 8_000) || 'Agent turn failed without an error description.', summary };
}
