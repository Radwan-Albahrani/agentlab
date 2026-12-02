import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import type { Docket } from '../../api/types';
import { Editor } from './Editor';

const d = {
  agent: 'admin',
  people: [
    { id: 'owner', name: 'Radwan', handle: 'radwan', me: true },
    { id: 'p1', name: 'Sam Lee', handle: 'sam', me: false },
  ],
  personas: [
    {
      id: 'qa',
      name: 'QA',
      handle: 'qa',
      role: 'Tests it',
      prompt: '',
      model: 'default',
      tools: [],
      color: '#d97706',
      created: 0,
    },
  ],
} as unknown as Docket;

function Box({ onValue, onSubmit }: { onValue: (v: string) => void; onSubmit?: () => void }) {
  const [value, setValue] = useState('');
  return (
    <Editor
      d={d}
      value={value}
      onChange={(v) => {
        setValue(v);
        onValue(v);
      }}
      label="Comment"
      onSubmit={onSubmit}
    />
  );
}

const setup = (onSubmit?: () => void) => {
  const seen = { value: '' };
  render(
    <Box
      onValue={(v) => {
        seen.value = v;
      }}
      onSubmit={onSubmit}
    />,
  );
  return seen;
};

describe('the Markdown editor', () => {
  it('goes on with a list on Enter and ends it on an empty item', async () => {
    const seen = setup();
    await userEvent.type(screen.getByRole('textbox', { name: 'Comment' }), '- one{Enter}two{Enter}{Enter}after');
    expect(seen.value).toBe('- one\n- two\n\nafter');
  });

  it('suggests who an @ names and puts the handle in on Enter', async () => {
    const seen = setup();
    await userEvent.type(screen.getByRole('textbox', { name: 'Comment' }), 'ask @q');
    expect(screen.getByRole('combobox', { name: 'Comment' })).toBeTruthy();
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([expect.stringContaining('@qa')]);
    await userEvent.keyboard('{Enter}why?');
    expect(seen.value).toBe('ask @qa why?');
    expect(screen.queryByRole('option')).toBeNull();
  });

  it('moves through the suggestions with the arrows, and Escape closes them', async () => {
    const seen = setup();
    await userEvent.type(screen.getByRole('textbox', { name: 'Comment' }), '@');
    expect(screen.getAllByRole('option')).toHaveLength(4); // two people, the companion, the agent
    await userEvent.keyboard('{ArrowDown}{Enter}');
    expect(seen.value).toBe('@sam ');
    await userEvent.keyboard('@{Escape}');
    expect(screen.queryByRole('option')).toBeNull();
  });

  it('sends on Cmd+Enter and makes bold on Cmd+B', async () => {
    const sent = vi.fn<() => void>();
    const seen = setup(sent);
    await userEvent.type(screen.getByRole('textbox', { name: 'Comment' }), 'x{Meta>}b{/Meta}y{Meta>}{Enter}{/Meta}');
    expect(seen.value).toBe('x**y**');
    expect(sent).toHaveBeenCalledOnce();
  });
});
