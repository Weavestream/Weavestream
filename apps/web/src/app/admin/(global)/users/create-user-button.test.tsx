/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { CreateUserButton } from './create-user-button';

const apiFetch = jest.fn();

jest.mock('../../../../lib/api', () => ({ apiFetch: (...a: unknown[]) => apiFetch(...a) }));
jest.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: jest.fn(), push: jest.fn() }),
}));
jest.mock('../../../../lib/timezone-context', () => ({
  FormattedDateTime: ({ value }: { value: string }) => <span>{value}</span>,
}));
jest.mock('../../../../lib/term-context', () => ({
  useTerm: () => ({ one: 'company', many: 'companies' }),
}));
jest.mock('../../../../components/ui', () => {
  const actual = jest.requireActual<typeof import('../../../../components/ui')>(
    '../../../../components/ui',
  );
  return {
    ...actual,
    useToast: () => ({ push: jest.fn() }),
    CompanyPicker: () => <div>company picker</div>,
  };
});

const COMPANY = { id: 'co-1', name: 'Acme Corp', slug: 'acme-corp', archivedAt: null };
const CREATED = {
  user: { id: 'u-1', email: 'n@example.com', name: 'N', role: 'CLIENT_USER' },
  setupUrl: 'https://weavestream.example/setup/FAKE',
  expiresAt: '2026-01-01T00:00:00.000Z',
  membership: null,
};

function openForm(props: React.ComponentProps<typeof CreateUserButton>) {
  render(<CreateUserButton {...props} />);
  fireEvent.click(screen.getByRole('button', { name: /New user/ }));
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'n@example.com' } });
  fireEvent.change(screen.getByLabelText('Full name'), { target: { value: 'N' } });
}

const submitButton = () => screen.getByRole('button', { name: /Create & generate link/ });

async function submit() {
  await act(async () => {
    fireEvent.click(submitButton());
  });
}

const sentBody = () =>
  JSON.parse((apiFetch.mock.calls[0]![1] as { body: string }).body) as Record<string, unknown>;

beforeEach(() => {
  jest.clearAllMocks();
  apiFetch.mockResolvedValue({ ok: true, status: 201, data: CREATED });
});

describe('CreateUserButton', () => {
  it('sends the membership for a viewer who can manage memberships', async () => {
    openForm({ canAttach: true, defaultCompany: COMPANY });
    expect(screen.getByText(/Attach to this company/)).toBeInTheDocument();
    await submit();
    expect(sentBody()).toMatchObject({ membership: { companyId: 'co-1', role: 'READONLY' } });
  });

  it('offers no membership, and is not blocked by one, without that capability', async () => {
    openForm({ canAttach: false });
    // Re-selecting this role opens the panel for a viewer who has it.
    fireEvent.change(screen.getByLabelText('Global role'), { target: { value: 'CLIENT_USER' } });
    fireEvent.change(screen.getByLabelText('Global role'), { target: { value: 'CONTRACTOR' } });
    expect(screen.queryByText(/Attach to/)).not.toBeInTheDocument();
    expect(submitButton()).toBeEnabled();
    await submit();
    expect(sentBody()).not.toHaveProperty('membership');
  });

  it('never sends a pre-filled company without that capability', async () => {
    openForm({ canAttach: false, defaultCompany: COMPANY });
    await submit();
    expect(sentBody()).not.toHaveProperty('membership');
  });

  it('shows a refusal in the form, with the reason', async () => {
    apiFetch.mockResolvedValue({
      ok: false,
      status: 403,
      data: null,
      problem: { status: 403, title: 'Forbidden', detail: 'Cannot grant global access above your own' },
    });
    openForm({ canAttach: true });
    await submit();
    expect(screen.getByRole('alert')).toHaveTextContent('Cannot grant global access above your own');
  });

  it('shows no error when the step-up prompt is dismissed', async () => {
    apiFetch.mockResolvedValue({ ok: false, status: 403, data: null, stepUpCancelled: true });
    openForm({ canAttach: true });
    await submit();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(submitButton()).toBeEnabled();
  });
});
