import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { flushSync } from 'react-dom';
import { MemoryRouter } from 'react-router';
import { Button, LinkButton } from './Button';
import { Search, type SearchEntry } from './Search';
import { ChipFilter, Disclosure, Fold, FoldPanel, FoldTrigger, InfoTip, RadioCards, Segments, Switch } from './controls';
import { ConfirmDialog, Dialog } from './Dialog';
import { Feed } from './Feed';
import { Field, SearchInput, TextArea, TextInput } from './inputs';
import { ScrollRegion, Tiles } from './layout';
import { MoreMenu, PickMenu } from './Menu';
import { Blink, LiveLine, PulseDot } from './motion';
import { Callout, Hero, Section, Stat } from './page';
import { Pager } from './Pager';
import { Picker } from './Picker';
import { Row } from './Row';
import { Select } from './Select';
import { Badge, Count, Dot, Faces, Meter } from './status';
import { Tabs } from './Tabs';
import { Kbd } from './text';

const settle = () =>
  act(
    () =>
      new Promise((resolve) => {
        setTimeout(resolve, 0);
      }),
  );

function ChannelPicker({ onPick, onMiss }: { onPick: (v: string) => void; onMiss?: () => void }) {
  const [v, setV] = useState('');
  return (
    <Picker
      onMiss={onMiss}
      label="Channel"
      placeholder="Pick a channel"
      items={[
        { value: 'C1', label: '#general' },
        { value: 'C2', label: '#random' },
        { value: 'C3', label: '#gear' },
      ]}
      value={v}
      onChange={(next) => {
        setV(next);
        onPick(next);
      }}
    />
  );
}

describe('Picker', () => {
  it('typing narrows the options and Enter picks the highlighted one', async () => {
    const user = userEvent.setup();
    const picked: string[] = [];
    render(<ChannelPicker onPick={(v) => picked.push(v)} />);
    const box = screen.getByRole('combobox', { name: 'Channel' });
    await user.click(box);
    expect(screen.getAllByRole('option')).toHaveLength(3);
    await user.keyboard('ge');
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['#general', '#gear']);
    await user.keyboard('n');
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['#general']);
    await user.keyboard('{ArrowDown}{Enter}');
    expect(picked).toEqual(['C1']);
    expect(box).toHaveProperty('value', '#general');
  });

  it('says so when nothing matches', async () => {
    const user = userEvent.setup();
    render(<ChannelPicker onPick={() => undefined} />);
    await user.click(screen.getByRole('combobox', { name: 'Channel' }));
    await user.keyboard('zzz');
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    expect(screen.getByText('Nothing matches')).toBeTruthy();
  });

  it('asks for a fresher list only when the typed text matches nothing', async () => {
    const user = userEvent.setup();
    const missed: string[] = [];
    render(<ChannelPicker onPick={() => undefined} onMiss={() => missed.push('miss')} />);
    await user.click(screen.getByRole('combobox', { name: 'Channel' }));
    await user.keyboard('ge');
    expect(missed).toEqual([]);
    await user.keyboard('x');
    expect(missed).toEqual(['miss']);
  });
});

