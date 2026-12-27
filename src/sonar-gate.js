// src/sonar-gate.js
// Performs Sonar's verification checks on a raw Minecraft protocol client.
//
// Sonar puts a new player in a verification world before letting them join the
// real server. A normal Mineflayer client cannot answer those checks because
// they need exact low-level replies and physics. This gate connects with the
// raw minecraft-protocol Client (no automatic plugins), passes the checks, and
// then lets Mineflayer reconnect. Sonar caches the verified username + IP pair,
// so the next connection goes straight through.
//
// Target protocol: Minecraft 1.21.4 (protocol 769), Sonar 2.1.x.
//
// Checks handled, in order:
//   1. Login / configuration (settings + vanilla brand, keep-alive, finish).
//   2. Gravity and collision platform (two teleports, fall ticks, land).
//   3. Protocol ping, held-item slot echo, swing-arm echo.
//   4. Boat (steer + move + look), minecart (look), final movement.
//   5. Map CAPTCHA: OCR the 128x128 map in pure JS, answer in chat, retry
//      with the next candidate after each wrong-answer message (up to 4).

'use strict';

const net = require('net');
const Client = require('minecraft-protocol/src/client');
const { nameToMcOfflineUUID } = require('minecraft-protocol/src/datatypes/uuid');
const states = require('minecraft-protocol/src/states');
const minecraftData = require('minecraft-data');
const { recognizeCaptcha, MAX_ANSWERS } = require('./sonar-captcha');

const SUPPORTED_VERSION = '1.21.4';
const GRAVITY_FACTOR = Math.fround(0.98);
const BOAT_GRAVITY = 0.03999999910593033;
const SPAWN_X = 8;
const SPAWN_Z = 8;

// Number of vehicle input rounds. Sonar's default minimum-packets is 2, so the
// third round triggers the next state. Extra rounds are harmless: after the
// state change Sonar ignores vehicle packets until its keep-alive is echoed.
const VEHICLE_ROUNDS = 8;

// Sonar's default max-tries is 3, so four total guesses are tolerated before
// the server disconnects with "failed CAPTCHA too often". Keep a heartbeat
// position packet under one second so the verification read timeout stays fresh
// while OCR runs and keep-alives are answered.
const CAPTCHA_ATTEMPTS = Math.min(4, MAX_ANSWERS || 4);
const CAPTCHA_HEARTBEAT_MS = 900;
const CAPTCHA_MAP_BYTES = 128 * 128;

// How long to wait after the first play-state teleport for Sonar's second
// fall-start teleport. Verification sends both in one burst; a single spawn
// teleport with no follow-up means the connection skipped verification
// (username+IP already in Sonar's verified database, or verification timing
// set to DURING_ATTACK).
const BYPASS_DETECT_MS = 1200;

// Sonar 2.1.55 BlockType values for Minecraft 1.21.4 and their collision height.
// Keys are block state IDs from the multi_block_change packet.
const BLOCK_HEIGHTS = new Map([
  [8163, 0.75], // enchanting_table
  [11293, 0.1875], // iron_trapdoor
  [8185, 0.8125], // end_portal_frame
  [10006, 0.375], // daylight_detector
  [8696, 1.5], // cobblestone_wall
  [12110, 0.5], // stone_slab
  [11607, 0.0625], // white_carpet
]);

const SUCCESS_TEXT = /successfully passed the verification|now able to play|has been verified successfully|verification (?:was )?successful/i;
const FAILED_TEXT = /failed (?:the )?(?:bot )?verification|bot check failed|failed verification/i;
const CAPTCHA_TEXT = /enter the text in chat|displayed on the map|solve the captcha/i;

class SonarGateError extends Error {
  constructor(message, { code = 'SONAR_GATE_FAILED', stage, reason, detail } = {}) {
    super(message);
    this.name = 'SonarGateError';
    this.code = code;
    this.stage = stage;
    this.reason = reason;
    this.detail = detail;
  }
}

function fallDistanceForTicks(ticks) {
  let motionY = 0;
  let fallDistance = 0;
  for (let i = 0; i < ticks; i++) {
    motionY = (motionY - 0.1) * GRAVITY_FACTOR;
    fallDistance += Math.abs(motionY);
  }
  return { motionY, fallDistance };
}

// Sonar chooses dynamicSpawnY = platformY + ceil(fallDistance(maxTicks)).
// Its configured maxTicks can be recovered from that offset. If several tick
// counts give the same offset (only the smallest values do), choose the largest
// so a collision is never sent too early.
function inferMaxMovementTicks(offset) {
  if (!Number.isFinite(offset) || offset < 1) return null;
  let motionY = 0;
  let fallDistance = 0;
  let best = null;
  for (let ticks = 1; ticks <= 64; ticks++) {
    motionY = (motionY - 0.1) * GRAVITY_FACTOR;
    fallDistance += Math.abs(motionY);
    const rounded = Math.ceil(fallDistance);
    if (rounded === offset) best = ticks;
    else if (rounded > offset) break;
  }
  return best;
}

