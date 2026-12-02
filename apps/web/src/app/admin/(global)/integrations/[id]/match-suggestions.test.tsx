/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { CompanyMatchSuggestionDto } from '@weavestream/shared';
import { ToastProvider } from '../../../../../components/ui';
import { apiFetch } from '../../../../../lib/api';
import { MatchSuggestions } from './match-suggestions';

jest.mock('../../../../../lib/api', () => ({ apiFetch: jest.fn() }));
jest.mock('next/navigation', () => ({ useRouter: () => ({ refresh: jest.fn() }) }));
const fetchMock = apiFetch as jest.MockedFunction<typeof apiFetch>;
const changed = jest.fn();

const company = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const suggestion = (org: string, name: string, n: number, over: Partial<CompanyMatchSuggestionDto> = {}): CompanyMatchSuggestionDto => ({
  externalOrgId: org, externalOrgName: name, companyId: company(n), companyName: `Company ${n}`,
  tier: 'name', reason: 'Name matches', ambiguous: false, ...over,
});

const SUGGESTIONS = [
  suggestion('1', 'Example One', 1),
  suggestion('2', 'Example Two', 2, { ambiguous: true, reason: 'Top-level name matches' }),
  suggestion('2', 'Example Two', 3, { ambiguous: true, reason: 'Top-level name matches' }),
  suggestion('4', 'Example Four', 4, { tier: 'domain', reason: 'Email domain four.example.com' }),
];

function setup(unmatched = [{ externalOrgId: '8', name: 'Example Eight' }, { externalOrgId: '9', name: 'Example Nine' }]) {
  fetchMock.mockImplementation(async (path, init) => init?.method === 'POST'
    ? { ok: true, status: 200, data: { created: 1, createdOrgIds: ['4'], skipped: [{ externalOrgId: '1', reason: 'Already mapped.' }] } } as never
    : { ok: true, status: 200, data: { suggestions: SUGGESTIONS, unmatched, domainTier: true } } as never);
  return render(<ToastProvider><MatchSuggestions integrationId="i1" driverLabel="HaloPSA" canCreateCompanies changedAction={changed} /></ToastProvider>);
}
const posts = () => fetchMock.mock.calls
  .filter(([, init]) => init?.method === 'POST')
  .map(([path, init]) => ({ path, body: JSON.parse(String(init?.body)) as unknown }));

