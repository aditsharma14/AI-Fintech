// Shared UI building blocks: accessible fields, responsive table/cards, focus-managing dialog, consistent states.
import { afterEach, describe, it, expect, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import {
  Dialog,
  EmptyState,
  ErrorState,
  Field,
  Loading,
  ResponsiveTable,
} from '../src/components/ui.jsx';

describe('Field', () => {
  it('ties the label, the hint and the error to the control', () => {
    render(
      <Field label="Amount" hint="In rupees" error="Enter a valid amount">
        {(p) => <input {...p} />}
      </Field>,
    );
    const input = screen.getByLabelText('Amount');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    const described = input.getAttribute('aria-describedby') ?? '';
    const texts = described.split(' ').map((id) => document.getElementById(id)?.textContent);
    expect(texts).toEqual(expect.arrayContaining(['In rupees', 'Enter a valid amount']));
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a valid amount');
  });

  it('has no aria-invalid and no alert when there is no error', () => {
    render(<Field label="Name">{(p) => <input {...p} />}</Field>);
    expect(screen.getByLabelText('Name')).not.toHaveAttribute('aria-invalid');
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('ResponsiveTable', () => {
  const columns = [
    { key: 'id', header: 'Payment' },
    { key: 'amount', header: 'Amount', render: (r) => `₹${r.amount}` },
  ];
  const rows = [
    { id: 'a1', amount: 10 },
    { id: 'b2', amount: 20 },
  ];
  const stubViewport = (narrow) =>
    vi.stubGlobal('matchMedia', () => ({
      matches: narrow,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
  afterEach(() => vi.unstubAllGlobals());

  it('on a wide screen renders a real, captioned table', () => {
    stubViewport(false);
    render(
      <ResponsiveTable caption="Payments" columns={columns} rows={rows} rowKey={(r) => r.id} />,
    );
    const table = screen.getByRole('table', { name: 'Payments' });
    expect(within(table).getAllByRole('row')).toHaveLength(3); // header + 2
    expect(screen.queryByRole('list')).toBeNull();
  });

  it('on a narrow screen renders one labelled card per row instead of a sideways-scrolling table', () => {
    stubViewport(true);
    render(
      <ResponsiveTable caption="Payments" columns={columns} rows={rows} rowKey={(r) => r.id} />,
    );
    expect(screen.queryByRole('table')).toBeNull();
    const items = within(screen.getByRole('list', { name: 'Payments' })).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent('Payment');
    expect(items[0]).toHaveTextContent('a1');
    expect(items[1]).toHaveTextContent('₹20');
  });
});

describe('states', () => {
  it('Loading is a polite status; EmptyState explains; ErrorState is an alert with a working retry', async () => {
    const retry = vi.fn();
    render(
      <>
        <Loading label="Loading payments" />
        <EmptyState title="No payments yet" hint="Create one from an order." />
        <ErrorState error={new Error('boom')} onRetry={retry} />
      </>,
    );
    expect(screen.getByRole('status')).toHaveTextContent('Loading payments');
    expect(screen.getByText('No payments yet')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('boom');
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(retry).toHaveBeenCalledOnce();
  });
});

function DialogHarness() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button onClick={() => setOpen(true)}>Open</button>
      <Dialog open={open} title="Confirm" onClose={() => setOpen(false)}>
        <button>First</button>
        <button>Last</button>
      </Dialog>
    </>
  );
}

describe('Dialog', () => {
  it('is a modal dialog named by its title, moves focus in, traps Tab, closes on Escape and returns focus', async () => {
    const user = userEvent.setup();
    render(<DialogHarness />);
    const opener = screen.getByRole('button', { name: 'Open' });
    await user.click(opener);
    const dialog = screen.getByRole('dialog', { name: 'Confirm' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toContainElement(document.activeElement);
    // Tab past the last control wraps to the first; Shift+Tab from the first wraps to the last.
    screen.getByRole('button', { name: 'Last' }).focus();
    await user.tab();
    expect(dialog).toContainElement(document.activeElement);
    expect(document.activeElement).not.toBe(opener);
    await user.tab({ shift: true });
    expect(dialog).toContainElement(document.activeElement);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(opener).toHaveFocus();
  });

  it('renders nothing while closed', () => {
    render(
      <Dialog open={false} title="x" onClose={() => {}}>
        hi
      </Dialog>,
    );
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
