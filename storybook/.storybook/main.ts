import type { StorybookConfig } from '@storybook/html-vite';

import { pageServer } from '../pageServer';

const config: StorybookConfig = {
  framework: '@storybook/html-vite',
  stories: ['../stories/*.stories.ts'],
  core: { disableTelemetry: true },
  viteFinal: (viteConfig) => ({
    ...viteConfig,
    plugins: [...(viteConfig.plugins ?? []), pageServer()],
  }),
};

export default config;
