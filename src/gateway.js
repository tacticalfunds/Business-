/**
 * Discord gateway connection.
 *
 * The alternative to an HTTP interactions endpoint: instead of Discord posting
 * to a public URL, we hold an outbound WebSocket to Discord and interactions
 * arrive over it. Nothing has to be reachable from the internet, which is what
 * makes slash commands workable from a laptop, a phone, or behind any NAT.
 *
 * Shopify webhooks still need a public URL — Shopify only pushes. This solves
 * the command half only.
 *
 * Uses the WebSocket built into Node 22+, so it adds no dependency.
 */

const GATEWAY_URL = 'wss://gateway.discord.gg/?v=10&encoding=json';

const OP = {
  DISPATCH: 0,
  HEARTBEAT: 1,
  IDENTIFY: 2,
  RESUME: 6,
  RECONNECT: 7,
  INVALID_SESSION: 9,
  HELLO: 10,
  HEARTBEAT_ACK: 11,
};

// Interactions are delivered regardless of intents, so we ask for none. That
// keeps the bot away from message content and member data entirely.
const INTENTS = 0;

// Close codes Discord uses for problems retrying will never fix.
const FATAL_CLOSE_CODES = new Set([
  4004, // authentication failed — bad token
  4010, // invalid shard
  4011, // sharding required
  4012, // invalid API version
  4013, // invalid intents
  4014, // disallowed intents
]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createGateway({
  token,
  onInteraction,
  log = console,
  connect = (url) => new WebSocket(url),
}) {
  let socket = null;
  let heartbeatTimer = null;
  let sequence = null;
  let sessionId = null;
  let resumeUrl = null;
  let acked = true;
  let attempts = 0;
  let stopped = false;
  let ready = false;

  function send(payload) {
    if (socket?.readyState === 1) socket.send(JSON.stringify(payload));
  }

  function stopHeartbeat() {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }

  function startHeartbeat(interval) {
    stopHeartbeat();
    acked = true;
    heartbeatTimer = setInterval(() => {
      // A missed acknowledgement means the connection is a zombie: it looks
      // open but Discord is not hearing us. Tear it down and reconnect.
      if (!acked) {
        log.warn('[gateway] no heartbeat ack, reconnecting');
        socket?.close(4000, 'heartbeat timeout');
        return;
      }
      acked = false;
      send({ op: OP.HEARTBEAT, d: sequence });
    }, interval);
  }

  function identify() {
    send({
      op: OP.IDENTIFY,
      d: {
        token,
        intents: INTENTS,
        properties: { os: process.platform, browser: 'shopify-discord', device: 'shopify-discord' },
      },
    });
  }

  function resume() {
    send({ op: OP.RESUME, d: { token, session_id: sessionId, seq: sequence } });
  }

  function handle(message) {
    const { op, d, s, t } = message;
    if (s !== null && s !== undefined) sequence = s;

    switch (op) {
      case OP.HELLO:
        startHeartbeat(d.heartbeat_interval);
        if (sessionId && sequence !== null) resume();
        else identify();
        break;

      case OP.HEARTBEAT:
        // Discord can ask for one out of band.
        send({ op: OP.HEARTBEAT, d: sequence });
        break;

      case OP.HEARTBEAT_ACK:
        acked = true;
        break;

      case OP.RECONNECT:
        log.info('[gateway] Discord asked us to reconnect');
        socket?.close(4000, 'reconnect requested');
        break;

      case OP.INVALID_SESSION:
        // d === true means the session can still be resumed.
        if (!d) {
          sessionId = null;
          sequence = null;
        }
        socket?.close(4000, 'invalid session');
        break;

      case OP.DISPATCH:
        if (t === 'READY') {
          ready = true;
          attempts = 0;
          sessionId = d.session_id;
          resumeUrl = d.resume_gateway_url;
          log.info(`[gateway] connected as ${d.user?.username || 'bot'} — slash commands are live`);
        } else if (t === 'RESUMED') {
          ready = true;
          attempts = 0;
          log.info('[gateway] resumed');
        } else if (t === 'INTERACTION_CREATE') {
          Promise.resolve(onInteraction(d)).catch((error) =>
            log.error(`[gateway] interaction failed: ${error.stack || error.message}`)
          );
        }
        break;

      default:
        break;
    }
  }

  async function open() {
    const url = sessionId && resumeUrl ? `${resumeUrl}/?v=10&encoding=json` : GATEWAY_URL;
    log.info(sessionId ? '[gateway] reconnecting…' : '[gateway] connecting to Discord…');

    try {
      socket = connect(url);
    } catch (error) {
      log.error(`[gateway] could not open a connection: ${error.message}`);
      scheduleReconnect();
      return;
    }

    socket.addEventListener('message', (event) => {
      let payload;
      try {
        payload = JSON.parse(typeof event.data === 'string' ? event.data : event.data.toString());
      } catch {
        return;
      }
      try {
        handle(payload);
      } catch (error) {
        log.error(`[gateway] error handling payload: ${error.stack || error.message}`);
      }
    });

    socket.addEventListener('error', () => {
      // 'close' always follows; reconnection is handled there.
    });

    socket.addEventListener('close', (event) => {
      ready = false;
      stopHeartbeat();
      if (stopped) return;

      if (FATAL_CLOSE_CODES.has(event.code)) {
        log.error(
          `[gateway] Discord closed the connection with ${event.code} — ` +
            (event.code === 4004
              ? 'the bot token is wrong. Check DISCORD_BOT_TOKEN.'
              : 'this will not succeed on retry.')
        );
        return;
      }

      // Codes below 4000 (and 4000 itself) allow resuming; others need a
      // fresh session.
      if (event.code >= 4001 && event.code <= 4009) {
        sessionId = null;
        sequence = null;
      }

      log.warn(`[gateway] disconnected (${event.code})`);
      scheduleReconnect();
    });
  }

  function scheduleReconnect() {
    if (stopped) return;
    attempts += 1;
    const wait = Math.min(2 ** attempts * 500, 30_000);
    log.warn(`[gateway] retrying in ${Math.round(wait / 1000)}s (attempt ${attempts})`);
    sleep(wait).then(() => {
      if (!stopped) open();
    });
  }

  return {
    start() {
      stopped = false;
      return open();
    },
    stop() {
      stopped = true;
      stopHeartbeat();
      socket?.close(1000, 'shutting down');
    },
    get connected() {
      return ready;
    },
  };
}
