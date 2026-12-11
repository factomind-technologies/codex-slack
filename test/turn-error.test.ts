import { test } from 'node:test';
import assert from 'node:assert/strict';
import { turnError } from '../src/turn-error.ts';

test('nested provider model rejection gets a safe public diagnostic', () => {
  const message = JSON.stringify({ type: 'error', status: 400, error: {
    type: 'invalid_request_error', message: "The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account.",
  } });
  const error = turnError({ error: { message } });
  assert.equal(error.detail, message);
  assert.equal(error.summary, "The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account.");
});

test('arbitrary provider text stays private and missing error has a history fallback', () => {
  const error = turnError({ error: { message: 'Bearer secret-test-token' } });
  assert.equal(error.detail, 'Bearer secret-test-token');
  assert.ok(!error.summary.includes('secret-test-token'));
  assert.match(turnError({}).detail, /without an error description/);
});

test('usage limit gets a safe public diagnostic with the retry time', () => {
  const message = 'You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 10th, 2026 4:35 PM.';
  const error = turnError({ error: { message, codexErrorInfo: 'usageLimitExceeded' } });
  assert.match(error.summary, /^Codex usage limit reached; try again at Dec 10th, 2026 4:35 PM \(bridge host time zone: .+\)\.$/);
  assert.ok(!error.summary.includes('chatgpt.com'));
  assert.equal(error.detail, message);
});

test('usage limit with a relative retry time or only the error code', () => {
  assert.equal(turnError({ error: { message: 'You have reached your usage limit. Try again later, or try again in 2 days 3 hours.' } }).summary,
    'Codex usage limit reached; try again in 2 days 3 hours.');
  assert.equal(turnError({ error: { message: 'quota', codex_error_info: 'usage_limit_exceeded' } }).summary, 'Codex usage limit reached.');
  assert.equal(turnError({ error: { message: 'x', codexErrorInfo: { usageLimitExceeded: {} } } }).summary, 'Codex usage limit reached.');
});

test('usage limit retry text with unexpected characters is not copied', () => {
  const error = turnError({ error: { message: 'You hit your usage limit; try again at <https://evil.example/token=abc>.' } });
  assert.equal(error.summary, 'Codex usage limit reached.');
});

test('safety-system block tells the user to start a new thread', () => {
  const message = 'This request was blocked by our safety systems. Reason: Potentially unintended activity.';
  const expected = /^OpenAI safety systems blocked this request\..*start a new Slack thread\.$/;
  assert.match(turnError({ error: { message, codexErrorInfo: 'misalignmentPolicyViolation' } }).summary, expected);
  assert.match(turnError({ error: { message: 'x', codex_error_info: 'misalignment_policy_violation' } }).summary, expected);
  assert.match(turnError({ error: { message } }).summary, expected);
  assert.ok(!turnError({ error: { message } }).summary.includes('Potentially'));
});
