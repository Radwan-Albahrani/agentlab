import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { DiskImage } from '../api/types';
import { UnusedDisks } from './UnusedDisks';

const mocks = vi.hoisted(() => ({ posted: [] as string[] }));
vi.mock('../api/useAct', () => ({
  useAct: () => (url: string) => {
    mocks.posted.push(url);
    return Promise.resolve(true);
  },
}));

const GB = 2 ** 30;
const images: DiskImage[] = [
  { person: 'sara-example-com', real: 20 * GB, size: 60 * GB, changed: 1_764_600_000, used: true },
  {
    person: 'albaraa-netzero-sa',
    real: 9.3 * GB,
    size: 120 * GB,
    changed: 1_763_300_000,
    used: false,
    peek: { at: 1_764_600_000, fs: 'ext4', folders: [{ path: 'albaraa/home', bytes: 7 * GB }] },
  },
];

describe('UnusedDisks', () => {
  it('lists only the images no agent uses, with their real size and what is inside', () => {
    render(<UnusedDisks images={images} />);
    expect(screen.getByText('albaraa-netzero-sa')).toBeTruthy();
    expect(screen.queryByText('sara-example-com')).toBeNull();
    expect(screen.getByText(/^9\.3 GB on the server's disk \(holds up to 120 GB\)/)).toBeTruthy();
    expect(screen.getByText('albaraa/home')).toBeTruthy();
    expect(screen.getByText('sudo agentctl disk remove albaraa-netzero-sa')).toBeTruthy();
  });

  it('deletes only once the disk name is typed', async () => {
    const user = userEvent.setup();
    render(<UnusedDisks images={images} />);
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    const go = () => screen.getAllByRole('button', { name: 'Delete' }).at(-1) as HTMLButtonElement;
    expect(go().disabled).toBe(true);
    await user.type(screen.getByLabelText('Disk name'), 'albaraa-netzero-sa');
    expect(go().disabled).toBe(false);
    await user.click(go());
    expect(mocks.posted).toEqual(['/api/storage/disk/albaraa-netzero-sa/delete']);
  });

  it('shows nothing when every image is in use', () => {
    const { container } = render(<UnusedDisks images={images.slice(0, 1)} />);
    expect(container.textContent).toBe('');
  });
});
