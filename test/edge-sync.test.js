import test from 'node:test';
import assert from 'node:assert/strict';
import { edgeSyncProblems } from '../scripts/sync-edge.mjs';

test('the Edge Function copy of the ingestion code matches src/ (run npm run edge:sync)', () => {
  assert.deepEqual(edgeSyncProblems(), []);
});
