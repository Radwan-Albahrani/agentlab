// drizzle-kit generate: runs.db's migrations from src/db/schema.ts into drizzle/.
export default {
  dialect: 'sqlite',
  schema: './src/db/schema.ts',
  out: './drizzle',
};
