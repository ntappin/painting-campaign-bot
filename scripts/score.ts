// Runs one scoring pass: npm run score
import 'dotenv/config';
import { closePool, getPool } from '../src/db.js';
import { runScoring } from '../src/scoring/run.js';

const result = await runScoring(getPool());
console.log(
  result.seasons.length === 0
    ? 'No season has started.'
    : `Seasons ${result.seasons.join(', ')}: ${result.snapshots} new snapshots, ${result.challenges} challenges updated` +
        (result.closed.length ? `, closed ${result.closed.join(', ')}` : '') + '.',
);
await closePool();
