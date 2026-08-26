/**
 * The slash and context menu commands this app registers with Discord.
 *
 * Kept out of the registration script so the shape can be tested. The
 * user-install wiring below is the kind of thing that looks fine until someone
 * tries a command in a DM and it simply is not there.
 */

const OPTION = { STRING: 3, INTEGER: 4, ATTACHMENT: 11 };

/** Application command types. 1 is a slash command; 3 is a message context menu. */
const TYPE = { CHAT_INPUT: 1, MESSAGE: 3 };

/** Where an app can be installed. */
const INSTALL = { GUILD: 0, USER: 1 };

/**
 * Where a command can be used. PRIVATE_CHANNEL — ordinary DMs and group DMs,
 * including ones this app is not a member of — is only allowed when USER is in
 * integration_types. That pairing is the whole reason the transcript commands
 * reach a real conversation.
 */
const CONTEXT = { GUILD: 0, BOT_DM: 1, PRIVATE_CHANNEL: 2 };

/** Installed to a person, usable everywhere they are. */
const ANYWHERE = {
  integration_types: [INSTALL.GUILD, INSTALL.USER],
  contexts: [CONTEXT.GUILD, CONTEXT.BOT_DM, CONTEXT.PRIVATE_CHANNEL],
};

const COMMANDS = [
  {
    name: 'daily_summary',
    description: 'Orders, revenue and best sellers so far today',
  },
  {
    name: 'search_order',
    description: 'Look up an order from the purchase log',
    options: [
      {
        name: 'order_number',
        description: 'Order number (1042), reference code (A36CF), or Shopify id',
        type: OPTION.STRING,
        required: true,
      },
    ],
  },
  {
    name: 'export',
    description: 'Export everything sold as a CSV',
    options: [
      {
        name: 'group_by',
        description: 'Group rows by product or by vendor (default: product)',
        type: OPTION.STRING,
        required: false,
        choices: [
          { name: 'product', value: 'product' },
          { name: 'vendor', value: 'vendor' },
        ],
      },
      {
        name: 'days',
        description: 'Only include the last N days (default: all time)',
        type: OPTION.INTEGER,
        required: false,
        min_value: 1,
        max_value: 3650,
      },
    ],
  },
  {
    name: 'view_queue',
    description: 'Delivery backlog and any purchases not yet announced',
  },
  {
    name: 'escalate_order',
    description: 'Flag an order for follow-up and alert the team',
    options: [
      {
        name: 'order_number',
        description: 'Order number (1042), reference code (A36CF), or Shopify id',
        type: OPTION.STRING,
        required: true,
      },
      {
        name: 'reason',
        description: 'Why it needs attention',
        type: OPTION.STRING,
        required: false,
      },
    ],
  },
  {
    name: 'resolve_order',
    description: 'Clear an escalation on an order',
    options: [
      {
        name: 'order_number',
        description: 'Order number (1042), reference code (A36CF), or Shopify id',
        type: OPTION.STRING,
        required: true,
      },
      { name: 'note', description: 'What was done about it', type: OPTION.STRING, required: false },
    ],
  },
  {
    name: 'escalations',
    description: 'List orders currently flagged for follow-up',
  },
  {
    name: 'last_received',
    description: 'When Shopify last sent us anything',
  },
  {
    name: 'diagnose',
    description: 'Check every part of the pipeline is working',
  },
  {
    name: 'customer',
    description: 'Look up a customer profile and their order history',
    options: [
      {
        name: 'query',
        description: 'Email address or Shopify customer id',
        type: OPTION.STRING,
        required: true,
      },
    ],
  },
  {
    name: 'test_order',
    description: 'Send a fake order through the pipeline to check it works',
    options: [
      {
        name: 'type',
        description: 'Which kind to simulate (default: shipping)',
        type: OPTION.STRING,
        required: false,
        choices: [
          { name: 'shipping', value: 'shipping' },
          { name: 'onsite', value: 'onsite' },
        ],
      },
    ],
  },
  {
    name: 'ship',
    description: 'Mark an order as shipped',
    options: [
      {
        name: 'order_number',
        description: 'Order number (1042), reference code (A36CF), or Shopify id',
        type: OPTION.STRING,
        required: true,
      },
      {
        name: 'tracking',
        description: 'Tracking number, if you have one',
        type: OPTION.STRING,
        required: false,
      },
    ],
  },
  {
    name: 'clear_tests',
    description: 'Remove every test order from the log',
  },

  /* ── Transcripts ──────────────────────────────────────────────────────
   * These are the user-installed commands. They work in DMs and group DMs,
   * which the Shopify commands above deliberately do not.
   */
  {
    // Context menu commands carry no description — Discord rejects one — and
    // their name is what appears in the right-click menu, so it reads as a
    // sentence rather than a slug.
    name: 'Add to transcript',
    type: TYPE.MESSAGE,
    ...ANYWHERE,
  },
  {
    name: 'start_transcript',
    description: 'Start collecting messages into a new transcript',
    ...ANYWHERE,
    options: [
      {
        name: 'title',
        description: 'What this conversation is about',
        type: OPTION.STRING,
        required: false,
      },
    ],
  },
  {
    name: 'end_transcript',
    description: 'Close the transcript you are collecting into',
    ...ANYWHERE,
  },
  {
    name: 'transcript',
    description: 'Download a transcript as a text file',
    ...ANYWHERE,
    options: [
      {
        name: 'transcript',
        description: 'Transcript id (default: the one you are working on)',
        type: OPTION.STRING,
        required: false,
      },
    ],
  },
  {
    name: 'transcripts',
    description: 'List your transcripts',
    ...ANYWHERE,
  },
  {
    name: 'summarize',
    description: 'Summarise a transcript with Claude',
    ...ANYWHERE,
    options: [
      {
        name: 'transcript',
        description: 'Transcript id (default: the one you are working on)',
        type: OPTION.STRING,
        required: false,
      },
    ],
  },
  {
    name: 'import_transcript',
    description: 'Import a whole conversation from a file',
    ...ANYWHERE,
    options: [
      {
        name: 'file',
        description: 'Messages copied from Discord, a data package messages.csv, or an export',
        type: OPTION.ATTACHMENT,
        required: true,
      },
      {
        name: 'title',
        description: 'Title, if this starts a new transcript',
        type: OPTION.STRING,
        required: false,
      },
    ],
  },
  {
    name: 'forget_transcript',
    description: 'Delete a transcript and everything in it',
    ...ANYWHERE,
    options: [
      {
        name: 'transcript',
        description: 'Transcript id — /transcripts lists them',
        type: OPTION.STRING,
        required: true,
      },
    ],
  },
];

export { OPTION, TYPE, INSTALL, CONTEXT, ANYWHERE, COMMANDS };