function blockHeightForState(stateId) {
  const height = BLOCK_HEIGHTS.get(Number(stateId));
  return height === undefined ? null : height;
}

// Collect readable text from a chat component, plain string or NBT tree.
function readableText(value, out = [], depth = 0) {
  if (value === null || value === undefined || depth > 30) return out;
  if (typeof value === 'string') {
    out.push(value);
    return out;
  }
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') return out;
  if (Array.isArray(value)) {
    for (const item of value) readableText(item, out, depth + 1);
    return out;
  }
  if (typeof value !== 'object') return out;
  if (typeof value.text === 'string') out.push(value.text);
  if (typeof value.translate === 'string') out.push(value.translate);
  if (typeof value.value === 'string' && (value.type === 'string' || !value.text)) out.push(value.value);
  for (const key of Object.keys(value)) {
    const child = value[key];
    if (child && typeof child === 'object') readableText(child, out, depth + 1);
  }
  return out;
}

function cleanText(value) {
  const COLOR_WORDS = new Set([
    'black', 'dark_blue', 'dark_green', 'dark_aqua', 'dark_red', 'dark_purple', 'gold',
    'gray', 'dark_gray', 'blue', 'green', 'aqua', 'red', 'light_purple', 'yellow', 'white',
    'bold', 'italic', 'underlined', 'strikethrough', 'obfuscated', 'reset',
  ]);
  const parts = readableText(value)
    .map((part) => String(part).replace(/\u00a7[0-9a-fk-orx]/gi, '').trim())
    .filter((part) => part && !COLOR_WORDS.has(part.toLowerCase()) && part !== 'compound' && part !== 'list' && part !== 'string');
  const joined = [...new Set(parts)].join(' ').replace(/\s+/g, ' ').trim();
  return joined || (typeof value === 'string' ? value.trim() : '');
}

function buildBrandPayload(brand) {
  const name = Buffer.from(String(brand || 'vanilla'), 'utf8').subarray(0, 120);
  return Buffer.concat([Buffer.from([name.length]), name]);
}

function resolveTeleport(packet, previous) {
  const flags = packet.flags && typeof packet.flags === 'object' ? packet.flags : {};
  const base = previous || { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 };
  return {
    x: flags.x ? base.x + packet.x : packet.x,
    y: flags.y ? base.y + packet.y : packet.y,
    z: flags.z ? base.z + packet.z : packet.z,
    yaw: flags.yaw ? base.yaw + packet.yaw : packet.yaw,
    pitch: flags.pitch ? base.pitch + packet.pitch : packet.pitch,
  };
}

