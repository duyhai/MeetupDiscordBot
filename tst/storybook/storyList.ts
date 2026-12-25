/** Every story there is, read from the story files themselves. */
import fs from 'node:fs';
import path from 'node:path';

const STORIES = path.resolve('storybook/stories');

/** `Host/Co-host request` + `VolunteerWaits` → the id Storybook gives it. */
const kebab = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
const storyId = (title: string, exportName: string) =>
  `${kebab(title)}--${kebab(exportName.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2'))}`;

export interface StoryFile {
  id: string;
  type: 'story';
  importPath: string;
  exportName: string;
  title: string;
  /** The choices the story passes to its page. */
  args: Record<string, string>;
}

/** The story list `storybook build` writes, by id. */
export async function storyList(): Promise<Record<string, StoryFile>> {
  const files = fs
    .readdirSync(STORIES)
    .filter((f) => f.endsWith('.stories.ts'));
  const mods = await Promise.all(
    files.map(
      (file) =>
        import(/* @vite-ignore */ path.join(STORIES, file)) as Promise<
          Record<string, { args?: Record<string, string> }> & {
            default: { title: string; args?: Record<string, string> };
          }
        >,
    ),
  );
  const entries: Record<string, StoryFile> = {};
  mods.forEach((mod, i) => {
    for (const exportName of Object.keys(mod)) {
      if (exportName !== 'default') {
        const id = storyId(mod.default.title, exportName);
        entries[id] = {
          id,
          type: 'story',
          importPath: `./stories/${files[i]}`,
          exportName,
          title: mod.default.title,
          args: { ...mod.default.args, ...mod[exportName].args },
        };
      }
    }
  });
  return entries;
}
