import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const server = path.resolve(import.meta.dirname, '../server');
const cli = createRequire(path.join(server, 'package.json')).resolve('prisma');
// pnpm keeps the native engine in Prisma's dependency, not beside the CLI.
// Reuse the host library installed by the frozen lock instead of fetching it again.
const engines = createRequire(cli)('@prisma/engines').getEnginesPath();
const libraries = readdirSync(engines).filter((name) => name.endsWith('.node'));
if (libraries.length !== 1) throw new Error('Expected one native query engine in @prisma/engines.');

// Prisma discovers the project's .env from cwd. Use the installed CLI's
// package root and the explicit SQLite schema, without migrating a database.
execFileSync(process.execPath, [cli, 'generate', '--schema', path.join(server, 'prisma/schema.prisma')], {
  cwd: path.dirname(cli),
  env: {
    ...process.env,
    CHECKPOINT_DISABLE: '1',
    PRISMA_GENERATE_SKIP_AUTOINSTALL: '1',
    PRISMA_QUERY_ENGINE_LIBRARY: path.join(engines, libraries[0]),
  },
  stdio: 'inherit',
});
