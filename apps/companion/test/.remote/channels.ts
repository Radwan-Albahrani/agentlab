// The remote suite's channels, set before ../env.ts (and config.ts) load: Leafy after its move to the channels service,
// its own Slack and WhatsApp (legacy: bare ids) and a second Slack added since (qualified ids).
process.env['COMPANION_CHANNELS_URL'] = 'http://channels.invalid:8794';
process.env['COMPANION_CHANNELS'] = JSON.stringify([
  { channel: 'leafy-slack', app: 'slack', legacy: true },
  { channel: 'leafy-whatsapp', app: 'whatsapp', legacy: true },
  { channel: 'work-slack', app: 'slack', legacy: false },
]);
process.env['COMPANION_NAME'] = 'Leafy';
