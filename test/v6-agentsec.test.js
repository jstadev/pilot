// Round 6 proof: redact masks the token shapes (src/redact.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../src/redact.js';

test('v6-8 redact masks Slack client tokens, Shopify, DigitalOcean and .env secret lines', () => {
  const cases = ['xoxc-1234567890-1234567890-1234567890-abcdef0123456789abcdef0123456789abcdef0123456789',
    `shpat_${'0123456789abcdef'.repeat(2)}`, `dop_v1_${'0123456789abcdef'.repeat(4)}`];
  for (const v of cases) assert.equal(redact(`token ${v} end`), `token [redacted] end`, v);
  assert.equal(redact('SECRET=Zx9!qLm2#Rt7'), 'SECRET=[redacted]');
  assert.equal(redact('STRIPE_SECRET_KEY: "abcd1234"'), 'STRIPE_SECRET_KEY: "[redacted]"');
  assert.equal(redact('set API_KEY=abcd1234 now'), 'set API_KEY=[redacted] now');
  for (const plain of ['MAX_TOKENS=4096 and TOKEN_COUNT=5', 'The SECRET of success']) assert.equal(redact(plain), plain);
});

