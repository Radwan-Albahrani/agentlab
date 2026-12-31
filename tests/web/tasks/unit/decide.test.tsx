import { render, screen } from '@testing-library/react';
import type { Decision } from '@agentlab/core/hub-companions';
import { Decide } from '@/features/tasks';
import { ShellContext, type ShellApi } from '@/shared/hooks/shell';

const shell = { decisions: { stateOf: () => 'waiting', errorOf: () => '' } } as unknown as ShellApi;

const show = (kind: Decision['kind'], body: string) =>
  render(
    <ShellContext value={shell}>
      <Decide
        companion="leafy"
        display="Leafy"
        app="slack"
        d={{ id: 'd1', kind, title: 'Decide', body, who: 'Alex', at: 1 } as Decision}
      />
    </ShellContext>,
  );

test('on Slack, what we ask reads as Markdown and a person’s own words as Slack’s markup', () => {
  show('post', '**To #general:**\n> Shipped');
  expect(screen.getByText('To #general:').tagName).toBe('STRONG');
  show('request', '*make it bigger* **please**');
  expect(screen.getByText('make it bigger').tagName).toBe('STRONG');
});
