/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { UserActions } from './user-actions';
import type { UserDetail } from '../../../../../lib/server-api/admin';

const apiFetch = jest.fn();
const toast = { push: jest.fn() };

jest.mock('../../../../../lib/api', () => ({ apiFetch: (...a: unknown[]) => apiFetch(...a) }));
jest.mock('next/navigation', () => ({ useRouter: () => ({ refresh: jest.fn() }) }));
jest.mock('../../../../../lib/timezone-context', () => ({
  FormattedDateTime: ({ value }: { value: string }) => <span>{value}</span>,
}));
jest.mock('../../../../../components/ui', () => ({
  Btn: ({
    children,
    loading: _loading,
    kind: _kind,
    size: _size,
    icon: _icon,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & Record<string, unknown>) => (
    <button {...props}>{children}</button>
  ),
  Dialog: ({
    open,
    title,
    children,
    footer,
  }: {
    open: boolean;
    title: React.ReactNode;
    children: React.ReactNode;
    footer?: React.ReactNode;
  }) =>
    open ? (
      <div role="dialog">
        <h2>{title}</h2>
        {children}
        {footer}
      </div>
    ) : null,
  Field: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  Icon: new Proxy({}, { get: () => null }),
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
  Select: ({ children }: { children: React.ReactNode }) => <select>{children}</select>,
  Tag: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
  useToast: () => toast,
}));

const USER = {
  id: 'u-1',
  email: 'u@example.com',
  name: 'Una User',
  role: 'CLIENT_USER',
  globalAccess: null,
  platformCapabilities: [],
  isActive: true,
  mfaEnabled: false,
  mfaEnforcementCompletedAt: null,
  deactivatedAt: null,
  timezone: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  lastLoginAt: null,
  memberships: [],
} as unknown as UserDetail;

async function generateLink() {
  render(<UserActions user={USER} isSelf={false} />);
  fireEvent.click(screen.getByRole('button', { name: /Generate password reset link/ }));
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Generate link' }));
  });
}

describe('UserActions invite re-issue', () => {
  beforeEach(() => jest.clearAllMocks());

  it('stays silent when the step-up prompt is dismissed', async () => {
    apiFetch.mockResolvedValue({ ok: false, status: 403, data: null, stepUpCancelled: true });
    await generateLink();
    expect(apiFetch).toHaveBeenCalledWith('/users/u-1/invite', { method: 'POST' });
    expect(toast.push).not.toHaveBeenCalled();
  });

  it('still reports a real failure', async () => {
    apiFetch.mockResolvedValue({ ok: false, status: 403, data: null });
    await generateLink();
    expect(toast.push).toHaveBeenCalledWith('Could not generate setup link.', 'danger');
  });

  it('shows why the API refused', async () => {
    const detail = 'Cannot act on an account with more authority than your own';
    apiFetch.mockResolvedValue({
      ok: false,
      status: 403,
      data: null,
      problem: { status: 403, title: 'Forbidden', detail },
    });
    await generateLink();
    expect(toast.push).toHaveBeenCalledWith(detail, 'danger');
  });
});
