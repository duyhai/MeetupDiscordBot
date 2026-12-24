import { defineConfig } from 'vitest/config';

// Unit tests (`yarn test`): everything under tst/ except tst/integration/.
export default defineConfig({
  test: {
    environment: 'node',
    // Every test file: HTTP blocked (nock intercepts http/fetch; raw TCP
    // such as pg and redis is not affected).
    setupFiles: ['tst/setup/blockNetwork.ts'],
    include: ['tst/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**', 'tst/integration/**'],
    env: {
      DISCORD_CLIENT_ID: 'discord-client-id',
      DISCORD_SECRET: 'discord-secret',
      MEETUP_KEY: 'meetup-key',
      MEETUP_SECRET: 'meetup-secret',
      // Never a real Redis, whatever the shell has set: answers kept by one
      // run would be served to the next, whose tests then see no request.
      REDISCLOUD_URL: '',
    },
  },
});