function runSonarGate({
  host,
  port,
  username,
  version = SUPPORTED_VERSION,
  timeoutMs = 20000,
  brand = 'vanilla',
  logger = console,
  onStage = () => {},
  signal,
} = {}) {
  return new Promise((resolve, reject) => {
    let finished = false;
    let client = null;
    let socket = null;
    let timeoutTimer = null;
    let gravityTimer = null;
    let captchaTimer = null;
    let bypassTimer = null;
    let stageName = 'starting';
    let loginAcknowledged = false;

    const safeLog = (level, message) => {
      try {
        const fn = logger && logger[level];
        if (typeof fn === 'function') fn(message);
      } catch { /* logging must never break the gate */ }
    };
    const debug = (message) => safeLog('debug', message);
    const emitStage = (payload) => {
      try { onStage(payload); } catch { /* dashboard status is best effort */ }
    };

    const cleanup = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (gravityTimer) clearTimeout(gravityTimer);
      if (bypassTimer) clearTimeout(bypassTimer);
      if (captchaTimer) clearInterval(captchaTimer);
      timeoutTimer = null;
      gravityTimer = null;
      bypassTimer = null;
      captchaTimer = null;
      if (signal) signal.removeEventListener('abort', onAbort);
      if (client) {
        try { client.removeAllListeners(); } catch { /* ignore */ }
        // Keep a no-op error listener so a late socket error cannot become
        // an unhandled EventEmitter error after settling.
        try { client.on('error', () => {}); } catch { /* ignore */ }
      }
      if (socket) {
        try { socket.destroy(); } catch { /* ignore */ }
      }
      if (client && client.socket && client.socket !== socket) {
        try { client.socket.destroy(); } catch { /* ignore */ }
      }
    };

    const setStage = (name, message, extra = {}) => {
      if (finished) return;
      stageName = name;
      safeLog(name === 'failed' ? 'error' : 'info', message);
      emitStage({ phase: name, message, ...extra });
    };

    const fail = (name, message, { code = 'SONAR_GATE_FAILED', detail } = {}) => {
      if (finished) return;
      const stage = name || stageName;
      const text = `Sonar gate failed at ${stage}: ${message}${detail && !String(message).includes(String(detail)) ? ` (${detail})` : ''}`;
      stageName = stage;
      safeLog('error', text);
      emitStage({ phase: 'failed', stage, message: text, code, reason: message, detail });
      finished = true;
      cleanup();
      reject(new SonarGateError(text, { code, stage, reason: message, detail }));
    };

    function onAbort() {
      fail(stageName, 'verification was cancelled.', { code: 'SONAR_GATE_ABORTED' });
    }

    const finishSuccess = ({ method, message, transfer }) => {
      if (finished) return;
      const text = method === 'transfer'
        ? `Sonar gate passed: transferred to ${transfer.host}:${transfer.port}.`
        : `Sonar gate passed: ${message || 'verification accepted'}`;
      stageName = 'success';
      safeLog('info', text);
      emitStage({ phase: 'success', message: text, method, ...(transfer ? { transfer } : {}) });
      finished = true;
      cleanup();
      resolve({ ok: true, method, message: message || '', ...(transfer ? { transfer } : {}) });
    };

    const safeWrite = (name, params) => {
      if (finished) return false;
      debug(`[sonar-gate] -> ${client.state}.${name}`);
      try {
        client.write(name, params);
        return true;
      } catch (err) {
        fail(stageName, `could not send ${name}: ${err && err.message ? err.message : err}`);
        return false;
      }
    };

    if (signal && signal.aborted) {
      fail('starting', 'verification was cancelled.', { code: 'SONAR_GATE_ABORTED' });
      return;
    }

    timeoutTimer = setTimeout(() => {
      fail(stageName, `timed out after ${timeoutMs} ms waiting for Sonar verification.`, { code: 'SONAR_GATE_TIMEOUT' });
    }, timeoutMs);
    if (timeoutTimer.unref) timeoutTimer.unref();

    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    let mcData;
    try {
      mcData = minecraftData(version);
    } catch (err) {
      fail('initializing', `unknown Minecraft version ${version}: ${err && err.message ? err.message : err}`);
      return;
    }
    if (!mcData || !mcData.version) {
      fail('initializing', `unsupported Minecraft version ${version}.`);
      return;
    }
    if (mcData.version.minecraftVersion !== SUPPORTED_VERSION) {
      fail('initializing', `this gate supports Minecraft ${SUPPORTED_VERSION}, but MC_VERSION is ${mcData.version.minecraftVersion}.`, { code: 'SONAR_GATE_UNSUPPORTED_VERSION' });
      return;
    }
    if (!host || !Number.isInteger(Number(port)) || Number(port) < 1 || Number(port) > 65535) {
      fail('initializing', `invalid server address ${host}:${port}.`);
      return;
    }
    if (!username) {
      fail('initializing', 'no username was provided.');
      return;
    }

    const protocolVersion = mcData.version.version;
    const serverPort = Number(port);
    const offlineUuid = nameToMcOfflineUUID(username);

    // ---- Gate state -------------------------------------------------------

    const gravity = {
      first: null,
      second: null,
      block: null,
      started: false,
      responsesSent: false,
    };

    const protocolCheck = {
      pings: 0,
      heldEchoed: false,
      armReplied: false,
    };

    const vehicle = {
      state: 'idle', // idle, boat_spawned, in_boat, boat_removed, after_boat, minecart_spawned, in_minecart, minecart_removed, after_minecart, final_sent
      id: null,
      x: SPAWN_X,
      z: SPAWN_Z,
      boatY: null,
      boatMotion: 0,
      boatRoundsSent: false,
      minecartRoundsSent: false,
    };

    const captcha = {
      started: false,
      mapData: null,
      mapMeta: null,
      promptReceived: false,
      promptText: '',
      ocrDone: false,
      candidates: [],
      answerIndex: -1,
      awaitingAnswer: false,
      heartbeatSent: 0,
      // Position reported by the CAPTCHA teleport; heartbeat position packets
      // reuse it so Sonar's countdown sees a valid, stationary player.
      position: { x: SPAWN_X, y: 64, z: SPAWN_Z, yaw: 0, pitch: 0 },
    };

    // ---- Packet sending helpers ------------------------------------------

    const sendConfigSettings = () => {
      safeWrite('settings', {
        locale: 'en_us',
        viewDistance: 8,
        chatFlags: 0,
        chatColors: true,
        skinParts: 127,
        mainHand: 1,
        enableTextFiltering: false,
        enableServerListing: true,
        particleStatus: 'all',
      });
      safeWrite('custom_payload', {
        channel: 'minecraft:brand',
        data: buildBrandPayload(brand),
      });
    };

    const handleTransfer = (packet) => {
      const transferHost = String(packet && packet.host ? packet.host : '').trim() || host;
      const rawPort = Number(packet && packet.port);
      const transferPort = Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : serverPort;
      finishSuccess({
        method: 'transfer',
        message: `server transferred the connection to ${transferHost}:${transferPort}.`,
        transfer: { host: transferHost, port: transferPort },
      });
    };

    const handleDisconnect = (reason, source) => {
      const text = cleanText(reason);
      const where = source === 'login' ? 'during login' : source === 'configuration' ? 'during configuration' : 'during verification';
      if (SUCCESS_TEXT.test(text) && !FAILED_TEXT.test(text)) {
        finishSuccess({ method: 'kick', message: text });
        return;
      }
      if (captcha.started && /captcha/i.test(text)) {
        fail('captcha', `Sonar rejected the map CAPTCHA: ${text}`, {
          code: 'SONAR_GATE_CAPTCHA_REJECTED',
          reason: text || 'disconnected',
        });
        return;
      }
      const message = text
        ? `Sonar rejected the connection ${where}: ${text}`
        : `Sonar closed the connection ${where} without a readable reason.`;
      fail(stageName, message, { code: 'SONAR_GATE_REJECTED', reason: text || 'disconnected' });
    };

    // ---- Gravity / collision check ---------------------------------------

    const startGravityCheck = () => {
      if (finished || gravity.responsesSent) return;
      if (!gravity.first || !gravity.second) return;
      gravity.responsesSent = true;

      const firstPacket = gravity.first;
      const secondPacket = gravity.second;
      const firstPos = resolveTeleport(firstPacket, null);
      const secondPos = resolveTeleport(secondPacket, firstPos);
      const dynamicY = secondPos.y;
      const block = gravity.block;
      let platformY = null;
      let blockHeight = null;
      let maxTicks = null;

      if (block) {
        platformY = block.platformY;
        blockHeight = block.blockHeight;
        const offset = dynamicY - platformY;
        maxTicks = inferMaxMovementTicks(offset);
        if (!maxTicks) {
          debug(`[sonar-gate] Could not infer gravity ticks from offset ${offset}; using 8.`);
          maxTicks = 8;
        }
      } else {
        maxTicks = 8;
      }

      const fallTicks = block ? Math.max(0, maxTicks - 1) : maxTicks;
      setStage('gravity', `[sonar-gate] Gravity/collision check: spawn Y=${dynamicY}${block ? `, platform Y=${platformY}, block height=${blockHeight}` : ', no collision platform'}, fall ticks=${fallTicks}, collision=${block ? 'yes' : 'no'}.`);

      // Both teleports are followed by position-and-rotation packets. The first
      // position comes before the second teleport confirmation; the second is
      // the synchronizing packet after the second confirmation.
      safeWrite('teleport_confirm', { teleportId: firstPacket.teleportId });
      safeWrite('position_look', {
        x: firstPos.x, y: firstPos.y, z: firstPos.z,
        yaw: firstPos.yaw, pitch: firstPos.pitch, flags: { onGround: false },
      });
      safeWrite('teleport_confirm', { teleportId: secondPacket.teleportId });
      // First position after the second teleport syncs Sonar's Y coordinate.
      safeWrite('position_look', {
        x: SPAWN_X, y: dynamicY, z: SPAWN_Z,
        yaw: secondPos.yaw, pitch: secondPos.pitch, flags: { onGround: false },
      });
      safeWrite('tick_end', {});
      // Second position at the same Y (deltaY 0) tells Sonar the client can fall.
      safeWrite('position_look', {
        x: SPAWN_X, y: dynamicY, z: SPAWN_Z,
        yaw: secondPos.yaw, pitch: secondPos.pitch, flags: { onGround: false },
      });
      safeWrite('tick_end', {});
      if (finished) return;

      let deltaY = 0;
      let y = dynamicY;
      for (let tick = 0; tick < fallTicks; tick++) {
        deltaY = (deltaY - 0.08) * GRAVITY_FACTOR;
        y += deltaY;
        safeWrite('position_look', {
          x: SPAWN_X, y, z: SPAWN_Z,
          yaw: secondPos.yaw, pitch: secondPos.pitch, flags: { onGround: false },
        });
        safeWrite('tick_end', {});
        if (finished) return;
      }

      if (block) {
        const collisionY = platformY + blockHeight;
        safeWrite('position_look', {
          x: SPAWN_X, y: collisionY, z: SPAWN_Z,
          yaw: secondPos.yaw, pitch: secondPos.pitch, flags: { onGround: true },
        });
      }
    };

    const scheduleGravityStart = () => {
      if (finished || gravity.started || !gravity.first || !gravity.second) return;
      gravity.started = true;
      if (gravityTimer) clearTimeout(gravityTimer);
      gravityTimer = null;
      setImmediate(startGravityCheck);
    };

    const handleTeleport = (packet) => {
      if (gravity.first && gravity.second) {
        debug('[sonar-gate] Ignoring extra teleport packet after gravity challenge started.');
        return;
      }
      if (!gravity.first) {
        gravity.first = packet;
        setStage('gravity', '[sonar-gate] First teleport received; waiting for the fall-start teleport and collision platform.');
        // Sonar's verification world sends two teleports in the same burst
        // (the fall-start and the collision platform). A player whose
        // username+IP is already in Sonar's verified database skips the
        // verification world and joins the normal world with a single spawn
        // teleport. If no second teleport follows quickly, treat the gate as
        // passed through the trusted-connection shortcut.
        if (!bypassTimer) {
          bypassTimer = setTimeout(() => {
            bypassTimer = null;
            if (finished || gravity.second || gravity.started || captcha.started) return;
            finishSuccess({
              method: 'bypass',
              message: 'Sonar skipped verification for this already-trusted connection; joining the server directly.',
            });
          }, BYPASS_DETECT_MS);
          if (bypassTimer.unref) bypassTimer.unref();
        }
        return;
      }
      if (bypassTimer) {
        clearTimeout(bypassTimer);
        bypassTimer = null;
      }
      gravity.second = packet;
      if (gravity.block) {
        scheduleGravityStart();
      } else if (!gravityTimer) {
        // Sonar sends the platform in the same burst as the teleports. The
        // short fallback also covers servers with collision checks disabled.
        gravityTimer = setTimeout(() => {
          gravityTimer = null;
          scheduleGravityStart();
        }, 80);
        if (gravityTimer.unref) gravityTimer.unref();
      }
    };

    const handleMultiBlockChange = (packet) => {
      const records = Array.isArray(packet && packet.records) ? packet.records : [];
      const sectionY = Number(packet && packet.chunkCoordinates && packet.chunkCoordinates.y) || 0;
      let found = null;
      for (const rawRecord of records) {
        const record = Number(rawRecord) >>> 0;
        const stateId = record >>> 12;
        const height = blockHeightForState(stateId);
        if (height === null) continue;
        const localY = record & 0xf;
        found = {
          stateId,
          platformY: sectionY * 16 + localY,
          blockHeight: height,
        };
        break;
      }
      if (!found) {
        debug(`[sonar-gate] multi_block_change with ${records.length} record(s) did not contain a known Sonar platform block.`);
        return;
      }
      gravity.block = found;
      debug(`[sonar-gate] Collision platform block state ${found.stateId} at Y=${found.platformY} (height ${found.blockHeight}).`);
      if (gravity.first && gravity.second) scheduleGravityStart();
    };

    // ---- Protocol check ---------------------------------------------------

    const handlePlayPing = (packet) => {
      protocolCheck.pings++;
      if (protocolCheck.pings === 1 && gravity.responsesSent) {
        setStage('protocol', '[sonar-gate] Gravity check passed; protocol check started.');
      }
      safeWrite('pong', { id: packet.id });
    };

    const handleHeldItemSlot = (packet) => {
      const slot = Number(packet && packet.slot);
      // Sonar first sends -1 as an invalid slot probe, then the real slot.
      if (!Number.isInteger(slot) || slot < 0 || slot > 8) {
        debug(`[sonar-gate] Ignoring invalid held-item probe ${slot}.`);
        return;
      }
      if (protocolCheck.heldEchoed) {
        debug(`[sonar-gate] Ignoring extra held-item slot ${slot}.`);
        return;
      }
      protocolCheck.heldEchoed = true;
      debug(`[sonar-gate] Echoing held-item slot ${slot}.`);
      safeWrite('held_item_slot', { slotId: slot });
    };

    const handleAnimation = (packet) => {
      if (protocolCheck.armReplied) return;
      protocolCheck.armReplied = true;
      debug(`[sonar-gate] Echoing swing-arm animation for entity ${packet && packet.entityId}.`);
      safeWrite('arm_animation', { hand: 0 });
    };

    // ---- Vehicle check ----------------------------------------------------

    const sendVehicleExitMovement = (expectedState) => {
      if (finished || vehicle.state !== expectedState) return;
      safeWrite('position_look', {
        x: vehicle.x, y: vehicle.boatY, z: vehicle.z,
        yaw: 0, pitch: 0, flags: { onGround: false },
      });
    };

    const playBoatRounds = () => {
      if (finished || vehicle.state !== 'in_boat' || vehicle.boatRoundsSent) return;
      vehicle.boatRoundsSent = true;
      for (let round = 0; round < VEHICLE_ROUNDS; round++) {
        safeWrite('steer_boat', { leftPaddle: true, rightPaddle: false });
        vehicle.boatMotion -= BOAT_GRAVITY;
        vehicle.boatY += vehicle.boatMotion;
        safeWrite('vehicle_move', {
          x: vehicle.x, y: vehicle.boatY, z: vehicle.z,
          yaw: 0, pitch: 0, onGround: false,
        });
        safeWrite('look', { yaw: 0, pitch: 0, flags: { onGround: false } });
        if (finished) return;
      }
    };

    const playMinecartRounds = () => {
      if (finished || vehicle.state !== 'in_minecart' || vehicle.minecartRoundsSent) return;
      vehicle.minecartRoundsSent = true;
      for (let round = 0; round < VEHICLE_ROUNDS; round++) {
        safeWrite('look', { yaw: 0, pitch: 0, flags: { onGround: false } });
        if (finished) return;
      }
    };

    const handleSpawnEntity = (packet) => {
      if (!gravity.responsesSent) {
        // Normal-world entities arrive before any Sonar vehicle challenge; they
        // are not the boat or minecart this check expects.
        debug(`[sonar-gate] Ignoring spawn_entity ${packet && packet.entityId} before the gravity challenge finished.`);
        return;
      }
      if (vehicle.state === 'idle') {
        vehicle.id = packet.entityId;
        vehicle.x = Number(packet.x);
        vehicle.z = Number(packet.z);
        vehicle.boatY = Number(packet.y);
        vehicle.boatMotion = 0;
        vehicle.boatRoundsSent = false;
        vehicle.state = 'boat_spawned';
        setStage('vehicle', `[sonar-gate] Protocol check passed; vehicle check started (boat at Y=${vehicle.boatY}).`);
      } else if (vehicle.state === 'after_boat') {
        vehicle.id = packet.entityId;
        vehicle.minecartRoundsSent = false;
        vehicle.state = 'minecart_spawned';
        debug(`[sonar-gate] Minecart spawned (entity ${packet.entityId}); waiting for keep-alive.`);
      } else {
        debug(`[sonar-gate] Ignoring spawn_entity ${packet && packet.entityId} in state ${vehicle.state}.`);
      }
    };

    const handleEntityDestroy = (packet) => {
      const ids = Array.isArray(packet && packet.entityIds) ? packet.entityIds : [];
      if (!ids.includes(vehicle.id)) return;
      if (vehicle.state === 'in_boat') {
        vehicle.state = 'boat_removed';
        debug('[sonar-gate] Boat removed; waiting for keep-alive.');
      } else if (vehicle.state === 'in_minecart') {
        vehicle.state = 'minecart_removed';
        debug('[sonar-gate] Minecart removed; waiting for keep-alive.');
      }
    };

    const handlePlayKeepAlive = (packet) => {
      // Every Sonar keep-alive is answered exactly once.
      safeWrite('keep_alive', { keepAliveId: packet.keepAliveId });
      if (finished) return;

      if (vehicle.state === 'boat_spawned') {
        vehicle.state = 'in_boat';
        setImmediate(playBoatRounds);
      } else if (vehicle.state === 'boat_removed') {
        vehicle.state = 'after_boat';
        setStage('vehicle', '[sonar-gate] Boat check passed; sending movement to spawn the minecart.');
        setImmediate(() => sendVehicleExitMovement('after_boat'));
      } else if (vehicle.state === 'minecart_spawned') {
        vehicle.state = 'in_minecart';
        setStage('vehicle', '[sonar-gate] Minecart check started; sending look packets.');
        setImmediate(playMinecartRounds);
      } else if (vehicle.state === 'minecart_removed') {
        vehicle.state = 'after_minecart';
        setStage('vehicle', '[sonar-gate] Minecart check passed; sending final movement.');
        setImmediate(() => sendVehicleExitMovement('after_minecart'));
      }
    };

    // ---- Map CAPTCHA ------------------------------------------------------

    const sendCaptchaHeartbeat = () => {
      if (finished || !captcha.started) return;
      captcha.heartbeatSent++;
      const p = captcha.position;
      safeWrite('position_look', {
        x: p.x, y: p.y, z: p.z,
        yaw: p.yaw || 0, pitch: p.pitch || 0,
        flags: { onGround: false },
      });
    };

    const sendCaptchaAnswer = () => {
      if (finished) return;
      const nextIndex = captcha.answerIndex + 1;
      if (nextIndex >= captcha.candidates.length) {
        fail('captcha', 'Sonar rejected every CAPTCHA answer candidate.',
          { code: 'SONAR_GATE_CAPTCHA_REJECTED', reason: 'no candidates left' });
        return;
      }
      captcha.answerIndex = nextIndex;
      captcha.awaitingAnswer = true;
      const answer = captcha.candidates[nextIndex];
      setStage('captcha', `[sonar-gate] CAPTCHA answer ${nextIndex + 1}/${captcha.candidates.length}: ${answer}.`);
      safeWrite('chat_message', {
        message: answer,
        timestamp: 0n,
        salt: 0n,
        signature: undefined,
        offset: 0,
        acknowledged: Buffer.alloc(3),
      });
    };

    const runCaptchaOcr = () => {
      if (finished || captcha.ocrDone) return;
      captcha.ocrDone = true;
      let result;
      try {
        result = recognizeCaptcha(captcha.mapData);
      } catch (err) {
        fail('captcha', `map OCR failed: ${err && err.message ? err.message : err}`,
          { code: 'SONAR_GATE_CAPTCHA_OCR' });
        return;
      }
      if (finished) return;
      const seen = new Set();
      const candidates = [];
      for (const item of result.candidates || []) {
        const text = String(item && item.text ? item.text : '').toLowerCase();
        if (!/^[a-z]{3,4}$/.test(text) || seen.has(text)) continue;
        seen.add(text);
        candidates.push(text);
        if (candidates.length >= CAPTCHA_ATTEMPTS) break;
      }
      if (!candidates.length) {
        fail('captcha', 'map OCR returned no answer candidates.',
          { code: 'SONAR_GATE_CAPTCHA_OCR' });
        return;
      }
      captcha.candidates = candidates;
      debug(`[sonar-gate] CAPTCHA OCR finished in ${result.timing && result.timing.total} ms; candidates: ${candidates.join(', ')}.`);
      sendCaptchaAnswer();
    };

    const startCaptcha = () => {
      if (finished || captcha.started || !captcha.mapData) return;
      captcha.started = true;
      setStage('captcha', `[sonar-gate] CAPTCHA map received (${captcha.mapMeta.columns}x${captcha.mapMeta.rows}, id=${captcha.mapMeta.id}); running OCR.`);
      if (!captchaTimer) {
        captchaTimer = setInterval(sendCaptchaHeartbeat, CAPTCHA_HEARTBEAT_MS);
        if (captchaTimer.unref) captchaTimer.unref();
      }
      // Let the current packet burst (map/position/abilities/prompt) finish
      // before the synchronous OCR pass blocks the event loop briefly.
      setImmediate(runCaptchaOcr);
    };

    const handleCaptchaMap = (packet) => {
      const rawData = packet && packet.data;
      if (!rawData || typeof rawData.length !== 'number') {
        debug('[sonar-gate] Ignoring map packet without map data.');
        return;
      }
      const data = Buffer.from(rawData);
      if (data.length !== CAPTCHA_MAP_BYTES) {
        debug(`[sonar-gate] Ignoring map packet with ${data.length} bytes (expected ${CAPTCHA_MAP_BYTES}).`);
        return;
      }
      if (captcha.mapData) {
        debug('[sonar-gate] Ignoring duplicate CAPTCHA map packet.');
        return;
      }
      captcha.mapData = data;
      captcha.mapMeta = {
        id: packet.itemDamage,
        scale: packet.scale,
        columns: packet.columns,
        rows: packet.rows,
      };
      startCaptcha();
    };

    const handleCaptchaPrompt = (text) => {
      if (!captcha.promptReceived) {
        captcha.promptReceived = true;
        captcha.promptText = text;
        debug(`[sonar-gate] CAPTCHA prompt: ${text}`);
      }
      // The map normally precedes the prompt; starting here as well covers a
      // server that sends the prompt first.
      startCaptcha();
    };

    const handleCaptchaWrongAnswer = (text) => {
      if (finished || !captcha.awaitingAnswer) return;
      captcha.awaitingAnswer = false;
      const answered = captcha.answerIndex + 1;
      const remaining = captcha.candidates.length - answered;
      debug(`[sonar-gate] CAPTCHA answer ${answered} was rejected: ${text}`);
      if (remaining <= 0) {
        fail('captcha', `Sonar rejected all ${captcha.candidates.length} CAPTCHA answer candidates: ${text}`,
          { code: 'SONAR_GATE_CAPTCHA_REJECTED', reason: text || 'all answers rejected' });
        return;
      }
      setStage('captcha', `[sonar-gate] CAPTCHA answer ${answered} was rejected; trying candidate ${answered + 1}.`);
      sendCaptchaAnswer();
    };

    // ---- Play-state packet router ----------------------------------------

    const handlePlayPacket = (name, data) => {
      if (name === 'kick_disconnect' || name === 'disconnect') {
        handleDisconnect(data && data.reason, 'play');
      } else if (name === 'transfer') {
        handleTransfer(data);
      } else if (name === 'system_chat') {
        const text = cleanText(data && data.content);
        if (text) {
          debug(`[sonar-gate] system chat: ${text}`);
          if (CAPTCHA_TEXT.test(text)) {
            handleCaptchaPrompt(text);
          } else if (captcha.awaitingAnswer) {
            // Sonar's only system chat during the CAPTCHA stage (apart from the
            // prompt above) is the localized "wrong answer / attempts left"
            // reply. Treat any such message as the rejection signal.
            handleCaptchaWrongAnswer(text);
          }
        }
      } else if (name === 'map') {
        handleCaptchaMap(data || {});
      } else if (name === 'keep_alive') {
        handlePlayKeepAlive(data || {});
      } else if (name === 'ping') {
        handlePlayPing(data || {});
      } else if (name === 'held_item_slot') {
        handleHeldItemSlot(data || {});
      } else if (name === 'animation') {
        handleAnimation(data || {});
      } else if (name === 'position') {
        if (captcha.started || captcha.mapData) {
          const pos = resolveTeleport(data || {}, captcha.position);
          if (Number.isFinite(pos.x) && Number.isFinite(pos.y) && Number.isFinite(pos.z)) {
            captcha.position = { x: pos.x, y: pos.y, z: pos.z, yaw: pos.yaw, pitch: pos.pitch };
          }
        }
        handleTeleport(data || {});
      } else if (name === 'multi_block_change') {
        handleMultiBlockChange(data || {});
      } else if (name === 'spawn_entity') {
        handleSpawnEntity(data || {});
      } else if (name === 'entity_destroy') {
        handleEntityDestroy(data || {});
      } else if (name === 'set_passengers') {
        debug(`[sonar-gate] Vehicle passengers set for entity ${data && data.entityId}.`);
      }
    };

    // ---- Main packet router ----------------------------------------------

    const handlePacket = (data, meta) => {
      if (finished) return;
      const state = meta && meta.state;
      const name = meta && meta.name;
      if (!name) return;
      debug(`[sonar-gate] <- ${state}.${name}`);
      try {
        if (state === states.LOGIN) {
          if (name === 'compress') {
            client.compressionThreshold = data.threshold;
            debug(`[sonar-gate] Compression enabled (threshold ${data.threshold}).`);
          } else if (name === 'success') {
            if (loginAcknowledged) return;
            loginAcknowledged = true;
            setStage('configuration', '[sonar-gate] Login accepted; sending client settings and vanilla brand.');
            safeWrite('login_acknowledged', {});
            if (finished) return;
            client.state = states.CONFIGURATION;
            sendConfigSettings();
          } else if (name === 'disconnect') {
            handleDisconnect(data && data.reason, 'login');
          } else if (name === 'encryption_begin') {
            fail('login', 'the server requested online-mode encryption; this gate only supports offline-mode login.', { code: 'SONAR_GATE_ENCRYPTION' });
          } else if (name === 'login_plugin_request') {
            fail('login', 'the server sent a custom login plugin request that this gate cannot answer.');
          }
        } else if (state === states.CONFIGURATION) {
          if (name === 'keep_alive') {
            safeWrite('keep_alive', { keepAliveId: data.keepAliveId });
          } else if (name === 'ping') {
            safeWrite('pong', { id: data.id });
          } else if (name === 'select_known_packs') {
            safeWrite('select_known_packs', { packs: [] });
          } else if (name === 'finish_configuration') {
            safeWrite('finish_configuration', {});
            if (finished) return;
            client.state = states.PLAY;
            setStage('play', '[sonar-gate] Configuration finished; entering play state.');
          } else if (name === 'disconnect') {
            handleDisconnect(data && data.reason, 'configuration');
          } else if (name === 'transfer') {
            handleTransfer(data || {});
          }
        } else if (state === states.PLAY) {
          handlePlayPacket(name, data);
        }
      } catch (err) {
        fail(stageName, `error while handling ${state}.${name}: ${err && err.message ? err.message : err}`);
      }
    };

    // ---- Connect ----------------------------------------------------------

    setStage('connecting', `[sonar-gate] Starting Sonar verification connection to ${host}:${serverPort} as ${username} (Minecraft ${version}).`);

    try {
      client = new Client(false, version, undefined, true);
    } catch (err) {
      fail('connecting', `could not create the protocol client: ${err && err.message ? err.message : err}`);
      return;
    }

    client.on('packet', handlePacket);
    client.on('error', (err) => {
      fail(stageName, `connection or protocol error: ${err && err.message ? err.message : err}`);
    });
    client.on('end', (reason) => {
      if (!finished) fail(stageName, `the server closed the connection before verification finished (${reason || 'socket closed'}).`, { code: 'SONAR_GATE_CLOSED' });
    });

    client.on('connect', () => {
      if (finished) return;
      setStage('handshake', '[sonar-gate] TCP connected; sending handshake and login start.');
      safeWrite('set_protocol', {
        protocolVersion,
        serverHost: host,
        serverPort,
        nextState: 2,
      });
      if (finished) return;
      client.state = states.LOGIN;
      safeWrite('login_start', {
        username,
        playerUUID: offlineUuid,
      });
      if (!finished) setStage('login', '[sonar-gate] Handshake sent; waiting for Sonar login response.');
    });

    try {
      socket = net.connect({ host, port: serverPort });
    } catch (err) {
      fail('connecting', `could not open a connection to ${host}:${serverPort}: ${err && err.message ? err.message : err}`);
      return;
    }
    socket.on('error', (err) => {
      if (finished) return;
      const code = err && err.code ? `${err.code} ` : '';
      fail(stageName, `network error: ${code}${err && err.message ? err.message : err}`);
    });
    client.setSocket(socket);
  });
}

module.exports = {
  runSonarGate,
  SonarGateError,
  SUPPORTED_VERSION,
  fallDistanceForTicks,
  inferMaxMovementTicks,
  blockHeightForState,
  readableText,
  cleanText,
  buildBrandPayload,
  resolveTeleport,
  BLOCK_HEIGHTS,
};
