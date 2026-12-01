import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isOpen } from '../src/hours.ts';

const ist = (hhmm: string) => new Date(`2026-12-01T${hhmm}:00+05:30`);

test('11:00-23:00 in IST', () => {
  assert.ok(!isOpen('11:00-23:00', 'Asia/Kolkata', ist('10:59')));
  assert.ok(isOpen('11:00-23:00', 'Asia/Kolkata', ist('11:00')));
  assert.ok(isOpen('11:00-23:00', 'Asia/Kolkata', ist('22:59')));
  assert.ok(!isOpen('11:00-23:00', 'Asia/Kolkata', ist('23:00')));
});

test('overnight, multiple ranges, 24h and bad input', () => {
  assert.ok(isOpen('18:00-02:00', 'Asia/Kolkata', ist('01:30')));
  assert.ok(!isOpen('18:00-02:00', 'Asia/Kolkata', ist('03:00')));
  assert.ok(isOpen('11:00-15:00,18:00-23:00', 'Asia/Kolkata', ist('19:00')));
  assert.ok(!isOpen('11:00-15:00,18:00-23:00', 'Asia/Kolkata', ist('16:00')));
  assert.ok(isOpen('24h', 'Asia/Kolkata', ist('04:00')));
  assert.throws(() => isOpen('11-23', 'Asia/Kolkata'));
});
