// src/sonar-cooldown.js
// A shared cooldown guard for Sonar verification attempts.
//
// After a failed verification session or a server kick, making another
// connection too soon can get the username and IP rate-limited or blacklisted
// by Sonar. This tracker enforces one cooldown window across automatic
// reconnects and manual dashboard connects, and persists the deadline to a
// small JSON file so restarting the dashboard does not bypass it.

'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_COOLDOWN_MS = 180000; // 3 minutes

function emptyEntry() {
  return {
    until: 0,
    setAt: 0,
    durationMs: 0,
    reason: '',
    username: '',
    host: '',
  };
}

function formatRemaining(ms) {
  const totalSeconds = Math.max(0, Math.ceil((Number(ms) || 0) / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
  return `${seconds}s`;
}

function createCooldownTracker({
  filePath = null,
  defaultMs = DEFAULT_COOLDOWN_MS,
  now = () => Date.now(),
  logger = null,
} = {}) {
  let entry = emptyEntry();

  const warn = (message) => {
    try {
      if (logger && typeof logger.warn === 'function') logger.warn(message);
    } catch { /* logging must never break the guard */ }
  };

  const removeFile = () => {
    if (!filePath) return;
    try {
      fs.rmSync(filePath, { force: true });
    } catch (err) {
      warn(`[sonar-cooldown] Could not remove ${filePath}: ${err && err.message ? err.message : err}`);
    }
  };

  const writeFile = () => {
    if (!filePath) return;
    const tmp = `${filePath}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(entry, null, 2), 'utf8');
      fs.renameSync(tmp, filePath);
    } catch (err) {
      warn(`[sonar-cooldown] Could not save ${filePath}: ${err && err.message ? err.message : err}`);
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    }
  };

  const expireIfDone = () => {
    if (entry.until > 0 && entry.until <= now()) {
      entry = emptyEntry();
      removeFile();
      return true;
    }
    return false;
  };

  const load = () => {
    if (!filePath) return;
    try {
      if (!fs.existsSync(filePath)) return;
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const until = Number(parsed && parsed.until);
      if (Number.isFinite(until) && until > 0) {
        entry = {
          until,
          setAt: Number(parsed.setAt) || 0,
          durationMs: Number(parsed.durationMs) || 0,
          reason: typeof parsed.reason === 'string' ? parsed.reason : '',
          username: typeof parsed.username === 'string' ? parsed.username : '',
          host: typeof parsed.host === 'string' ? parsed.host : '',
        };
      } else {
        removeFile();
        return;
      }
      if (entry.until <= now()) {
        entry = emptyEntry();
        removeFile();
      }
    } catch (err) {
      warn(`[sonar-cooldown] Ignoring unreadable cooldown file ${filePath}: ${err && err.message ? err.message : err}`);
      entry = emptyEntry();
      removeFile();
    }
  };

  load();

  const status = () => {
    expireIfDone();
    const remainingMs = entry.until > 0 ? Math.max(0, entry.until - now()) : 0;
    const active = remainingMs > 0;
    return {
      active,
      until: active ? new Date(entry.until).toISOString() : null,
      untilMs: active ? entry.until : null,
      remainingMs: active ? remainingMs : 0,
      remainingSeconds: active ? Math.ceil(remainingMs / 1000) : 0,
      remaining: active ? formatRemaining(remainingMs) : '0s',
      durationMs: active ? entry.durationMs : 0,
      reason: active ? entry.reason : '',
      username: active ? entry.username : '',
      host: active ? entry.host : '',
    };
  };

  const start = (durationMs, { reason = '', username = '', host = '' } = {}) => {
    const ms = Number(durationMs);
    if (!Number.isFinite(ms) || ms <= 0) return status();
    expireIfDone();
    const startedAt = now();
    // Never shorten an existing cooldown that still has longer to run.
    const until = Math.max(entry.until || 0, startedAt + Math.floor(ms));
    entry = {
      until,
      setAt: startedAt,
      durationMs: until - startedAt,
      reason: String(reason || '').slice(0, 240),
      username: String(username || '').slice(0, 32),
      host: String(host || '').slice(0, 120),
    };
    writeFile();
    return status();
  };

  const clear = () => {
    entry = emptyEntry();
    removeFile();
  };

  const getRemainingMs = () => {
    expireIfDone();
    return entry.until > 0 ? Math.max(0, entry.until - now()) : 0;
  };

  const isActive = () => getRemainingMs() > 0;

  return {
    defaultMs,
    start,
    clear,
    getRemainingMs,
    isActive,
    status,
    formatRemaining,
  };
}

module.exports = { createCooldownTracker, formatRemaining, DEFAULT_COOLDOWN_MS };
