import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COMMANDS, TYPE, INSTALL, CONTEXT } from '../src/command-definitions.js';
import { COMMANDS as HANDLERS } from '../src/commands.js';

const byName = (name) => COMMANDS.find((c) => c.name === name);
const transcriptCommands = COMMANDS.filter((c) => c.integration_types);

test('every registered command has a handler', () => {
  for (const command of COMMANDS) {
    assert.ok(HANDLERS[command.name], `no handler for ${command.name}`);
  }
});

test('every handler is registered', () => {
  for (const name of Object.keys(HANDLERS)) {
    assert.ok(byName(name), `${name} has a handler but is never registered`);
  }
});

test('slash commands carry a description, context menus do not', () => {
  for (const command of COMMANDS) {
    if (command.type === TYPE.MESSAGE) {
      // Discord rejects a description on a context menu command.
      assert.equal(command.description, undefined, `${command.name} must not have one`);
    } else {
      assert.ok(command.description, `${command.name} needs a description`);
    }
  }
});

test('the transcript commands are user-installable', () => {
  assert.ok(transcriptCommands.length >= 7);
  for (const command of transcriptCommands) {
    assert.ok(
      command.integration_types.includes(INSTALL.USER),
      `${command.name} must be user-installable or it will not appear in DMs`
    );
  }
});

test('the transcript commands reach ordinary DMs', () => {
  for (const command of transcriptCommands) {
    assert.ok(
      command.contexts.includes(CONTEXT.PRIVATE_CHANNEL),
      `${command.name} must allow PRIVATE_CHANNEL to work in a DM`
    );
  }
});

test('PRIVATE_CHANNEL is only used alongside user install', () => {
  // Discord rejects the pairing otherwise, and it is the pairing that makes
  // the whole feature reach a real conversation.
  for (const command of COMMANDS) {
    if (command.contexts?.includes(CONTEXT.PRIVATE_CHANNEL)) {
      assert.ok(command.integration_types?.includes(INSTALL.USER), command.name);
    }
  }
});

test('the Shopify commands stay guild-only', () => {
  for (const name of ['daily_summary', 'search_order', 'export', 'ship']) {
    assert.equal(byName(name).integration_types, undefined, `${name} should not be user-installed`);
  }
});

test('adding a message is a message context menu command', () => {
  const command = byName('Add to transcript');
  assert.equal(command.type, TYPE.MESSAGE);
  // The name is what appears in the right-click menu, so it reads as a phrase.
  assert.ok(command.name.length <= 32);
});

test('forget_transcript requires the id it is going to delete', () => {
  const option = byName('forget_transcript').options[0];
  assert.equal(option.name, 'transcript');
  assert.equal(option.required, true);
});

test('command names Discord would reject are not present', () => {
  for (const command of COMMANDS) {
    if (command.type === TYPE.MESSAGE) continue;
    assert.match(command.name, /^[-_a-z0-9]{1,32}$/, `${command.name} is not a valid slash name`);
    for (const option of command.options || []) {
      assert.match(option.name, /^[-_a-z0-9]{1,32}$/, `${option.name} is not a valid option name`);
    }
  }
});