describe('MatchSuggestions', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    changed.mockReset();
  });

  it('saves nothing until a button is pressed', async () => {
    setup();
    await screen.findByText('Accept all exact (1)');
    expect(posts()).toEqual([]);
  });

  it('accepts only one-to-one own-name matches as exact', async () => {
    setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Accept all exact (1)' }));
    await waitFor(() => expect(changed).toHaveBeenCalled());
    expect(posts()).toEqual([{ path: '/admin/integrations/i1/mappings/bulk', body: { mappings: [{ externalOrgId: '1', companyId: company(1), exclusive: true }] } }]);
    expect(await screen.findByText(/Example One \(Already mapped\.\)/)).toBeInTheDocument();
  });

  it('keeps one company per organization when reviewing', async () => {
    setup();
    const boxes = await screen.findAllByRole('checkbox', { name: 'Example Two' });
    fireEvent.click(boxes[0]!);
    fireEvent.click(boxes[1]!);
    expect(boxes[0]).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Accept selected (1)' }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    const { mappings } = posts()[0]!.body as { mappings: Array<{ externalOrgId: string; companyId: string }> };
    expect(mappings).toHaveLength(1);
    expect(mappings[0]!.externalOrgId).toBe('2');
  });

  it('creates companies only after the operator confirms', async () => {
    setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Select all' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create companies (2)' }));
    const dialog = await screen.findByRole('dialog');
    expect(posts()).toEqual([]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(posts()).toEqual([]);

    fireEvent.click(screen.getByRole('button', { name: 'Create companies (2)' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Create and map' }));
    await waitFor(() => expect(posts()).toEqual([
      { path: '/admin/integrations/i1/companies-from-source', body: { externalOrgIds: ['8', '9'], confirm: true } },
    ]));
  });

  it('sends companies in batches of 25', async () => {
    setup(Array.from({ length: 214 }, (_, i) => ({ externalOrgId: `x${i}`, name: `Example ${i}` })));
    fireEvent.click(await screen.findByRole('button', { name: 'Select all' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create companies (214)' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Create and map' }));
    await waitFor(() => expect(posts().map((p) => (p.body as { externalOrgIds: string[] }).externalOrgIds.length)).toEqual([...Array<number>(8).fill(25), 14]));
  });

  it('keeps what was not created selected, and names each with its reason, when a later batch fails', async () => {
    setup(Array.from({ length: 30 }, (_, i) => ({ externalOrgId: `x${i}`, name: `Example ${i}` })));
    fireEvent.click(await screen.findByRole('button', { name: 'Select all' }));
    const read = fetchMock.getMockImplementation()!;
    let post = 0;
    fetchMock.mockImplementation(async (path, init) => {
      if (init?.method !== 'POST') return read(path, init);
      post += 1;
      if (post === 2) return { ok: false, status: 429, data: null, problem: { detail: 'HaloPSA is rate limiting requests.' } } as never;
      const ids = (JSON.parse(String(init.body)) as { externalOrgIds: string[] }).externalOrgIds;
      return { ok: true, status: 200, data: { created: 24, createdOrgIds: ids.slice(1), skipped: [{ externalOrgId: 'x0', reason: 'It could not be created.' }] } } as never;
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create companies (30)' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Create and map' }));
    expect(await screen.findByText(/Example 0 \(It could not be created\.\).*Example 25 \(HaloPSA is rate limiting requests\.\)/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create companies (6)' })).toBeInTheDocument();
    expect(changed).toHaveBeenCalled();
  });

  it('keeps the selection and reports the reason when the request fails', async () => {
    setup();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Example Four' }));
    fetchMock.mockResolvedValue({ ok: false, status: 403, data: null, problem: { detail: 'Not permitted.' } } as never);
    fireEvent.click(screen.getByRole('button', { name: 'Accept selected (1)' }));
    expect(await screen.findByText('Not permitted.')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Example Four' })).toBeChecked();
    expect(changed).not.toHaveBeenCalled();
  });

  it('says so when Weavestream itself is throttling, and offers another try', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 429, data: null, problem: { status: 429, detail: 'ThrottlerException: Too Many Requests' } } as never);
    render(<ToastProvider><MatchSuggestions integrationId="i1" driverLabel="HaloPSA" canCreateCompanies changedAction={changed} /></ToastProvider>);
    expect(await screen.findByText('Too many requests. Wait a minute, then try again.')).toBeInTheDocument();
    fetchMock.mockResolvedValue({ ok: true, status: 200, data: { suggestions: SUGGESTIONS, unmatched: [], domainTier: true } } as never);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Accept all exact (1)')).toBeInTheDocument();
  });

  it('lists unmatched organizations without the create controls when the user cannot manage companies', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, data: { suggestions: SUGGESTIONS, unmatched: [{ externalOrgId: '8', name: 'Example Eight' }], domainTier: true } } as never);
    render(<ToastProvider><MatchSuggestions integrationId="i1" driverLabel="HaloPSA" canCreateCompanies={false} changedAction={changed} /></ToastProvider>);
    expect(await screen.findByText('Example Eight')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Create companies/ })).toBeNull();
    expect(screen.queryByRole('checkbox', { name: 'Example Eight' })).toBeNull();
  });

  it('shows a network failure instead of reading for ever, and keeps what a batch before it saved', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    render(<ToastProvider><MatchSuggestions integrationId="i1" driverLabel="HaloPSA" canCreateCompanies changedAction={changed} /></ToastProvider>);
    expect(await screen.findByText(/Could not reach Weavestream/)).toBeInTheDocument();

    setup(Array.from({ length: 30 }, (_, i) => ({ externalOrgId: `x${i}`, name: `Example ${i}` })));
    const selectAll = await screen.findAllByRole('button', { name: 'Select all' });
    fireEvent.click(selectAll[selectAll.length - 1]!);
    const read = fetchMock.getMockImplementation()!;
    let post = 0;
    fetchMock.mockImplementation(async (path, init) => {
      if (init?.method !== 'POST') return read(path, init);
      post += 1;
      if (post === 2) throw new TypeError('Failed to fetch');
      const ids = (JSON.parse(String(init.body)) as { externalOrgIds: string[] }).externalOrgIds;
      return { ok: true, status: 200, data: { created: ids.length, createdOrgIds: ids, skipped: [] } } as never;
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create companies (30)' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Create and map' }));
    expect(await screen.findByRole('button', { name: 'Create companies (5)' })).toBeEnabled();
    expect(changed).toHaveBeenCalled();
  });

  it('shows the reason when suggestions cannot be read', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 502, data: null, problem: { detail: 'Could not reach the source.' } } as never);
    render(<ToastProvider><MatchSuggestions integrationId="i1" driverLabel="HaloPSA" canCreateCompanies changedAction={changed} /></ToastProvider>);
    expect(await screen.findByText('Could not reach the source.')).toBeInTheDocument();
  });
});
