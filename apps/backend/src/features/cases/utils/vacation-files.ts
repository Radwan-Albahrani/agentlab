// The files of a vacation reply: what the check is shown of them (images as images, small text quoted, the rest by name,
// type and size), and the images of the case a draft promises without attaching. A reminder to a teammate carries none
// (vacation-team.ts).
import { basename, extname, join, relative, sep } from 'node:path';
import { MAX_TRIAGE_IMAGES } from '@agentlab/core/bridge';
import { bytesText } from '@agentlab/core/size-rules';
import { config } from '@/core/companion-config.ts';
import { fileText, folderNames, pathExists, realPathOf, statOf } from '@/core/files.ts';
import { IMAGE_MAX, IMAGE_TYPES } from '@/features/chats/index.ts';
import { outbox } from '@/features/outbox/index.ts';
import { attachments, type Item, type prompts, type Task } from '@/features/tasks/index.ts';

const TEXT_TYPES = new Set(['.txt', '.md', '.csv']);
const TEXT_MAX = 2000; // a text file is quoted to the check up to this size
const TEXT_FILES_MAX = 3;

// What a draft says when it speaks of files.
const MENTIONS_FILES = /\b(screen ?shots?|images?|pictures?|photos?|attach\w*|files?)\b/i;

export interface ReviewFiles {
  shown: prompts.VacationCheckFile[]; // what the check is told of each file
  images: string[]; // the images, as the agent sees their paths
}

// The files ready to go with the reply, as the check is shown them.
export function forReview(it: Item): ReviewFiles {
  const shown: prompts.VacationCheckFile[] = [];
  const images: string[] = [];
  const root = realPathOf(config.FILES);
  let texts = 0;
  for (const path of attachments.ready(it)) {
    const name = basename(path);
    const ext = extname(name).toLowerCase();
    const size = statOf(path).size;
    const type = ext.slice(1).toUpperCase();
    const within = path.startsWith(root + sep);
    if (IMAGE_TYPES[ext] && size <= IMAGE_MAX && within && images.length < MAX_TRIAGE_IMAGES) {
      images.push(join(config.AGENT_FILES, relative(root, path)));
      shown.push({ name, kind: 'image', label: `${type} image`, size: bytesText(size) });
    } else if (TEXT_TYPES.has(ext) && size <= TEXT_MAX && texts < TEXT_FILES_MAX) {
      texts += 1;
      shown.push({ name, kind: 'text', label: `${type} text`, size: bytesText(size), text: fileText(path) });
    } else {
      shown.push({ name, kind: 'other', label: `${type} file`, size: bytesText(size) });
    }
  }
  return { shown, images };
}

// A draft that speaks of files and attaches none carries the images of the case's outbox: nothing else goes to the person,
// so a reply never promises files it does not carry. The check reads them like any attached file.
export function attachPromised(task: Task, it: Item): void {
  if (attachments.ready(it).length || !MENTIONS_FILES.test(it.text ?? '') || !task.outbox) return;
  const box = join(outbox.outboxFolder(), task.outbox);
  if (!pathExists(box)) return;
  const names = folderNames(box)
    .filter((n) => IMAGE_TYPES[extname(n).toLowerCase()] !== undefined && !it.files?.includes(n))
    .sort((a, b) => a.localeCompare(b))
    .slice(0, MAX_TRIAGE_IMAGES);
  if (!names.length) return;
  it.files = [...(it.files ?? []), ...names];
  attachments.check(it, box);
}
