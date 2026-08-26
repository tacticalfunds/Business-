import { COMMANDS } from './commands.js';
import { ADD_TO_TRANSCRIPT } from './transcript-commands.js';
import { EPHEMERAL, optionsOf, invokerOf, followUp, followUpWithFile } from './interactions.js';

/**
 * Executes a slash command and delivers the answer.
 *
 * Shared by both delivery routes: the HTTP interactions endpoint, where
 * Discord posts to us, and the gateway, where we hold an outbound socket.
 * Only the acknowledgement differs — over HTTP it is the response body, over
 * the gateway it is a separate callback request.
 */

/** These answer privately: ops noise, or personal data. */
const QUIET = new Set([
  'view_queue', 'search_order', 'customer', 'diagnose', 'last_received', 'escalations',
  // A transcript is the invoker's own notebook, and these commands run inside
  // other people's DMs. Every answer stays private to whoever ran it.
  'start_transcript', 'end_transcript', 'transcript', 'transcripts', 'summarize',
  'forget_transcript', 'import_transcript', ADD_TO_TRANSCRIPT,
]);

export const isQuiet = (name) => QUIET.has(name);

export function deferPayload(name) {
  return { type: 5, data: isQuiet(name) ? { flags: EPHEMERAL } : {} };
}

export function createCommandRunner({ store, queue, config, summarizer = null, log = console }) {
  /**
   * Acknowledges an interaction received over the gateway. The HTTP route
   * does this with its response instead, so it never calls this.
   * Discord allows 3 seconds, and every command reads the database, so all of
   * them defer and answer through a follow-up.
   */
  async function ack(interaction, { fetchImpl = fetch } = {}) {
    const response = await fetchImpl(
      `https://discord.com/api/v10/interactions/${interaction.id}/${interaction.token}/callback`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(deferPayload(interaction.data?.name)),
      }
    );
    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(`could not acknowledge interaction: ${response.status} ${body.slice(0, 200)}`);
    }
  }

  async function run(interaction) {
    const name = interaction.data?.name;
    const token = interaction.token;
    const handler = COMMANDS[name];

    if (!handler) {
      await followUp(config.discordApplicationId, token, {
        content: `Unknown command \`/${name}\`.`,
        flags: EPHEMERAL,
      });
      return;
    }

    const options = optionsOf(interaction);
    const invoker = invokerOf(interaction);
    const started = Date.now();

    try {
      const result = await handler({
        store, queue, config, options, invoker, interaction, summarizer,
      });

      if (result?.file) {
        await followUpWithFile(config.discordApplicationId, token, result.message, result.file);
      } else {
        await followUp(config.discordApplicationId, token, result);
      }

      await store
        .logCommand({ command: name, invoker, options, ok: true, durationMs: Date.now() - started })
        .catch(() => {});
      log.info(`[command] /${name} by ${invoker.name} (${Date.now() - started}ms)`);
    } catch (error) {
      await store
        .logCommand({
          command: name, invoker, options, ok: false,
          error: error.message, durationMs: Date.now() - started,
        })
        .catch(() => {});

      // Tell the person their command failed rather than leaving Discord
      // showing "thinking…" until it times out.
      await followUp(config.discordApplicationId, token, {
        content: `\`/${name}\` failed: ${error.message}`,
        flags: EPHEMERAL,
      }).catch(() => {});

      log.error(`[command] /${name} failed: ${error.stack || error.message}`);
    }
  }

  return { ack, run };
}
