// Copilot page: asks the API, shows each sentence with its citations, and says plainly when it does not know.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CopilotPage } from '../src/pages/CopilotPage.jsx';

const reply = (data, status = 200) => ({
  ok: status < 400,
  status,
  json: async () =>
    status < 400
      ? { success: true, data, error: null, meta: {} }
      : { success: false, data: null, error: data, meta: {} },
});
const renderPage = () =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { mutations: { retry: false } } })}
    >
      <CopilotPage />
    </QueryClientProvider>,
  );

describe('CopilotPage', () => {
  /** @type {import('vitest').Mock} */
  let fetchMock;
  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  it('shows the answer sentence by sentence with citation ids', async () => {
    fetchMock.mockResolvedValue(
      reply({
        answerable: true,
        answer: 'x',
        retrieved: ['runbook#stuck-refunds'],
        dropped: 0,
        sentences: [{ text: 'Check the refund resolver.', cites: ['runbook#stuck-refunds'] }],
      }),
    );
    renderPage();
    await userEvent.type(screen.getByLabelText('Question'), 'why is a refund stuck?');
    await userEvent.click(screen.getByRole('button', { name: 'Ask' }));
    expect(await screen.findByText('Check the refund resolver.')).toBeTruthy();
    expect(screen.getByText('runbook#stuck-refunds')).toBeTruthy();
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body).toEqual({ question: 'why is a refund stuck?' });
  });

  it("says I don't know instead of inventing", async () => {
    fetchMock.mockResolvedValue(
      reply({
        answerable: false,
        answer: "I don't know: nope",
        sentences: [],
        retrieved: [],
        dropped: 0,
      }),
    );
    renderPage();
    await userEvent.type(screen.getByLabelText('Question'), 'who is on call?');
    await userEvent.click(screen.getByRole('button', { name: 'Ask' }));
    expect(await screen.findByText(/I don't know/)).toBeTruthy();
  });

  it('shows an error when the assistant is unavailable', async () => {
    fetchMock.mockResolvedValue(
      reply(
        { code: 'COPILOT_UNAVAILABLE', message: 'The assistant is unavailable right now' },
        503,
      ),
    );
    renderPage();
    await userEvent.type(screen.getByLabelText('Question'), 'why is a refund stuck?');
    await userEvent.click(screen.getByRole('button', { name: 'Ask' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
  });
});
