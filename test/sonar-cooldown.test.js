'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCooldownTracker, formatRemaining, DEFAULT_COOLDOWN_MS } = require('../src/sonar-cooldown');

function tempFile(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sonar-cooldown-test-'));
  return path.join(dir, name || 'cooldown.json');
}

test('default cooldown is 3 minutes and formatRemaining is human readable', () => {
  assert.equal(DEFAULT_COOLDOWN_MS, 180000);
  assert.equal(formatRemaining(180000), '3m 00s');
  assert.equal(formatRemaining(179001), '3m 00s');
  assert.equal(formatRemaining(59000), '59s');
  assert.equal(formatRemaining(0), '0s');
  assert.equal(formatRemaining(-5000), '0s');
});

test('start blocks connections for the full window and expires afterwards', () => {
  let clock = 1000000;
  const file = tempFile();
  const tracker = createCooldownTracker({ filePath: file, now: () => clock });

  assert.equal(tracker.isActive(), false);
  const started = tracker.start(180000, { reason: 'verification failed', username: 'Bot_1', host: 'mc.example.net' });
  assert.equal(started.active, true);
  assert.equal(started.remainingMs, 180000);
  assert.equal(started.remaining, '3m 00s');
  assert.equal(started.reason, 'verification failed');
  assert.equal(started.username, 'Bot_1');
  assert.equal(started.host, 'mc.example.net');
  assert.equal(tracker.isActive(), true);
  assert.equal(tracker.getRemainingMs(), 180000);

  clock += 60000;
  assert.equal(tracker.getRemainingMs(), 120000);
  assert.equal(tracker.status().remaining, '2m 00s');

  clock += 119999;
  assert.equal(tracker.isActive(), true);
  assert.equal(tracker.getRemainingMs(), 1);

  clock += 1;
  assert.equal(tracker.isActive(), false);
  assert.equal(tracker.getRemainingMs(), 0);
  assert.equal(tracker.status().active, false);
  assert.equal(fs.existsSync(file), false);
});

test('a second failure during a cooldown never shortens the window', () => {
  let clock = 500000;
  const tracker = createCooldownTracker({ filePath: tempFile(), now: () => clock });
  tracker.start(180000, { reason: 'first' });
  clock += 30000;
  const second = tracker.start(180000, { reason: 'second' });
  assert.equal(second.remainingMs, 180000);
  assert.equal(second.reason, 'second');
  // A shorter cooldown request cannot reduce the active deadline either.
  clock += 10000;
  const third = tracker.start(5000, { reason: 'tiny' });
  assert.equal(third.remainingMs, 170000);
});

test('cooldown persists across tracker restarts and ignores mismatched or corrupt files', () => {
  let clock = 2000000;
  const file = tempFile();
  const first = createCooldownTracker({ filePath: file, now: () => clock });
  first.start(180000, { reason: 'kicked by server', username: 'Bot_2', host: 'mc.example.net' });

  clock += 40000;
  const second = createCooldownTracker({ filePath: file, now: () => clock });
  assert.equal(second.isActive(), true);
  assert.equal(second.getRemainingMs(), 140000);
  assert.equal(second.status().reason, 'kicked by server');

  // Expiry after a restart clears the file.
  clock += 140000;
  const third = createCooldownTracker({ filePath: file, now: () => clock });
  assert.equal(third.isActive(), false);
  assert.equal(fs.existsSync(file), false);

  // Corrupt file: ignore and remove it, never block forever.
  fs.writeFileSync(file, '{not json', 'utf8');
  const fourth = createCooldownTracker({ filePath: file, now: () => clock });
  assert.equal(fourth.isActive(), false);
  assert.equal(fs.existsSync(file), false);
});

test('zero or invalid duration disables the cooldown', () => {
  const tracker = createCooldownTracker({ filePath: tempFile() });
  assert.equal(tracker.start(0, { reason: 'disabled' }).active, false);
  assert.equal(tracker.start(-100, { reason: 'negative' }).active, false);
  assert.equal(tracker.start('nope', { reason: 'invalid' }).active, false);
  assert.equal(tracker.isActive(), false);
});

test('clear removes an active cooldown', () => {
  const file = tempFile();
  const tracker = createCooldownTracker({ filePath: file });
  tracker.start(180000, { reason: 'test' });
  assert.equal(tracker.isActive(), true);
  tracker.clear();
  assert.equal(tracker.isActive(), false);
  assert.equal(fs.existsSync(file), false);
});
