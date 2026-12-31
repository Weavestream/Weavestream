/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { apiFetch } from '../../lib/api';
import { copyWithPromise } from '@weavestream/shared/browser';
import { ToastProvider } from '../ui';
import { PasswordRowActions } from './password-row-actions';

jest.mock('../../lib/api', () => ({ apiFetch: jest.fn() }));
jest.mock('@weavestream/shared/browser', () => ({
  copyToClipboard: jest.fn(async () => true),
  copyWithPromise: jest.fn(async (provider: () => Promise<string>) => {
    await provider();
    return true;
  }),
}));

function renderActions(hasTotp: boolean) {
  return render(
    <ToastProvider>
      <PasswordRowActions
        companyId="c1"
        passwordId="p1"
        username="admin"
        url="https://example.test"
        hasTotp={hasTotp}
        fixedSlots
        recessive
      />
    </ToastProvider>,
  );
}

it('keeps the existing copy icons in the same slots when OTP is absent', () => {
  const { container, rerender } = renderActions(false);
  const slots = container.querySelector('.row-actions')?.children;
  expect(slots).toHaveLength(4);
  expect(slots?.[0]).toBeEmptyDOMElement();
  expect(slots?.[1]).toContainElement(screen.getByRole('button', { name: 'Copy URL' }));
  expect(slots?.[2]).toContainElement(screen.getByRole('button', { name: 'Copy username' }));
  expect(slots?.[3]).toContainElement(screen.getByRole('button', { name: 'Copy password' }));

  rerender(
    <ToastProvider>
      <PasswordRowActions
        companyId="c1"
        passwordId="p1"
        username="admin"
        url="https://example.test"
        hasTotp
        fixedSlots
        recessive
      />
    </ToastProvider>,
  );
  expect(slots?.[0]).toContainElement(screen.getByRole('button', { name: 'Copy one-time code' }));
  expect(slots?.[1]).toContainElement(screen.getByRole('button', { name: 'Copy URL' }));
});

it('copies a one-time code directly from the actions column', async () => {
  (apiFetch as jest.Mock).mockResolvedValue({ ok: true, data: { code: '123456' } });
  renderActions(true);
  fireEvent.click(screen.getByRole('button', { name: 'Copy one-time code' }));
  await waitFor(() => {
    expect(apiFetch).toHaveBeenCalledWith('/companies/c1/passwords/p1/totp', { method: 'POST' });
    expect(copyWithPromise).toHaveBeenCalledTimes(1);
  });
});
