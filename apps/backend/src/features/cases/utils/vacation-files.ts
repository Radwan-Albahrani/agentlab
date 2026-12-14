// The files of a vacation reply: what the check is shown of them (images as images, small text quoted, the rest by name,
// type and size). Only what the agent attached goes. A reminder to a teammate carries none (vacation-team.ts).
import { basename, extname, join, relative, sep } from 'node:path';
import { MAX_TRIAGE_IMAGES } from '@agentlab/core/bridge';
import { bytesText } from '@agentlab/core/size-rules';
import { config } from '@/core/companion-config.ts';
import { fileText, realPathOf, statOf } from '@/core/files.ts';
import { IMAGE_MAX, IMAGE_TYPES } from '@/features/chats/index.ts';
import { attachments, type Item, type prompts } from '@/features/tasks/index.ts';

const TEXT_TYPES = new Set(['.txt', '.md', '.csv']);
const TEXT_MAX = 2000; // a text file is quoted to the check up to this size
const TEXT_FILES_MAX = 3;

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
