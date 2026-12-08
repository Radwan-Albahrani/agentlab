// drizzle-kit generate: runs.db's migrations from its tables (each feature's schema.ts, and src/db/schema.ts for the
// ones whose feature has not moved yet) into drizzle/.
export default {
  dialect: 'sqlite',
  schema: ['./src/features/*/schema.ts', './src/db/schema.ts'],
  out: './drizzle',
};
