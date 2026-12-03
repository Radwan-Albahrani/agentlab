import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Addresses } from '../../api/types';
import { AddressDialog } from './dialogs';

const mocks = vi.hoisted(() => ({ posted: [] as [string, unknown][] }));
vi.mock('../../api/useAct', () => ({
  useAct: () => (url: string, body: unknown) => {
    mocks.posted.push([url, body]);
    return Promise.resolve(true);
  },
}));

const found: Addresses = {
  short: 'box',
  set: false,
  full: 'box.tail1234.ts.net',
  hub: 'http://box:7190',
  hubFull: 'http://box.tail1234.ts.net:7190',
};

describe('AddressDialog', () => {
  beforeEach(() => {
    mocks.posted.length = 0;
  });

  it('keeps finding the name by default, saying what it found', async () => {
    const user = userEvent.setup();
    render(<AddressDialog open a={found} onClose={() => undefined} />);
    expect(screen.getByText(/Found now: box\./)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Apply' }));
    expect(mocks.posted).toEqual([['/api/manage/address', { shortHost: '' }]]);
  });

  it('takes one name with no dots', async () => {
    const user = userEvent.setup();
    render(<AddressDialog open a={found} onClose={() => undefined} />);
    await user.click(screen.getByText('This name'));
    const apply = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Apply' });
    expect(apply().disabled).toBe(true);
    await user.type(screen.getByLabelText('Short name'), 'jelly.tail');
    expect(apply().disabled).toBe(true);
    expect(screen.getByText(/One name with no dots/)).toBeTruthy();
    await user.clear(screen.getByLabelText('Short name'));
    await user.type(screen.getByLabelText('Short name'), 'Jelly');
    await user.click(apply());
    expect(mocks.posted).toEqual([['/api/manage/address', { shortHost: 'jelly' }]]);
  });
});
