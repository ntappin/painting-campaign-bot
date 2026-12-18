import { defineConfig } from 'vitest/config';

// Test files run one at a time: the database tests share one database and
// the sync test truncates tables that the scoring tests use.
export default defineConfig({ test: { fileParallelism: false } });
