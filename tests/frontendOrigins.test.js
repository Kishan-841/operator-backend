import { test } from 'node:test';
import assert from 'node:assert/strict';
import { frontendOrigins } from '../src/utils/frontendOrigins.js';

test('FRONTEND_URL accepts one origin or a comma-separated list', () => {
  assert.deepEqual(frontendOrigins('https://op.crm.gazonindia.com'), ['https://op.crm.gazonindia.com']);
  assert.deepEqual(
    frontendOrigins(' https://op.crm.gazonindia.com/ , https://operator-frontend-lemon.vercel.app '),
    ['https://op.crm.gazonindia.com', 'https://operator-frontend-lemon.vercel.app'],
  );
  assert.deepEqual(frontendOrigins(''), ['http://localhost:3001']);
  assert.deepEqual(frontendOrigins(undefined), ['http://localhost:3001']);
});
