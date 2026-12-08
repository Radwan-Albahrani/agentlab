// drizzle-kit generate: channels.db's migrations from its tables (the channels feature's schema.ts) into drizzle/.
export default {
  dialect: 'sqlite',
  schema: ['./src/features/*/schema.ts'],
  out: './drizzle',
};
