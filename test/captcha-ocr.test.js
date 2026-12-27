'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { recognizeCaptcha, captchaCandidates, ALPHABET, CAPTCHA_LENGTH } = require('../src/sonar-captcha');

const fixture = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', 'captcha', name));

test('captcha OCR resolves the low-chroma gradient case', () => {
  const result = recognizeCaptcha(fixture('cap_036.bin'));
  assert.equal(result.candidates[0].text, 'pujc');
  assert.ok(result.timing.total < 30000, 'OCR must fit inside the CAPTCHA window');
});

test('captcha OCR ranks the retry answer inside the top four', () => {
  const result = recognizeCaptcha(fixture('cap_010.bin'));
  assert.equal(result.candidates[0].text, 'cbfh');
  const top4 = result.candidates.slice(0, 4).map((c) => c.text);
  assert.deepEqual(top4.slice(0, 2), ['cbfh', 'ebfh']);
  assert.equal(new Set(top4).size, 4);
  for (const answer of top4) {
    assert.match(answer, /^[a-z]{3,4}$/);
    for (const ch of answer) assert.ok(ALPHABET.includes(ch), `unexpected letter ${ch}`);
  }
});

test('captcha OCR returns the human-readable answer for the real live map', () => {
  const top4 = captchaCandidates(fixture('live-map.bin'), 4);
  assert.equal(top4.length, 4);
  assert.ok(top4.includes('ateo'), `expected ateo in top four, got ${top4.join(', ')}`);
});

test('captcha OCR validates map data and returns four distinct candidates', () => {
  assert.throws(() => recognizeCaptcha(Buffer.alloc(CAPTCHA_LENGTH - 1)), /at least 16384 bytes/);
  const candidates = captchaCandidates(fixture('cap_010.bin'), 4);
  assert.equal(candidates.length, 4);
  assert.equal(new Set(candidates).size, 4);
});
