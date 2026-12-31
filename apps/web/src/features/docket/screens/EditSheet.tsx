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
  /** Resolves to nothing when Docket refused: the sheet then stays, with what was written. */
  onSave: (values: { title?: string; body?: string }) => Promise<unknown>;
  onClose: () => void;
}) {
  const [name, setName] = useState(title);
  const [words, setWords] = useState(body);
  const [discard, setDiscard] = useState(false);
  const editor = useRef<EditorHandle>(null);
  const changed = name.trim() !== title || words !== body;
  const [saving, setSaving] = useState(false);
  const canSave = !!name.trim() && !isUploading(words) && !saving;
  const save = async () => {
    if (!canSave) return;
    if (changed) {
      setSaving(true);
      const saved = await onSave({
        ...(name.trim() !== title ? { title: name.trim() } : {}),
        ...(words !== body ? { body: words } : {}),
      });
      setSaving(false);
      if (!saved) return;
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
        action={<SendButton label="Save" disabled={!canSave} busy={saving} onClick={save} />}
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
          onSubmit={() => void save()}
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
