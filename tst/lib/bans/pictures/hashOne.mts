import { readFileSync } from 'node:fs';

import { hashPicture } from '../../../../src/lib/bans/pictures/pictureHash.js';

// Run by hostileFiles.test.ts in a process of its own: hashes one file and
// says how much memory the process took at its peak.
const made = await hashPicture(readFileSync(process.argv[2]));
const { maxRSS } = process.resourceUsage();
process.stdout.write(
  JSON.stringify({
    ok: made.ok,
    reason: made.ok === false ? made.reason : undefined,
    hash: made.ok === true ? made.hash.toString('hex') : undefined,
    megabytes: maxRSS / 1024,
  }),
);
