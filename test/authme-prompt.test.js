'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

// Default patterns mirror src/config.js. They are read from the source so a
// change there is covered without needing a full environment.
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'config.js'), 'utf8');
const registerMatch = source.match(/authmeRegisterRegex:[^\n]*\|\| '([^']+)'/);
const loginMatch = source.match(/authmeLoginRegex:[^\n]*\|\| '([^']+)'/);
assert.ok(registerMatch && loginMatch, 'default AuthMe regexes must be present in config.js');

// Evaluate the JS string literal escapes (\/ and \s) the same way the runtime does.
function unescapeJs(literal) {
  return literal.replace(/\\(.)/g, '$1');
}
const registerRegex = new RegExp(unescapeJs(registerMatch[1]), 'i');
const loginRegex = new RegExp(unescapeJs(loginMatch[1]), 'i');

test('default register regex matches the live MystroMC AuthMe prompt', () => {
  assert.equal(registerRegex.test('Please, register to the server with the command: /register <password> <ConfirmPassword>'), true);
  assert.equal(registerRegex.test('Please register to the server with /register <password> <ConfirmPassword>'), true);
  assert.equal(registerRegex.test('You must use /register to create an account'), true);
  assert.equal(registerRegex.test('Registration successful!'), false);
});

test('default login regex matches common AuthMe login prompts', () => {
  assert.equal(loginRegex.test('Please, login to the server with the command: /login <password>'), true);
  assert.equal(loginRegex.test('Please login with /login <password>'), true);
  assert.equal(loginRegex.test('Please log in to continue'), true);
  assert.equal(loginRegex.test('Use /login <password> to log in'), true);
  assert.equal(loginRegex.test('Login required'), true);
});

test('AuthMe regexes do not match ordinary player chat', () => {
  assert.equal(registerRegex.test('<Steve> hello everyone, how are you?'), false);
  assert.equal(loginRegex.test('<Alex> i am logging in later'), false);
});
