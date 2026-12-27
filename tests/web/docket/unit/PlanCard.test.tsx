import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { DecisionCard } from '@/shared/components/DecisionCard';

// A long plan waiting for its OK: labelled as a plan, whole in the card, decided from the same card.

const step = `Add a counter per key ${'and keep the old one until the next release '.repeat(20)}to the end`;
const plan = `Risk: medium\n\n1. ${step}\n2. Test a restart\n\nWhy:\n\n- Keys share a limit today`;
const nothing = () => undefined;

describe('a long plan on the card', () => {
  it('keeps every step whole and numbered, opened by Show all, with approve and decline there', async () => {
    const onSend = vi.fn<() => void>();
    render(
      <DecisionCard
        mark={null}
        who="admin · Agent"
        title="The plan waits for your OK"
        label="Plan"
        out={plan}
        yes="Approve the plan"
        no="Not this plan"
        canChange
        state="waiting"
        onSend={onSend}
        onDecline={nothing}
        onChange={nothing}
        onCancelChange={nothing}
        onSubmitChange={nothing}
        onRetry={nothing}
      />,
    );
    expect(screen.getByText('Plan')).toBeTruthy();
    expect(screen.queryByText('Goes out')).toBeNull();
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toContain(step);
    await userEvent.click(screen.getByRole('button', { name: 'Show all' }));
    expect(screen.getByRole('button', { name: 'Show less' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Not this plan' })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Approve the plan' }));
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it('takes a change longer than one line', async () => {
    const onSubmitChange = vi.fn<(text: string) => void>();
    render(
      <DecisionCard
        mark={null}
        who="admin · Agent"
        title="The plan waits for your OK"
        out={plan}
        yes="Approve the plan"
        no="Not this plan"
        canChange
        longChange
        state="changing"
        onSend={nothing}
        onDecline={nothing}
        onChange={nothing}
        onCancelChange={nothing}
        onSubmitChange={onSubmitChange}
        onRetry={nothing}
      />,
    );
    const words = `Keep the old counter.\n${'Say how it is undone. '.repeat(40).trim()}`;
    await userEvent.click(screen.getByLabelText('What to change'));
    await userEvent.paste(words);
    await userEvent.click(screen.getByRole('button', { name: 'Send change' }));
    expect(onSubmitChange).toHaveBeenCalledWith(words, false);
  });

  it('asks for the strongest model with a change', async () => {
    const onSubmitChange = vi.fn<(text: string, strongest?: boolean) => void>();
    render(
      <DecisionCard
        mark={null}
        who="admin · Agent"
        title="The plan waits for your OK"
        out={plan}
        yes="Approve the plan"
        no="Not this plan"
        canChange
        longChange
        offersStrongest
        state="changing"
        onSend={nothing}
        onDecline={nothing}
        onChange={nothing}
        onCancelChange={nothing}
        onSubmitChange={onSubmitChange}
        onRetry={nothing}
      />,
    );
    await userEvent.type(screen.getByLabelText('What to change'), 'Keep the old counter.');
    await userEvent.click(screen.getByRole('switch', { name: 'Use the strongest model' }));
    await userEvent.click(screen.getByRole('button', { name: 'Send change' }));
    expect(onSubmitChange).toHaveBeenCalledWith('Keep the old counter.', true);
  });
});
