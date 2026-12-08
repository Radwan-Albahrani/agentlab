// drizzle-kit generate: hub.db's migrations from its tables (each feature's schema.ts and the shared people) into drizzle/.
export default {
  dialect: 'sqlite',
  schema: ['./src/features/*/schema.ts', './src/utils/schema.ts'],
  out: './drizzle',
};
