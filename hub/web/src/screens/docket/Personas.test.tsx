import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { DocketMcp } from '../../api/types';
import { deriveHandle, handleProblem, PersonaForm, personaBody, toolCatalogue, toolSummary } from './Personas';

const tool = (name: string, title: string, writes: boolean) => ({ name, title, description: `${title}, said longer`, writes });
const MCP: DocketMcp = {
  tools: [
    tool('search_issues', 'Search issues', false),
    tool('get_issue', 'Read an issue', false),
    tool('update_issue', "Change an issue's fields", true),
    tool('move_issue', 'Move an issue', true),
    tool('create_sub_issue', 'Create a sub-issue', true),
  ],
  connectors: [{ name: 'sentry', what: 'Errors, issues, releases' }],
  default: ['search_issues', 'get_issue', 'update_issue'],
  companions: [],
};
const GROUPS = toolCatalogue(MCP);

describe('companion handles', () => {
  it('derives a handle from the name, starting with a letter', () => {
    expect(deriveHandle('QA')).toBe('qa');
    expect(deriveHandle('  Release Bot ')).toBe('release-bot');
    expect(deriveHandle('2nd Désigner!')).toBe('nd-dsigner');
    expect(deriveHandle('x'.repeat(40))).toHaveLength(30);
  });

  it('checks a handle by the agent rules', () => {
    expect(handleProblem('', [])).toBe('Give it a handle.');
    expect(handleProblem('q', [])).toMatch(/2 to 30/);
    expect(handleProblem('9qa', [])).toMatch(/starting with a letter/);
    expect(handleProblem('qa', ['admin', 'qa'])).toBe('@qa is taken.');
    expect(handleProblem('qa_2-b', ['admin'])).toBe('');
  });

  it('sends the id only when editing', () => {
    const f = {
      name: ' QA ',
      handle: 'qa',
      role: '',
      prompt: 'p',
      model: 'fast' as const,
      tools: [],
      connectors: [],
      color: '#5e6ad2',
    };
    expect(personaBody(f)).toEqual({ op: 'persona', persona: { ...f, name: 'QA' } });
    expect(personaBody(f, 'abc').persona).toMatchObject({ id: 'abc', name: 'QA' });
  });
});

describe('the companion form', () => {
  const setup = (taken: string[] = ['admin', 'radwan']) => {
    const act = vi.fn<(body: Record<string, unknown>) => Promise<{ ok: boolean; message: string }>>(() =>
      Promise.resolve({ ok: true, message: 'Saved.' }),
    );
    const done = vi.fn<() => void>();
    render(<PersonaForm persona={null} taken={taken} groups={GROUPS} connectors={MCP.connectors} act={act} onDone={done} />);
    return { act, done };
  };

  it('follows the name with the handle until the handle is edited', async () => {
    setup();
    await userEvent.type(screen.getByRole('textbox', { name: 'Name' }), 'Release Bot');
    const handle = screen.getByRole('textbox', { name: 'Handle' });
    expect((handle as HTMLInputElement).value).toBe('release-bot');
    await userEvent.clear(handle);
    await userEvent.type(handle, 'ship');
    await userEvent.type(screen.getByRole('textbox', { name: 'Name' }), ' Two');
    expect((handle as HTMLInputElement).value).toBe('ship');
  });

  it('says live when a handle is taken or malformed, and holds the save', async () => {
    setup(['admin', 'qa']);
    await userEvent.type(screen.getByRole('textbox', { name: 'Name' }), 'QA');
    expect(screen.getByText('@qa is taken.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Add companion' }).hasAttribute('disabled')).toBe(true);
    const handle = screen.getByRole('textbox', { name: 'Handle' });
    await userEvent.clear(handle);
    await userEvent.type(handle, '1qa');
    expect(screen.getByText(/starting with a letter/)).toBeTruthy();
  });

  it('offers the MCP tools as reads, then the writes that change the board', () => {
    expect(GROUPS.map((g) => [g.name, g.tools.map((t) => t.id)])).toEqual([
      ['Read', ['search_issues', 'get_issue']],
      ['Write', ['update_issue', 'move_issue', 'create_sub_issue']],
    ]);
    expect(toolCatalogue({ tools: [] })).toEqual([]);
    expect(toolSummary(GROUPS, [])).toBe('No tools');
    expect(toolSummary(GROUPS, ['get_issue', 'move_issue', 'update_issue'])).toBe('3 tools, 2 that write');
    setup();
    expect(screen.getByRole('group', { name: 'Write tools' })).toBeTruthy();
  });

  it('starts a companion with the reads, and sends the tools and connectors ticked in the catalogue order', async () => {
    const { act, done } = setup();
    await userEvent.type(screen.getByRole('textbox', { name: 'Name' }), 'QA');
    const box = (name: RegExp) => screen.getByRole('checkbox', { name });
    expect(box(/^Search issues/).getAttribute('aria-checked')).toBe('true');
    await userEvent.click(box(/^Create a sub-issue/));
    await userEvent.click(box(/^Change an issue's fields/));
    await userEvent.click(box(/^Move an issue/));
    await userEvent.click(box(/^Move an issue/));
    await userEvent.click(box(/^Search issues/));
    await userEvent.click(box(/^Sentry/));
    await userEvent.click(screen.getByRole('button', { name: 'Add companion' }));
    expect(act).toHaveBeenCalledTimes(1);
    expect(act.mock.calls[0]?.[0]).toMatchObject({
      op: 'persona',
      persona: {
        name: 'QA',
        handle: 'qa',
        model: 'default',
        tools: ['get_issue', 'update_issue', 'create_sub_issue'],
        connectors: ['sentry'],
      },
    });
    expect(act.mock.calls[0]?.[0].persona).not.toHaveProperty('id');
    expect(done).toHaveBeenCalled();
  });

  it('fills an empty prompt from a template', async () => {
    setup();
    await userEvent.click(screen.getByRole('button', { name: 'Designer' }));
    expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Prompt' }).value).toMatch(/^You review UI and UX/);
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Handle' }).value).toBe('designer');
    expect(screen.queryByRole('button', { name: 'Designer' })).toBeNull();
  });
});
