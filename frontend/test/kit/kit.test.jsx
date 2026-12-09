// Component kit (F1): each component's behaviour, not its classes: accessibility attributes, states and keyboard handling.
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import {
  Badge,
  Button,
  Dialog,
  Drawer,
  EmptyState,
  Input,
  Select,
  Skeleton,
  Table,
  Textarea,
  ThemeToggle,
  ToastProvider,
  useToast,
} from '../../src/components/kit/index.js';

describe('Button', () => {
  it('is a type=button by default and fires onClick', async () => {
    const onClick = vi.fn();
    render(<Button onClick={onClick}>Save</Button>);
    const b = screen.getByRole('button', { name: 'Save' });
    expect(b).toHaveAttribute('type', 'button');
    await userEvent.click(b);
    expect(onClick).toHaveBeenCalledOnce();
  });
  it('loading disables it, marks it busy and does not fire', async () => {
    const onClick = vi.fn();
    render(
      <Button loading onClick={onClick}>
        Save
      </Button>,
    );
    const b = screen.getByRole('button', { name: 'Save' });
    expect(b).toBeDisabled();
    expect(b).toHaveAttribute('aria-busy', 'true');
    await userEvent.click(b);
    expect(onClick).not.toHaveBeenCalled();
  });
  it('submits a form when type=submit', async () => {
    const onSubmit = vi.fn((e) => e.preventDefault());
    render(
      <form onSubmit={onSubmit}>
        <Button type="submit">Go</Button>
      </form>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Go' }));
    expect(onSubmit).toHaveBeenCalledOnce();
  });
});

describe('Input, Select, Textarea', () => {
  it('expose the invalid state to assistive tech and accept input', async () => {
    render(
      <>
        <Input aria-label="a" invalid />
        <Select aria-label="b" invalid>
          <option>x</option>
        </Select>
        <Textarea aria-label="c" />
      </>,
    );
    expect(screen.getByLabelText('a')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByLabelText('b')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByLabelText('c')).not.toHaveAttribute('aria-invalid');
    await userEvent.type(screen.getByLabelText('c'), 'hello');
    expect(screen.getByLabelText('c')).toHaveValue('hello');
  });
  it('Select changes value', async () => {
    render(
      <Select aria-label="s" defaultValue="a">
        <option value="a">A</option>
        <option value="b">B</option>
      </Select>,
    );
    await userEvent.selectOptions(screen.getByLabelText('s'), 'b');
    expect(screen.getByLabelText('s')).toHaveValue('b');
  });
});

describe('Badge', () => {
  it('always shows the status word and maps statuses to a tone', () => {
    const { rerender } = render(<Badge value="captured" />);
    expect(screen.getByText('captured').className).toContain('text-ok');
    rerender(<Badge value="dead" />);
    expect(screen.getByText('dead').className).toContain('text-danger');
    rerender(<Badge value="whatever" />);
    expect(screen.getByText('whatever').className).toContain('text-muted');
    rerender(<Badge tone="warn">careful</Badge>);
    expect(screen.getByText('careful').className).toContain('text-warn');
  });
});

function Host({ Kind }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button onClick={() => setOpen(true)}>Open</button>
      <Kind open={open} title="Details" onClose={() => setOpen(false)}>
        <button>First</button>
        <button>Last</button>
      </Kind>
    </>
  );
}
describe.each([
  ['Dialog', Dialog],
  ['Drawer', Drawer],
])('%s', (_n, Kind) => {
  it('is named by its title, focuses inside, traps Tab, closes on Escape and restores focus', async () => {
    render(<Host Kind={Kind} />);
    const opener = screen.getByRole('button', { name: 'Open' });
    await userEvent.click(opener);
    expect(screen.getByRole('dialog', { name: 'Details' })).toHaveAttribute('aria-modal', 'true');
    expect(screen.getByRole('button', { name: 'First' })).toHaveFocus();
    await userEvent.tab();
    await userEvent.tab();
    expect(screen.getByRole('button', { name: 'First' })).toHaveFocus(); // wrapped
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(opener).toHaveFocus();
  });
  it('closes when the backdrop is clicked but not when the panel is', async () => {
    render(<Host Kind={Kind} />);
    await userEvent.click(screen.getByRole('button', { name: 'Open' }));
    await userEvent.click(screen.getByRole('dialog'));
    expect(screen.getByRole('dialog')).toBeTruthy();
    await userEvent.click(screen.getByRole('dialog').parentElement);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('Table', () => {
  const columns = [
    { key: 'id', header: 'Id' },
    { key: 'n', header: 'Count' },
  ];
  const rows = [
    { id: 'a', n: 1 },
    { id: 'b', n: 2 },
  ];
  afterEach(() => vi.unstubAllGlobals());
  it('renders a captioned table on wide screens', () => {
    render(<Table caption="Things" columns={columns} rows={rows} rowKey={(r) => r.id} />);
    expect(screen.getByRole('table', { name: 'Things' })).toBeTruthy();
    expect(screen.getAllByRole('row')).toHaveLength(3);
  });
  it('renders one labelled card per row on narrow screens', () => {
    vi.stubGlobal('matchMedia', () => ({
      matches: true,
      addEventListener() {},
      removeEventListener() {},
    }));
    render(<Table caption="Things" columns={columns} rows={rows} rowKey={(r) => r.id} />);
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    expect(screen.getAllByText('Count')).toHaveLength(2);
  });
});

describe('Toast', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  function Pusher({ tone }) {
    const { push } = useToast();
    return <button onClick={() => push({ title: 'Saved', tone, ms: 1000 })}>Push</button>;
  }
  it('announces, then dismisses itself after its time', () => {
    render(
      <ToastProvider>
        <Pusher tone="ok" />
      </ToastProvider>,
    );
    act(() => screen.getByRole('button', { name: 'Push' }).click());
    expect(screen.getByRole('status')).toHaveTextContent('Saved');
    act(() => vi.advanceTimersByTime(1001));
    expect(screen.queryByText('Saved')).toBeNull();
  });
  it('uses role=alert for errors and can be dismissed by hand', () => {
    render(
      <ToastProvider>
        <Pusher tone="danger" />
      </ToastProvider>,
    );
    act(() => screen.getByRole('button', { name: 'Push' }).click());
    expect(screen.getByRole('alert')).toHaveTextContent('Saved');
    act(() => screen.getByRole('button', { name: 'Dismiss' }).click());
    expect(screen.queryByText('Saved')).toBeNull();
  });
});

describe('Skeleton and EmptyState', () => {
  it('Skeleton is one status with a label and hides its blocks', () => {
    const { container } = render(<Skeleton lines={4} label="Loading payments" />);
    expect(screen.getByRole('status')).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByText('Loading payments')).toBeTruthy();
    expect(container.querySelectorAll('[aria-hidden="true"]')).toHaveLength(4);
  });
  it('EmptyState shows title, hint and action', () => {
    render(<EmptyState title="Nothing yet" hint="Create one" action={<button>Create</button>} />);
    expect(screen.getByText('Nothing yet')).toBeTruthy();
    expect(screen.getByText('Create one')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Create' })).toBeTruthy();
  });
});

describe('ThemeToggle', () => {
  afterEach(() => {
    localStorage.clear();
    document.documentElement.removeAttribute('data-theme');
  });
  it('cycles system, light, dark, sets data-theme and remembers the choice', async () => {
    render(<ThemeToggle />);
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: /Theme: system/ }));
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    await userEvent.click(screen.getByRole('button', { name: /Theme: light/ }));
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(localStorage.getItem('aegis-theme')).toBe('dark');
    await userEvent.click(screen.getByRole('button', { name: /Theme: dark/ }));
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false);
  });
  it('starts from the stored choice', () => {
    localStorage.setItem('aegis-theme', 'dark');
    render(<ThemeToggle />);
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
  });
});
