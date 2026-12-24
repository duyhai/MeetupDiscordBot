/**
 * A link inside a previewed page names the story of the page it goes to
 * (links.ts previewScript) in a message to Storybook, which then shows that
 * story, so the sidebar and the toolbar's style, theme and width follow the
 * click. Only a message from a page of the previews themselves counts, and
 * only a story id: nothing else in it is ever used.
 */
export function storyFromMessage(
  event: { origin: string; data: unknown },
  ownOrigin: string,
): string | undefined {
  const data = event.data as { type?: unknown; id?: unknown } | null;
  return event.origin === ownOrigin &&
    typeof data === 'object' &&
    data?.type === 'preview-story' &&
    typeof data.id === 'string' &&
    /^[a-z0-9-]{1,120}$/.test(data.id)
    ? data.id
    : undefined;
}

/** Listens on a window and hands each story asked for to `show`. */
export function listenForStories(
  win: {
    location: { origin: string };
    addEventListener(
      type: 'message',
      listener: (event: { origin: string; data: unknown }) => void,
    ): void;
  },
  show: (storyId: string) => void,
): void {
  win.addEventListener('message', (event) => {
    const id = storyFromMessage(event, win.location.origin);
    if (id !== undefined) {
      show(id);
    }
  });
}
