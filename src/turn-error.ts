import { record } from './config.ts';

const modelRejection = /The '[a-zA-Z0-9_.-]+' model is not supported when using Codex with a ChatGPT account\./;
const usageLimit = /\b(?:hit|reached) your usage limit\b/i;
// Only plain date/duration characters are copied into the public summary.
const retryAt = /\btry again (at|in) ([A-Za-z0-9 ,:]{1,60}?)(?:\.(?:\s|$)|$)/;

const safetyBlock = /\bblocked by our safety systems\b/i;

function hasCode(info: unknown, code: RegExp): boolean {
  if (typeof info === 'string') return code.test(info);
  return typeof info === 'object' && info !== null && Object.keys(info).some((key) => code.test(key));
}

function safetyBlockSummary(message: string, info: unknown): string | null {
  if (!hasCode(info, /^misalignment_?policy_?violation$/i) && !safetyBlock.test(message)) return null;
  return 'OpenAI safety systems blocked this request. Every new turn in this Codex thread is likely to be blocked too, so start a new Slack thread.';
}

function usageLimitSummary(message: string, info: unknown): string | null {
  const flagged = hasCode(info, /^usage_?limit_?exceeded$/i);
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
    ?? safetyBlockSummary(message, info)
    ?? 'No safe error description is available; inspect the saved session or local run history.';
  return { detail: message.slice(0, 8_000) || 'Agent turn failed without an error description.', summary };
}
