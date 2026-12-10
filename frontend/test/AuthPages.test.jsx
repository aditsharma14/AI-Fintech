// Login and register forms: validation messages, submit, error and the link between them.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { LoginPage, RegisterPage } from '../src/pages/AuthPages.jsx';

const auth = { login: vi.fn(), register: vi.fn() };
vi.mock('../src/auth/AuthContext.jsx', () => ({ useAuth: () => auth }));

function mount(element) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/start']}>
        <Routes>
          <Route path="/start" element={element} />
          <Route path="/payments" element={<p>payments home</p>} />
          <Route path="/register" element={<p>register page</p>} />
          <Route path="/login" element={<p>login page</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  auth.login = vi.fn();
  auth.register = vi.fn();
});

describe('LoginPage', () => {
  it('rejects a bad email and a short password before calling the API', async () => {
    mount(<LoginPage />);
    await userEvent.type(screen.getByLabelText('Email'), 'a@b');
    await userEvent.type(screen.getByLabelText('Password'), 'short');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText('Enter a valid email')).toBeInTheDocument();
    expect(screen.getByText('At least 8 characters')).toBeInTheDocument();
    expect(auth.login).not.toHaveBeenCalled();
  });

  it('signs in and goes to the payments page', async () => {
    auth.login.mockResolvedValue({});
    mount(<LoginPage />);
    await userEvent.type(screen.getByLabelText('Email'), 'o@x.co');
    await userEvent.type(screen.getByLabelText('Password'), 'long-enough-pw');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText('payments home')).toBeInTheDocument();
    expect(auth.login.mock.calls[0][0]).toEqual({ email: 'o@x.co', password: 'long-enough-pw' });
  });

  it('shows the server error and stays on the page', async () => {
    auth.login.mockRejectedValue(new Error('Invalid email or password'));
    mount(<LoginPage />);
    await userEvent.type(screen.getByLabelText('Email'), 'o@x.co');
    await userEvent.type(screen.getByLabelText('Password'), 'long-enough-pw');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Invalid email or password');
  });

  it('links to registration', async () => {
    mount(<LoginPage />);
    await userEvent.click(screen.getByRole('link', { name: 'Register' }));
    expect(await screen.findByText('register page')).toBeInTheDocument();
  });
});

describe('RegisterPage', () => {
  it('requires a business name', async () => {
    mount(<RegisterPage />);
    await userEvent.type(screen.getByLabelText('Email'), 'o@x.co');
    await userEvent.type(screen.getByLabelText('Password'), 'long-enough-pw');
    await userEvent.click(screen.getByRole('button', { name: 'Create account' }));
    expect(await screen.findByText('Required')).toBeInTheDocument();
    expect(auth.register).not.toHaveBeenCalled();
  });

  it('creates the account and links back to sign in', async () => {
    auth.register.mockResolvedValue({});
    mount(<RegisterPage />);
    await userEvent.type(screen.getByLabelText('Business name'), 'Acme');
    await userEvent.type(screen.getByLabelText('Email'), 'o@x.co');
    await userEvent.type(screen.getByLabelText('Password'), 'long-enough-pw');
    await userEvent.click(screen.getByRole('button', { name: 'Create account' }));
    await waitFor(() => expect(auth.register).toHaveBeenCalled());
    expect(await screen.findByText('payments home')).toBeInTheDocument();
  });

  it('links to sign in', async () => {
    mount(<RegisterPage />);
    await userEvent.click(screen.getByRole('link', { name: 'Sign in' }));
    expect(await screen.findByText('login page')).toBeInTheDocument();
  });
});
