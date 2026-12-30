// The files the `message` command works with, in the companions' folders.
import { writeFileAtomic } from '@agentlab/platform/files';
import { Context, Effect, Layer } from 'effect';
import { copyFileTo, fileText, folderNames, makeFolder, pathExists, removeTree, statOf } from '@/core/files.ts';
import type { MessageFiles } from './utils/command.ts';

export class MessagesFilesClient extends Context.Service<MessagesFilesClient, MessageFiles>()(
  'agentlab/messages/MessagesFilesClient',
  {
    make: Effect.sync((): MessageFiles => ({
      read: (path) => (pathExists(path) ? fileText(path) : undefined),
      write: (path, text) => {
        writeFileAtomic(path, text);
      },
      list: (folder) => folderNames(folder),
      exists: (path) => pathExists(path),
      isFile: (path) => pathExists(path) && statOf(path).file,
      copy: (from, to) => {
        copyFileTo(from, to);
      },
      makeFolder: (path) => {
        makeFolder(path);
      },
      remove: (path) => {
        removeTree(path);
      },
    })),
  },
) {
  static readonly layer = Layer.effect(this, this.make);
}
