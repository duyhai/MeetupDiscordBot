import type { Preview } from '@storybook/html-vite';
import { addons } from 'storybook/preview-api';

import { listenForStories } from '../storyMessage';

// A link inside a previewed page asks for the story of the page it goes to.
listenForStories(window, (storyId) => {
  addons.getChannel().emit('selectStory', { storyId });
});

const preview: Preview = {
  parameters: {
    layout: 'fullscreen',
    // The built copy has one file per story: no Controls there.
    controls: { disable: Boolean(import.meta.env?.PROD) },
    viewport: {
      options: {
        phone: {
          name: 'Phone 390',
          styles: { width: '390px', height: '844px' },
          type: 'mobile',
        },
        desktop: {
          name: 'Desktop 1280',
          styles: { width: '1280px', height: '900px' },
          type: 'desktop',
        },
      },
    },
  },
  globalTypes: {
    theme: {
      description: 'Light or dark, as the visitor saved it',
      toolbar: {
        title: 'Theme',
        icon: 'mirror',
        items: ['light', 'dark'],
        dynamicTitle: true,
      },
    },
    palette: {
      description: 'The four styles',
      toolbar: {
        title: 'Style',
        icon: 'paintbrush',
        items: [
          { value: 'night', title: 'Night market' },
          { value: 'paper', title: 'Paper' },
          { value: 'potluck', title: 'Potluck' },
          { value: 'quiet', title: 'Quiet' },
        ],
        dynamicTitle: true,
      },
    },
  },
  initialGlobals: {
    theme: 'light',
    palette: 'night',
    viewport: { value: 'desktop', isRotated: false },
  },
};

export default preview;
