import { useRef, useState } from 'react';
import type { Board as DocketBoard } from '@agentlab/core/docket';
import { isUploading } from '@/features/docket/utils/editing';
import { ConfirmDialog, FormatBar, FullSheet, FullSheetDock, SendButton, TitleField } from '@agentlab/ui';
import { Editor, FORMAT_KEYS, type EditorHandle, type Upload } from '@/features/docket/components/Editor';

// A phone writes an issue's title and description in the sheet a new issue is written in, never in the page.

const ATTACH = { value: 'attach', label: 'Attach an image or a PDF', icon: 'photo' } as const;

export function EditSheet({
  d,
  title,
  body,
  focus,
  upload,
  onSave,
  onClose,
}: {
  d: DocketBoard;
  title: string;
  body: string;
  /** What was tapped. */
  focus: 'title' | 'body';
  upload: Upload;
  onSave: (values: { title?: string; body?: string }) => unknown;
  onClose: () => void;
}) {
  const [name, setName] = useState(title);
  const [words, setWords] = useState(body);
  const [discard, setDiscard] = useState(false);
  const editor = useRef<EditorHandle>(null);
  const changed = name.trim() !== title || words !== body;
  const canSave = !!name.trim() && !isUploading(words);
  const save = () => {
    if (!canSave) return;
    if (changed) {
      void onSave({
        ...(name.trim() !== title ? { title: name.trim() } : {}),
        ...(words !== body ? { body: words } : {}),
      });
    }
    onClose();
  };
  return (
    <>
      <FullSheet
        open
        onClose={() => {
          if (changed) setDiscard(true);
          else onClose();
        }}
        label="Edit the issue"
        initialFocus={focus === 'title' ? '[aria-label="Title"]' : '[aria-label="Description"]'}
        action={<SendButton label="Save" disabled={!canSave} onClick={save} />}
      >
        <TitleField
          aria-label="Title"
          enterKeyHint="next"
          spellCheck
          value={name}
          onChange={(e) => {
            setName(e.target.value.replace(/\n/g, ' '));
          }}
          onKeyDown={(e) => {
            if (e.key !== 'Enter') return;
            e.preventDefault();
            editor.current?.focus();
          }}
        />
        <Editor
          d={d}
          value={words}
          onChange={setWords}
          label="Description"
          placeholder="What it is, and what done looks like"
          size="sheet"
          bare
          plain
          handle={editor}
          upload={upload}
          onSubmit={save}
        />
        <FullSheetDock label="Formatting">
          <FormatBar
            keys={[...FORMAT_KEYS, ATTACH]}
            onPress={(k) => {
              if (k === 'attach') editor.current?.attach();
              else editor.current?.format(k);
            }}
          />
        </FullSheetDock>
      </FullSheet>
      <ConfirmDialog
        open={discard}
        title="Discard your changes?"
        text="What you wrote is lost."
        confirmLabel="Discard"
        cancelLabel="Keep editing"
        destructive
        onAnswer={(yes) => {
          setDiscard(false);
          if (yes) onClose();
        }}
      />
    </>
  );
}