describe('Dialog', () => {
  function Opener() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <Button
          label="Open details"
          onClick={() => {
            setOpen(true);
          }}
        />
        <Dialog
          open={open}
          onClose={() => {
            setOpen(false);
          }}
          title="Details"
          text="About this agent"
        >
          <Field label="Name">
            <TextInput value="" onChange={() => undefined} />
          </Field>
          <Button
            label="Close"
            onClick={() => {
              setOpen(false);
            }}
          />
        </Dialog>
      </>
    );
  }

  it('is named by its title, keeps Tab inside, and Escape closes it back to the opener', async () => {
    const user = userEvent.setup();
    render(<Opener />);
    const opener = screen.getByRole('button', { name: 'Open details' });
    await user.click(opener);
    await settle();
    const dialog = screen.getByRole('dialog', { name: 'Details' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.contains(document.activeElement)).toBe(true);
    for (let i = 0; i < 4; i++) {
      await user.tab();
      expect(dialog.contains(document.activeElement)).toBe(true);
    }
    await user.keyboard('{Escape}');
    await settle();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it('closes from its own Close button', async () => {
    const user = userEvent.setup();
    render(<Opener />);
    await user.click(screen.getByRole('button', { name: 'Open details' }));
    await settle();
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' }));
    await settle();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('ConfirmDialog', () => {
  it('is titled by its question, starts on Cancel, answers each button, and leaves the action to a person', async () => {
    const user = userEvent.setup();
    const answers: boolean[] = [];
    const restart = { text: 'Restart the hub? Pages reconnect by themselves.', action: 'Restart' };
    const { rerender } = render(<ConfirmDialog ask={restart} onAnswer={(ok) => answers.push(ok)} />);
    await settle();
    const ask = screen.getByRole('alertdialog', { name: 'Restart the hub?' });
    expect(ask.textContent).toContain('Pages reconnect by themselves.');
    expect(document.activeElement).toBe(within(ask).getByRole('button', { name: 'Cancel' }));
    const confirm = within(ask).getByRole('button', { name: 'Restart' });
    expect(confirm.dataset.agentConfirm).toBe(restart.text);
    await user.click(within(ask).getByRole('button', { name: 'Cancel' }));
    expect(answers).toEqual([false]);
    rerender(<ConfirmDialog ask={null} onAnswer={(ok) => answers.push(ok)} />);
    await settle();
    rerender(<ConfirmDialog ask={{ text: 'Delete it?', action: 'Delete', danger: true }} onAnswer={(ok) => answers.push(ok)} />);
    await settle();
    expect(screen.getByRole('alertdialog', { name: 'Delete it?' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    expect(answers).toEqual([false, true]);
  });
});

describe('MoreMenu', () => {
  it('opens on Enter, a disabled item is reached but does nothing, Enter runs one and focus returns', async () => {
    const user = userEvent.setup();
    const ran: string[] = [];
    render(
      <MoreMenu
        label="More for scout"
        entries={[
          { label: 'History', onSelect: () => ran.push('history') },
          { label: 'Rename', disabled: true, onSelect: () => ran.push('rename') },
          { label: 'Delete', danger: true, onSelect: () => ran.push('delete') },
        ]}
      />,
    );
    const trigger = screen.getByRole('button', { name: 'More for scout' });
    trigger.focus();
    await user.keyboard('{Enter}');
    await settle();
    const menu = screen.getByRole('menu');
    expect(document.activeElement).toBe(within(menu).getByRole('menuitem', { name: 'History' }));
    expect(within(menu).getByRole('menuitem', { name: 'Rename' }).getAttribute('aria-disabled')).toBe('true');
    expect(within(menu).getByRole('menuitem', { name: 'Delete' }).dataset).toHaveProperty('destructive');
    await user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(within(menu).getByRole('menuitem', { name: 'Rename' }));
    await user.keyboard('{Enter}');
    expect(ran).toEqual([]);
    await user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(within(menu).getByRole('menuitem', { name: 'Delete' }));
    await user.keyboard('{Enter}');
    await settle();
    expect(ran).toEqual(['delete']);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('Escape closes it without running anything', async () => {
    const user = userEvent.setup();
    const ran: string[] = [];
    render(<MoreMenu label="More for scout" entries={[{ label: 'History', onSelect: () => ran.push('history') }]} />);
    await user.click(screen.getByRole('button', { name: 'More for scout' }));
    await settle();
    await user.keyboard('{Escape}');
    await settle();
    expect(screen.queryByRole('menu')).toBeNull();
    expect(ran).toEqual([]);
  });
});

describe('PickMenu', () => {
  it('checks the current choice and picks another with the keyboard', async () => {
    const user = userEvent.setup();
    const picked: string[] = [];
    render(
      <PickMenu
        label="Sort"
        icon="sort"
        value="new"
        options={[
          { value: 'new', label: 'Newest' },
          { value: 'old', label: 'Oldest' },
        ]}
        onChange={(v) => picked.push(v)}
      />,
    );
    act(() => {
      screen.getByRole('button', { name: 'Sort' }).focus();
    });
    await user.keyboard('{Enter}');
    await settle();
    const newest = screen.getByRole('menuitemradio', { name: 'Newest' });
    expect(newest.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('menuitemradio', { name: 'Oldest' }).getAttribute('aria-checked')).toBe('false');
    expect(document.activeElement).toBe(newest);
    await user.keyboard('{ArrowDown}{Enter}');
    await settle();
    expect(picked).toEqual(['old']);
    expect(screen.queryByRole('menu')).toBeNull();
  });
});

describe('Tabs', () => {
  function Views() {
    const [v, setV] = useState('a');
    return (
      <Tabs
        label="Scout views"
        value={v}
        onChange={setV}
        items={[
          { value: 'a', label: 'Overview', content: 'All of it' },
          { value: 'b', label: 'Tasks', count: 3, content: 'The tasks' },
          { value: 'c', label: 'Logs', content: 'The logs' },
        ]}
      />
    );
  }

  it('arrows move the selection, one tab is tabbable, and the panel follows', async () => {
    const user = userEvent.setup();
    render(<Views />);
    const list = screen.getByRole('tablist', { name: 'Scout views' });
    const tabs = within(list).getAllByRole('tab');
    expect(tabs.map((t) => t.getAttribute('tabindex'))).toEqual(['0', '-1', '-1']);
    tabs[0]!.focus();
    await user.keyboard('{ArrowRight}');
    expect(screen.getByRole('tab', { name: /Tasks/ }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tabpanel').textContent).toBe('The tasks');
    await user.keyboard('{ArrowLeft}{ArrowLeft}');
    expect(screen.getByRole('tab', { name: 'Logs' }).getAttribute('aria-selected')).toBe('true');
    await user.keyboard('{Home}');
    expect(screen.getByRole('tab', { name: 'Overview' }).getAttribute('aria-selected')).toBe('true');
  });
});

describe('Segments and ChipFilter', () => {
  it('is one choice of a few: arrows move the choice, and an icon segment is named', async () => {
    const user = userEvent.setup();
    const changed: string[] = [];
    function Filter() {
      const [v, setV] = useState('all');
      return (
        <Segments
          label="Filter tasks"
          value={v}
          options={[
            { value: 'all', label: 'All' },
            { value: 'errands', label: 'Errands' },
            { value: 'grid', label: 'Grid view', icon: 'grid' },
          ]}
          onChange={(next) => {
            changed.push(next);
            setV(next);
          }}
        />
      );
    }
    render(<Filter />);
    const group = screen.getByRole('radiogroup', { name: 'Filter tasks' });
    const all = within(group).getByRole('radio', { name: 'All' });
    expect(all.getAttribute('aria-checked')).toBe('true');
    expect(within(group).getByRole('radio', { name: 'Grid view' }).getAttribute('aria-checked')).toBe('false');
    await user.click(all);
    expect(changed).toEqual([]);
    await user.keyboard('{ArrowRight}');
    expect(document.activeElement).toBe(within(group).getByRole('radio', { name: 'Errands' }));
    expect(changed).toEqual(['errands']);
  });

  it('pressing the chosen chip clears the filter', async () => {
    const user = userEvent.setup();
    const changed: string[] = [];
    render(
      <ChipFilter
        label="Labels"
        value="bug"
        options={[
          { value: 'bug', count: 2 },
          { value: 'docs', count: 1 },
        ]}
        onChange={(v) => changed.push(v)}
      />,
    );
    const bug = screen.getByRole('button', { name: /bug/ });
    expect(bug.getAttribute('aria-pressed')).toBe('true');
    await user.click(bug);
    await user.click(screen.getByRole('button', { name: /docs/ }));
    expect(changed).toEqual(['', 'docs']);
  });
});

describe('Switch', () => {
  it('Space toggles it, and a press while saving is ignored', async () => {
    const user = userEvent.setup();
    let finish: () => void = () => undefined;
    let saves = 0;
    render(
      <Switch
        on={false}
        label="Presenting"
        onToggle={() => {
          saves++;
          return new Promise<void>((resolve) => {
            finish = resolve;
          });
        }}
      />,
    );
    const sw = screen.getByRole('switch', { name: 'Presenting' });
    expect(sw.getAttribute('aria-checked')).toBe('false');
    expect(sw.hasAttribute('aria-busy')).toBe(false);
    sw.focus();
    await user.keyboard(' ');
    expect(saves).toBe(1);
    expect(sw.getAttribute('aria-busy')).toBe('true');
    await user.keyboard(' ');
    expect(saves).toBe(1);
    await act(async () => {
      finish();
      await Promise.resolve();
    });
    expect(sw.hasAttribute('aria-busy')).toBe(false);
    await user.keyboard(' ');
    expect(saves).toBe(2);
  });
});

describe('RadioCards', () => {
  it('arrow keys check the next card and the card shows it', async () => {
    const user = userEvent.setup();
    function Files() {
      const [v, setV] = useState<'keep' | 'delete'>('keep');
      return (
        <RadioCards
          label="What happens to its files"
          value={v}
          options={[
            { value: 'keep', title: 'Keep' },
            { value: 'delete', title: 'Delete' },
          ]}
          onChange={setV}
        />
      );
    }
    render(<Files />);
    const group = screen.getByRole('radiogroup', { name: 'What happens to its files' });
    const keep = within(group).getByRole('radio', { name: 'Keep' });
    expect(keep.getAttribute('aria-checked')).toBe('true');
    keep.focus();
    await user.keyboard('{ArrowDown}');
    const del = within(group).getByRole('radio', { name: 'Delete' });
    expect(del.getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(del);
    expect(del.closest('label')?.querySelector('[data-checked]')).toBe(del);
  });
});

describe('Disclosure and InfoTip', () => {
  it('a disclosure opens with Enter', async () => {
    const user = userEvent.setup();
    render(<Disclosure label="Paste a .env file">The form</Disclosure>);
    const trigger = screen.getByRole('button', { name: /Paste a .env file/ });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('The form')).toBeNull();
    trigger.focus();
    await user.keyboard('{Enter}');
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('The form')).toBeTruthy();
  });

  it('an info tip opens, is named, and Escape returns focus to it', async () => {
    const user = userEvent.setup();
    render(<InfoTip label="About owner.txt">How to get or replace it: ask.</InfoTip>);
    const trigger = screen.getByRole('button', { name: 'About owner.txt' });
    await user.click(trigger);
    await settle();
    expect(screen.getByRole('dialog', { name: 'About owner.txt' }).textContent).toContain('How to get or replace it');
    await user.keyboard('{Escape}');
    await settle();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});

describe('Select', () => {
  function Mode({ onPick }: { onPick: (v: string) => void }) {
    const [v, setV] = useState('auto');
    return (
      <Select
        label="Review mode"
        value={v}
        options={[
          { value: 'auto', label: 'Automatic', help: 'Reviews each new pull request' },
          { value: 'ask', label: 'On request' },
          { value: 'off', label: 'Off' },
        ]}
        onChange={(next) => {
          setV(next);
          onPick(next);
        }}
      />
    );
  }

  it('shows the choice, opens, arrows move, Enter picks and Escape closes', async () => {
    const user = userEvent.setup();
    const picked: string[] = [];
    render(<Mode onPick={(v) => picked.push(v)} />);
    const trigger = screen.getByRole('combobox', { name: 'Review mode' });
    expect(trigger.textContent).toBe('Automatic');
    trigger.focus();
    await user.keyboard('{ArrowDown}');
    await settle();
    const list = screen.getByRole('listbox');
    expect(within(list).getAllByRole('option')).toHaveLength(3);
    expect(
      within(list)
        .getByRole('option', { name: /Automatic/ })
        .getAttribute('aria-selected'),
    ).toBe('true');
    await user.keyboard('{ArrowDown}{Enter}');
    await settle();
    expect(picked).toEqual(['ask']);
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(trigger.textContent).toBe('On request');
    expect(document.activeElement).toBe(trigger);
    await user.keyboard('{ArrowDown}');
    await settle();
    await user.keyboard('{ArrowDown}{Escape}');
    await settle();
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(picked).toEqual(['ask']);
    expect(trigger.textContent).toBe('On request');
    await settle();
  });
});

describe('Search', () => {
  const entries: SearchEntry[] = [
    { id: 'go-helper', group: 'Go to', label: 'Helper', icon: null },
    { id: 'go-services', group: 'Go to', label: 'Services', icon: null },
    { id: 'theme', group: 'Actions', label: 'Switch to dark theme', icon: null },
  ];
  const rank = (list: SearchEntry[], q: string) =>
    q ? list.filter((e) => e.label.toLowerCase().includes(q.toLowerCase())).toReversed() : list;

  it('focuses on its shortcut, groups at first, lists the ranked hits as you type, and Enter runs the best', async () => {
    const user = userEvent.setup();
    const ran: string[] = [];
    const { rerender } = render(<Search entries={entries} rank={rank} onRun={(e) => ran.push(e.id)} phone={false} focusOn={0} />);
    rerender(<Search entries={entries} rank={rank} onRun={(e) => ran.push(e.id)} phone={false} focusOn={1} />);
    await settle();
    const input = screen.getByRole('combobox', { name: 'Search' });
    expect(document.activeElement).toBe(input);
    expect(screen.getByRole('listbox').textContent).toMatch(/^Go to.*Actions/);
    await user.keyboard('e');
    // the caller's ranking decides the order: this one puts later entries first
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Switch to dark theme', 'Services', 'Helper']);
    await user.keyboard('lp');
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Helper']);
    await user.keyboard('{Enter}');
    expect(ran).toEqual(['go-helper']);
  });

  it('keeps an edit when a render lands before the field hears it, and a run empties the field', async () => {
    const user = userEvent.setup();
    const asked: string[] = [];
    const view = () => (
      <Search
        entries={[...entries]}
        rank={rank}
        onRun={() => undefined}
        phone={false}
        focusOn={0}
        onQuery={(q) => asked.push(q)}
      />
    );
    const { rerender } = render(view());
    const input = screen.getByRole<HTMLInputElement>('combobox', { name: 'Search' });
    // a browser runs microtasks between an event's listeners: a commit can land after the edit, before UI SDK's listener
    input.addEventListener(
      'input',
      () => {
        flushSync(() => {
          rerender(view());
        });
      },
      { capture: true },
    );
    await user.click(input);
    await user.keyboard('lp');
    expect(input.value).toBe('lp');
    expect(asked.at(-1)).toBe('lp');
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Helper']);
    await user.clear(input);
    expect(asked.at(-1)).toBe('');
    expect(screen.getAllByRole('option')).toHaveLength(3);
    await user.keyboard('serv{Enter}');
    expect(input.value).toBe('');
    expect(asked.at(-1)).toBe('');
  });

  it('says what found nothing', async () => {
    const user = userEvent.setup();
    render(<Search entries={entries} rank={rank} onRun={() => undefined} phone={false} focusOn={0} />);
    await user.click(screen.getByRole('combobox', { name: 'Search' }));
    await user.keyboard('zzz');
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    expect(screen.getByText('Nothing matches “zzz”.')).toBeTruthy();
  });
});

describe('Pager and Meter', () => {
  it('steps pages from its own state and marks the ends', async () => {
    const user = userEvent.setup();
    function Pages() {
      const [p, setP] = useState(0);
      return <Pager page={p} pages={2} setPage={setP} />;
    }
    render(<Pages />);
    const nav = screen.getByRole('navigation', { name: 'Pages' });
    expect(within(nav).getByText('1 / 2')).toBeTruthy();
    const older = within(nav).getByRole('button', { name: 'Older' });
    expect(older.hasAttribute('aria-disabled')).toBe(false);
    await user.click(older);
    expect(within(nav).getByText('2 / 2')).toBeTruthy();
    expect(older.getAttribute('aria-disabled')).toBe('true');
    expect(within(nav).getByRole('button', { name: 'Newer' }).hasAttribute('aria-disabled')).toBe(false);
  });

  it('a meter reads its value as a percent', () => {
    render(<Meter pct={91.26} label="Disk used" />);
    const meter = screen.getByRole('meter', { name: 'Disk used' });
    expect(meter.getAttribute('aria-valuenow')).toBe('91.3');
    expect(meter.getAttribute('aria-valuetext')).toMatch(/^91(\.3)?%$/);
  });
});

describe('ScrollRegion', () => {
  it('is a region named by its label', () => {
    render(
      <ScrollRegion label="cluster.yml file" look={null}>
        text
      </ScrollRegion>,
    );
    expect(screen.getByRole('region', { name: 'cluster.yml file' }).textContent).toBe('text');
  });
});

describe('Dot', () => {
  it('says up or down in words a screen reader reads', () => {
    const { container, rerender } = render(<Dot ok />);
    expect(container.textContent).toBe(' up');
    rerender(<Dot ok={false} />);
    expect(container.textContent).toBe(' down');
  });
});

describe('Feed', () => {
  it('shows each event with who received it', () => {
    render(
      <Feed
        events={[{ at: Date.now() / 1000 - 30, kind: 'sent', title: 'Message to Heba', to: 'Heba', detail: 'Your login' }]}
      />,
    );
    const to = screen.getByText('Heba');
    expect(to.tagName).toBe('B');
    expect(to.parentElement?.textContent).toBe('Message to Heba → Heba');
    expect(screen.getByText('just now')).toBeTruthy();
    expect(screen.getByText('Sent')).toBeTruthy();
  });

  it('writes a failure as a word, not only in red', () => {
    render(<Feed events={[{ at: Date.now() / 1000, kind: 'sent', title: 'Message to Heba', ok: false }]} />);
    expect(screen.getByText('Failed')).toBeTruthy();
  });

  it('says so when there is nothing yet', () => {
    render(<Feed events={[]} empty="No pushes yet." />);
    expect(screen.getByText('No pushes yet.')).toBeTruthy();
  });
});

describe('Button', () => {
  it('names an icon-only button by its label', () => {
    render(<Button label="Refresh" icon="refresh" iconOnly />);
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeTruthy();
  });

  it('stays pending while its action runs', async () => {
    const user = userEvent.setup();
    let finish: () => void = () => undefined;
    let runs = 0;
    render(
      <Button
        label="Save"
        onClick={() => {
          runs++;
          return new Promise<void>((resolve) => {
            finish = resolve;
          });
        }}
      />,
    );
    const button = screen.getByRole('button', { name: 'Save' });
    await user.click(button);
    await user.click(button);
    expect(runs).toBe(1);
    expect(button.getAttribute('aria-busy')).toBe('true');
    await act(async () => {
      finish();
      await Promise.resolve();
    });
    expect(button.getAttribute('aria-busy')).toBeNull();
  });

  it('a busy button ignores presses', async () => {
    const user = userEvent.setup();
    let runs = 0;
    render(<Button label="Send" busy onClick={() => runs++} />);
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(runs).toBe(0);
  });

  it.each([
    ['a button', <Button key="b" label="Save" />],
    ['an in-app link', <LinkButton key="l" label="Jobs" to="/jobs" />],
    ['an outside link', <LinkButton key="o" label="Docs" to="https://example.com" />],
  ])('%s lets go of its press, and the press rehearsal, once it unmounts', (_, control) => {
    // each press rehearsal listens for the page being shown again until it's stopped
    const add = vi.spyOn(document, 'addEventListener');
    const remove = vi.spyOn(document, 'removeEventListener');
    const shown = (spy: typeof add) => spy.mock.calls.filter(([type]) => type === 'visibilitychange').map(([, fn]) => fn);
    const { unmount } = render(<MemoryRouter>{control}</MemoryRouter>);
    const listening = shown(add);
    unmount();
    const stopped = shown(remove);
    add.mockRestore();
    remove.mockRestore();
    expect(listening.length).toBeGreaterThan(0);
    expect(listening.filter((fn) => !stopped.includes(fn))).toEqual([]);
  });
});

describe('inputs', () => {
  it('a field names its text field', async () => {
    // the field links its label once the control mounts
    render(
      <Field label="Name">
        <TextInput value="" onChange={() => undefined} />
      </Field>,
    );
    await settle();
    expect(screen.getByRole('textbox', { name: 'Name' })).toBeTruthy();
  });

  it('a read-only text area stays read-only', () => {
    render(<TextArea value="secret" readOnly />);
    expect(screen.getByRole('textbox').hasAttribute('readonly')).toBe(true);
  });

  it('search reports typing and clears on Escape', async () => {
    const user = userEvent.setup();
    function Search() {
      const [q, setQ] = useState('');
      return <SearchInput label="Search secrets" value={q} onChange={setQ} />;
    }
    render(<Search />);
    const box = screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search secrets' });
    await user.type(box, 'scout');
    expect(box.value).toBe('scout');
    await user.keyboard('{Escape}');
    expect(box.value).toBe('');
  });
});

describe('Callout', () => {
  it.each(['warn', 'bad', 'info'] as const)('a %s callout says its message and offers its action', (tone) => {
    render(
      <Callout tone={tone} icon="alert" title="No AI account yet" action={<Button label="Sign in" small />}>
        Sign in to Claude or Codex.
      </Callout>,
    );
    expect(screen.getByText('No AI account yet')).toBeTruthy();
    expect(screen.getByText('Sign in to Claude or Codex.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy();
  });

  it('without a title its children are the message', () => {
    render(
      <Callout tone="warn" icon="key">
        <b>Leafy is not set up yet.</b> Its tokens are missing.
      </Callout>,
    );
    expect(screen.getByText('Leafy is not set up yet.').parentElement?.textContent).toBe(
      'Leafy is not set up yet. Its tokens are missing.',
    );
  });
});

describe('folding', () => {
  it('a disclosure can start open and takes a whole summary line as its label', () => {
    render(
      <Disclosure
        defaultOpen
        label={
          <span>
            You → Leafy <i>2:05 PM</i>
          </span>
        }
      >
        The full message
      </Disclosure>,
    );
    const trigger = screen.getByRole('button', { name: /You → Leafy/ });
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('The full message')).toBeTruthy();
  });

  it('a fold opens from its trigger, its panel sitting apart', async () => {
    const user = userEvent.setup();
    function Containers() {
      const [open, setOpen] = useState(false);
      return (
        <Fold open={open} onOpenChange={setOpen}>
          <div>
            <FoldTrigger>{open ? 'Fold' : 'Containers'}</FoldTrigger>
          </div>
          <FoldPanel>web · db</FoldPanel>
        </Fold>
      );
    }
    render(<Containers />);
    await user.click(screen.getByRole('button', { name: 'Containers' }));
    const trigger = screen.getByRole('button', { name: 'Fold' });
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('web · db')).toBeTruthy();
  });
});

describe('page and status pieces', () => {
  it('a stat with a destination is a link', () => {
    render(
      <MemoryRouter>
        <Tiles>
          <Stat label="Needs you" value="3" to="/approvals" tone="warn" />
          <Stat label="Agents" value="2" />
        </Tiles>
      </MemoryRouter>,
    );
    const link = screen.getByRole('link', { name: /Needs you/ });
    expect(link.getAttribute('href')).toBe('/approvals');
    expect(screen.queryByRole('link', { name: /Agents/ })).toBeNull();
  });

  it('a hero says its eyebrow over the one heading; a section can lead with a badge and be a landmark', () => {
    render(
      <>
        <Hero
          profile="scout"
          avatar={<Badge name="scout" />}
          eyebrow="Setup · scout"
          title="Set up scout"
          sub="Your own agent."
        />
        <Section named title="scout" lead={<Badge name="scout" size="xs" />} sub="2 stacks">
          cells
        </Section>
      </>,
    );
    expect(screen.getByRole('heading', { level: 1, name: 'Set up scout' })).toBeTruthy();
    expect(screen.getByText('Setup · scout')).toBeTruthy();
    expect(screen.getByRole('region', { name: 'scout' }).textContent).toContain('cells');
  });

  it('live motion is decoration only', () => {
    const { container } = render(
      <>
        <Row title="Deploying" live />
        <LiveLine top />
        <Blink />
        <PulseDot tone="ok" />
      </>,
    );
    const marks = container.querySelectorAll('[aria-hidden="true"]');
    expect(marks).toHaveLength(4);
    marks.forEach((m) => {
      expect(m.textContent).toBe('');
    });
  });

  it('a count shows its number; keys read as keys', () => {
    render(
      <>
        <Count n={7} />
        <Kbd>Ctrl K</Kbd>
      </>,
    );
    expect(screen.getByText('7')).toBeTruthy();
    expect(screen.getByText('Ctrl K').tagName).toBe('KBD');
  });

  it('faces show at most five, then how many more', () => {
    const people = ['Ali', 'Sara', 'Heba', 'Omar', 'Lina', 'Nour', 'Zaid'].map((name) => ({ name }));
    render(<Faces people={people} />);
    expect(screen.getByText('+2')).toBeTruthy();
    expect(screen.getByRole('button', { name: people.map((p) => p.name).join(', ') })).toBeTruthy();
  });
});
