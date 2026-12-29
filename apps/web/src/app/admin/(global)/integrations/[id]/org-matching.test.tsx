/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { CompanyMatchSuggestionDto, IntegrationCompanyMappingDto } from '@weavestream/shared';
import { ToastProvider } from '../../../../../components/ui';
import { apiFetch } from '../../../../../lib/api';
import { OrgMatching } from './org-matching';

jest.mock('../../../../../lib/api', () => ({ apiFetch: jest.fn() }));
jest.mock('next/navigation', () => ({ useRouter: () => ({ refresh: jest.fn() }) }));
// A stand-in company picker: the real one searches over the API.
jest.mock('../../../../../components/ui/company-picker', () => ({
  CompanyPicker: ({ onChange }: { onChange: (value: { id: string; name: string }) => void }) => (
    <button type="button" onClick={() => onChange({ id: '00000000-0000-4000-8000-000000000003', name: 'Company 3' })}>
      Choose company
    </button>
  ),
}));
jest.mock('../../../../../lib/timezone-context', () => ({ FormattedDateTime: ({ value }: { value: string }) => <span>{value}</span> }));

const fetchMock = apiFetch as jest.MockedFunction<typeof apiFetch>;
const changed = jest.fn();

const company = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const suggestion = (org: string, name: string, n: number, over: Partial<CompanyMatchSuggestionDto> = {}): CompanyMatchSuggestionDto => ({
  externalOrgId: org, externalOrgName: name, companyId: company(n), companyName: `Company ${n}`,
  tier: 'name', reason: 'Name matches', ambiguous: false, ...over,
});
const mapping = (id: string, externalOrgId: string, externalOrgName: string, companyName = 'Company 1', enabled = true) =>
  ({
    id, integrationId: 'i1', companyId: company(1), companyName, externalOrgId, externalOrgName, enabled,
    profileFillEnabled: false, filter: {}, createdAt: '2026-07-14T00:00:00.000Z', updatedAt: '2026-07-14T00:00:00.000Z',
  }) as IntegrationCompanyMappingDto;

const SUGGESTIONS = [
  suggestion('1', 'Example One', 1),
  suggestion('2', 'Example Two', 2, { ambiguous: true, reason: 'Top-level name matches' }),
  suggestion('2', 'Example Two', 3, { ambiguous: true, reason: 'Top-level name matches' }),
  suggestion('4', 'Example Four', 4, { tier: 'domain', reason: 'Email domain four.example.com' }),
];
const UNMATCHED = [{ externalOrgId: '8', name: 'Example Eight' }, { externalOrgId: '9', name: 'Example Nine' }];

const ok = (data: unknown) => ({ ok: true, status: 200, data }) as never;
const readResponse = (suggestions: CompanyMatchSuggestionDto[] = SUGGESTIONS, unmatched = UNMATCHED, domainTier = true) =>
  ok({ suggestions, unmatched, domainTier });
/** Echoes the organizations the request asked for, as saved. */
const echoPost = (_path: string, init?: RequestInit) => {
  const body = JSON.parse(String(init?.body)) as { mappings?: Array<{ externalOrgId: string }>; externalOrgIds?: string[] };
  const ids = body.mappings ? body.mappings.map((m) => m.externalOrgId) : (body.externalOrgIds ?? []);
  return ok({ created: ids.length, createdOrgIds: ids, skipped: [] });
};

function setup(
  { suggestions = SUGGESTIONS, unmatched = UNMATCHED, mappings = [mapping('m1', '7', 'Example Seven')], canCreate = true, ready = true, domainTier = true } = {},
) {
  fetchMock.mockImplementation(async (_path, init) => (init?.method === 'POST' ? echoPost(_path, init) : readResponse(suggestions, unmatched, domainTier)) as never);
  return render(
    <ToastProvider>
      <OrgMatching
        integration={{ id: 'i1', name: 'HaloPSA' } as never}
        mappings={mappings}
        driver={{ key: 'halopsa', label: 'HaloPSA', capabilities: { matchSuggestions: true } } as never}
        canManageCompanies={canCreate}
        ready={ready}
        changedAction={changed}
      />
    </ToastProvider>,
  );
}
const calls = (method: string) => fetchMock.mock.calls
  .filter(([, init]) => (init?.method ?? 'GET') === method)
  .map(([path, init]) => ({ path, body: init?.body ? (JSON.parse(String(init.body)) as unknown) : undefined }));
const posts = () => calls('POST');
const reads = () => calls('GET').filter((c) => String(c.path).endsWith('/mapping-suggestions'));
const table = () => screen.getByRole('table');
const orgNames = (root: HTMLElement) =>
  within(root).getAllByRole('checkbox').slice(1).map((box) => box.closest('label')?.textContent);
const rowFor = (name: string) => within(table()).getAllByRole('row').find((r) => r.textContent?.includes(name)) as HTMLElement;
const rowCount = (name: string) => within(table()).getAllByRole('row').filter((r) => r.textContent?.includes(name)).length;
/** The name appears twice in a row (a hidden checkbox label and the cell), so presence is checked on the rows. */
const hasOrg = (name: string) => rowCount(name) > 0;

describe('OrgMatching', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    changed.mockReset();
    jest.restoreAllMocks();
  });

  it('shows both tabs with counts, and reads the suggestions once', async () => {
    setup();
    expect(await screen.findByRole('tab', { name: 'Unmatched (5)' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Matched (1)' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Matched (1)' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Unmatched (5)' }));
    expect(reads()).toHaveLength(1);
  });

  it('saves nothing until a button or menu item is pressed', async () => {
    setup();
    await screen.findByRole('button', { name: 'Accept all exact (1)' });
    expect(posts()).toEqual([]);
  });

  it('accepts only one-to-one own-name matches as exact, and names what was not saved', async () => {
    setup();
    fetchMock.mockImplementation(async (_path, init) => (init?.method === 'POST'
      ? ok({ created: 1, createdOrgIds: ['4'], skipped: [{ externalOrgId: '1', reason: 'Already mapped.' }] })
      : readResponse()) as never);
    fireEvent.click(await screen.findByRole('button', { name: 'Accept all exact (1)' }));
    await waitFor(() => expect(changed).toHaveBeenCalled());
    expect(posts()).toEqual([{ path: '/admin/integrations/i1/mappings/bulk', body: { mappings: [{ externalOrgId: '1', companyId: company(1), exclusive: true }] } }]);
    expect(await screen.findByText(/Example One \(Already mapped\.\)/)).toBeInTheDocument();
  });

  it('shows one row per organization with its best suggestion, flagged as ambiguous', async () => {
    setup();
    await screen.findByRole('table');
    expect(rowCount('Example Two')).toBe(1);
    const row = rowFor('Example Two');
    expect(within(row).getByText('Company 2')).toBeInTheDocument();
    expect(within(row).getByText('Multiple close matches')).toBeInTheDocument();
  });

  it('does not bulk-accept a row flagged ambiguous, and says how many need review', async () => {
    setup();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Example Two' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Example One' }));
    expect(screen.getByText('(1 need review)')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Accept suggested (1)' }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]!.body).toEqual({ mappings: [{ externalOrgId: '1', companyId: company(1), exclusive: true }] });
  });

  it('offers no bulk accept when every selected suggestion needs review', async () => {
    setup();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Example Two' }));
    expect(screen.getByText('(1 need review)')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Accept suggested/ })).toBeNull();
  });

  it('accepts an ambiguous row one at a time from its row menu, seeing its company there', async () => {
    setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for Example Two' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Accept suggestion' }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]!.body).toEqual({ mappings: [{ externalOrgId: '2', companyId: company(2) }] });
  });

  it('creates companies only after the operator confirms', async () => {
    setup();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select all on this page' }));
    // Only the two organizations with no suggestion can become companies.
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

  it('keeps the selection across pages and sends companies in batches of 25', async () => {
    const many = Array.from({ length: 214 }, (_, i) => ({ externalOrgId: `x${i}`, name: `Org ${String(i).padStart(3, '0')}` }));
    setup({ suggestions: [], unmatched: many, mappings: [] });
    fireEvent.change(await screen.findByRole('combobox'), { target: { value: '100' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all on this page' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all on this page' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all on this page' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create companies (214)' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Create and map' }));
    await waitFor(() => expect(posts().map((p) => (p.body as { externalOrgIds: string[] }).externalOrgIds.length)).toEqual([...Array<number>(8).fill(25), 14]));
  });

  it('keeps what was not created selected, and names each with its reason, when a later batch fails', async () => {
    const thirty = Array.from({ length: 30 }, (_, i) => ({ externalOrgId: `x${i}`, name: `Org ${String(i).padStart(2, '0')}` }));
    setup({ suggestions: [], unmatched: thirty, mappings: [] });
    let post = 0;
    fetchMock.mockImplementation(async (_path, init) => {
      if (init?.method !== 'POST') return readResponse([], thirty);
      post += 1;
      if (post === 2) return { ok: false, status: 429, data: null, problem: { detail: 'HaloPSA is rate limiting requests.' } } as never;
      const ids = (JSON.parse(String(init.body)) as { externalOrgIds: string[] }).externalOrgIds;
      return ok({ created: 24, createdOrgIds: ids.slice(1), skipped: [{ externalOrgId: 'x0', reason: 'It could not be created.' }] });
    });
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select all on this page' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all on this page' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create companies (30)' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Create and map' }));
    expect(await screen.findByText(/Org 00 \(It could not be created\.\).*Org 25 \(HaloPSA is rate limiting requests\.\)/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create companies (6)' })).toBeInTheDocument();
    expect(changed).toHaveBeenCalled();
  });

  it('keeps the selection and reports the reason when the request fails', async () => {
    setup();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Example Four' }));
    fetchMock.mockImplementation(async (_path, init) => (init?.method === 'POST'
      ? ({ ok: false, status: 403, data: null, problem: { detail: 'Not permitted.' } } as never)
      : readResponse()) as never);
    fireEvent.click(screen.getByRole('button', { name: 'Accept suggested (1)' }));
    expect(await screen.findByText('Not permitted.')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Example Four' })).toBeChecked();
    expect(changed).not.toHaveBeenCalled();
  });

  it('says so when Weavestream itself is throttling, and offers another try', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 429, data: null, problem: { status: 429, detail: 'ThrottlerException: Too Many Requests' } } as never);
    render(<ToastProvider><OrgMatching integration={{ id: 'i1', name: 'HaloPSA' } as never} mappings={[]} driver={{ label: 'HaloPSA', capabilities: { matchSuggestions: true } } as never} canManageCompanies changedAction={changed} ready /></ToastProvider>);
    expect(await screen.findByText('Too many requests. Wait a minute, then try again.')).toBeInTheDocument();
    fetchMock.mockResolvedValue(readResponse() as never);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('button', { name: 'Accept all exact (1)' })).toBeInTheDocument();
  });

  it('shows a network failure instead of reading for ever, and offers Try again', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    render(<ToastProvider><OrgMatching integration={{ id: 'i1', name: 'HaloPSA' } as never} mappings={[]} driver={{ label: 'HaloPSA', capabilities: { matchSuggestions: true } } as never} canManageCompanies changedAction={changed} ready /></ToastProvider>);
    expect(await screen.findByText(/Could not reach Weavestream/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled();
  });

  it('keeps what a batch before a network failure saved, and keeps the rest selected', async () => {
    const thirty = Array.from({ length: 30 }, (_, i) => ({ externalOrgId: `x${i}`, name: `Org ${String(i).padStart(2, '0')}` }));
    setup({ suggestions: [], unmatched: thirty, mappings: [] });
    let post = 0;
    fetchMock.mockImplementation(async (_path, init) => {
      if (init?.method !== 'POST') return readResponse([], thirty);
      post += 1;
      if (post === 2) throw new TypeError('Failed to fetch');
      return echoPost(_path, init);
    });
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select all on this page' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all on this page' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create companies (30)' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Create and map' }));
    expect(await screen.findByRole('button', { name: 'Create companies (5)' })).toBeEnabled();
    expect(changed).toHaveBeenCalled();
  });

  it('shows the reason when suggestions cannot be read', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 502, data: null, problem: { detail: 'Could not reach the source.' } } as never);
    render(<ToastProvider><OrgMatching integration={{ id: 'i1', name: 'HaloPSA' } as never} mappings={[]} driver={{ label: 'HaloPSA', capabilities: { matchSuggestions: true } } as never} canManageCompanies changedAction={changed} ready /></ToastProvider>);
    expect(await screen.findByText('Could not reach the source.')).toBeInTheDocument();
  });

  it('lists unmatched organizations without the create controls when the user cannot manage companies', async () => {
    setup({ canCreate: false });
    await screen.findByText('Example Eight');
    expect(screen.queryByRole('button', { name: /Create companies/ })).toBeNull();
    expect(screen.queryByRole('checkbox', { name: 'Example Eight' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Example Eight' }));
    expect(screen.getByRole('menuitem', { name: 'Match to a company...' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Create company from this' })).toBeNull();
  });

  it('shows the score of a fuzzy suggestion, and says so when several companies are close', async () => {
    setup({
      suggestions: [
        suggestion('5', 'Brightpath Systems', 5, { tier: 'fuzzy', reason: 'Similar name', score: 0.96 }),
        suggestion('6', 'Northfield Partners', 6, { tier: 'fuzzy', reason: 'Similar name', score: 0.91, ambiguous: true }),
        suggestion('6', 'Northfield Partners', 7, { tier: 'fuzzy', reason: 'Similar name', score: 0.9, ambiguous: true }),
      ],
      unmatched: [],
    });
    expect((await screen.findAllByText('96% match')).length).toBeGreaterThan(0);
    expect(screen.getByText('Multiple close matches')).toBeInTheDocument();
    // A fuzzy match is never offered as an exact one-to-one accept.
    expect(screen.getByRole('button', { name: 'Accept all exact (0)' })).toBeDisabled();
  });

  it('lists every unmatched organization in one table, A to Z (natural numbers, case-insensitive)', async () => {
    setup({
      suggestions: [suggestion('6', 'Zulu Ltd', 6), suggestion('5', 'site 10 Ltd', 5), suggestion('3', 'Site 2 Ltd', 3)],
      unmatched: [{ externalOrgId: '9', name: 'Site 10' }, { externalOrgId: '7', name: 'site 2' }, { externalOrgId: '8', name: 'Alpha' }],
      mappings: [],
    });
    await screen.findByRole('table');
    expect(orgNames(table())).toEqual(['Alpha', 'site 2', 'Site 2 Ltd', 'Site 10', 'site 10 Ltd', 'Zulu Ltd']);
  });

  it('filters by the suggestion chips, with counts that stay the totals', async () => {
    setup();
    fireEvent.click(await screen.findByRole('button', { name: /No suggested matches \(2\)/ }));
    expect(screen.getByRole('button', { name: /All \(5\)/ })).toBeInTheDocument();
    expect(hasOrg('Example Eight')).toBe(true);
    expect(hasOrg('Example One')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: /Suggested matches \(3\)/ }));
    expect(hasOrg('Example One')).toBe(true);
    expect(hasOrg('Example Eight')).toBe(false);
  });

  it('searches the upstream name and id on the active tab, and keeps the counts', async () => {
    setup();
    fireEvent.change(await screen.findByRole('searchbox', { name: 'Search organizations' }), { target: { value: 'EIGHT' } });
    expect(hasOrg('Example Eight')).toBe(true);
    expect(hasOrg('Example One')).toBe(false);
    expect(screen.getByRole('tab', { name: 'Unmatched (5)' })).toBeInTheDocument();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search organizations' }), { target: { value: '4' } });
    expect(hasOrg('Example Four')).toBe(true);
    expect(hasOrg('Example Eight')).toBe(false);
  });

  it('pages with a page size of 25, 50 or 100, and goes back to page 1 when the search changes', async () => {
    const sixty = Array.from({ length: 60 }, (_, i) => ({ externalOrgId: `x${i}`, name: `Org ${String(i).padStart(2, '0')}` }));
    setup({ suggestions: [], unmatched: sixty, mappings: [] });
    expect(await screen.findByText(/Showing 1.25 of 60/)).toBeInTheDocument();
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '50' } });
    expect(screen.getByText(/Showing 1.50 of 60/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(screen.getByText(/Showing 51.60 of 60/)).toBeInTheDocument();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search organizations' }), { target: { value: 'Org' } });
    expect(screen.getByText(/Showing 1.50 of 60/)).toBeInTheDocument();
  });

  it('offers the row actions each state allows', async () => {
    setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for Example One' }));
    expect(screen.getAllByRole('menuitem').map((m) => m.textContent)).toEqual(['Match to a company...', 'Accept suggestion', 'Create company from this']);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });

    fireEvent.click(screen.getByRole('button', { name: 'Actions for Example Eight' }));
    expect(screen.getAllByRole('menuitem').map((m) => m.textContent)).toEqual(['Match to a company...', 'Create company from this']);
  });

  it('offers open and remove on a matched row', async () => {
    setup({ mappings: [mapping('m1', '7', 'Example Seven')] });
    fireEvent.click(await screen.findByRole('tab', { name: 'Matched (1)' }));
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Example Seven' }));
    expect(screen.getAllByRole('menuitem').map((m) => m.textContent)).toEqual(['Open mapping', 'Remove match']);
  });

  it('matches an organization to the company picked, posting one mapping', async () => {
    setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for Example Eight' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Match to a company...' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Choose company' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Match' }));
    await waitFor(() => expect(posts()).toEqual([
      { path: '/admin/integrations/i1/mappings/bulk', body: { mappings: [{ externalOrgId: '8', companyId: company(3) }] } },
    ]));
  });

  it('accepts a single suggestion from its menu as exclusive only when it is exact', async () => {
    setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for Example One' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Accept suggestion' }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]!.body).toEqual({ mappings: [{ externalOrgId: '1', companyId: company(1), exclusive: true }] });
  });

  it('creates a company from one organization only after the confirm', async () => {
    setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for Example Eight' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Create company from this' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Create and map' }));
    await waitFor(() => expect(posts()).toEqual([
      { path: '/admin/integrations/i1/companies-from-source', body: { externalOrgIds: ['8'], confirm: true } },
    ]));
  });

  it('removes a match only after the confirm, and releases its assets in the message', async () => {
    const confirm = jest.spyOn(window, 'confirm').mockReturnValue(false);
    setup({ mappings: [mapping('m1', '7', 'Example Seven')] });
    fireEvent.click(await screen.findByRole('tab', { name: 'Matched (1)' }));
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Example Seven' }));
    fetchMock.mockResolvedValue({ ok: true, status: 204, data: null } as never);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove match' }));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('Linked assets will be released'));
    expect(calls('DELETE')).toEqual([]);
    // The cancelled attempt clears its busy state a tick later; the item is usable again after that.
    await waitFor(() => expect(screen.queryAllByRole('menuitem', { name: 'Remove match' })).toHaveLength(0));

    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Example Seven' }));
    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Remove match' })).toBeEnabled());
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove match' }));
    await waitFor(() => expect(calls('DELETE')).toEqual([{ path: '/admin/integrations/i1/mappings/m1', body: undefined }]));
    expect(await screen.findByText('Mapping deleted, assets released.')).toBeInTheDocument();
    expect(changed).toHaveBeenCalled();
  });

  it('opens the mapping detail when a matched row is clicked', async () => {
    setup({ mappings: [mapping('m1', '7', 'Example Seven')] });
    fireEvent.click(await screen.findByRole('tab', { name: 'Matched (1)' }));
    fireEvent.click(screen.getByText('Example Seven'));
    expect(await screen.findByText(/Example Seven → Company 1/)).toBeInTheDocument();
  });

  it('re-reads the suggestions on Refresh', async () => {
    setup();
    await screen.findByRole('table');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(reads()).toHaveLength(2));
  });

  it('reads nothing until credentials are ready', async () => {
    setup({ ready: false });
    expect(await screen.findByText('Organization suggestions load once credentials are ready.')).toBeInTheDocument();
    expect(reads()).toEqual([]);
  });

  it('accept all exact leaves out a row that has several candidates, even when its best one is exact', async () => {
    setup({ suggestions: [suggestion('5', 'Five', 5), suggestion('5', 'Five', 6)], unmatched: [] });
    const button = await screen.findByRole('button', { name: 'Accept all exact (0)' });
    expect(button).toBeDisabled();
  });

  it('clears the selection when the chip, search or page size changes', async () => {
    setup();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Example One' }));
    expect(screen.getByText('1 selected')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /No suggested matches/ }));
    expect(screen.queryByText('1 selected')).toBeNull();

    fireEvent.click(screen.getByRole('checkbox', { name: 'Example Eight' }));
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search organizations' }), { target: { value: 'eight' } });
    expect(screen.queryByText('1 selected')).toBeNull();

    fireEvent.click(screen.getByRole('checkbox', { name: 'Example Eight' }));
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '50' } });
    expect(screen.queryByText('1 selected')).toBeNull();
  });

  it('clears the selection when the tab changes', async () => {
    setup();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Example One' }));
    fireEvent.click(screen.getByRole('tab', { name: /Matched/ }));
    fireEvent.click(screen.getByRole('tab', { name: /Unmatched/ }));
    expect(screen.queryByText('1 selected')).toBeNull();
  });

  it('keeps the selection when the page changes', async () => {
    const thirty = Array.from({ length: 30 }, (_, i) => ({ externalOrgId: `x${i}`, name: `Org ${String(i).padStart(2, '0')}` }));
    setup({ suggestions: [], unmatched: thirty, mappings: [] });
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Org 00' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(screen.getByText('1 selected')).toBeInTheDocument();
  });

  it('lists the first ten selected names in the create dialog, then how many more', async () => {
    const twelve = Array.from({ length: 12 }, (_, i) => ({ externalOrgId: `x${i}`, name: `Org ${String(i).padStart(2, '0')}` }));
    setup({ suggestions: [], unmatched: twelve, mappings: [] });
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select all on this page' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create companies (12)' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getAllByRole('listitem')).toHaveLength(11);
    expect(within(dialog).getByText('Org 09')).toBeInTheDocument();
    expect(within(dialog).queryByText('Org 10')).toBeNull();
    expect(within(dialog).getByText('and 2 more')).toBeInTheDocument();
  });

  it('says when email domains were not compared, and explains what exact means', async () => {
    setup({ domainTier: false });
    expect(await screen.findByText('HaloPSA email domains were not compared.')).toBeInTheDocument();
    expect(screen.getByText(/Exact means one organization and one company with the same name\. Review the rest\./)).toBeInTheDocument();
  });

  it('does not say domains were not compared when they were', async () => {
    setup({ domainTier: true });
    await screen.findByRole('button', { name: 'Accept all exact (1)' });
    expect(screen.queryByText(/email domains were not compared/)).toBeNull();
  });

  it('keeps a saved organization out of the unmatched list while the refresh is still in flight', async () => {
    // The re-read keeps returning the organization (the refresh has not caught up), so only the local hold removes it.
    setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for Example One' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Accept suggestion' }));
    await waitFor(() => expect(changed).toHaveBeenCalled());
    await waitFor(() => expect(reads()).toHaveLength(2));
    expect(hasOrg('Example One')).toBe(false);
    expect(screen.getByRole('tab', { name: /Unmatched/ })).toHaveTextContent('Unmatched (4)');
  });

  it('clears the not-saved list on Refresh and on a tab change', async () => {
    setup();
    fetchMock.mockImplementation(async (_path, init) => (init?.method === 'POST'
      ? ok({ created: 0, createdOrgIds: [], skipped: [{ externalOrgId: '1', reason: 'Already mapped.' }] })
      : readResponse()) as never);
    fireEvent.click(await screen.findByRole('button', { name: 'Accept all exact (1)' }));
    expect(await screen.findByText(/Not saved: Example One \(Already mapped\.\)/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(screen.queryByText(/Not saved:/)).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: 'Accept all exact (1)' }));
    expect(await screen.findByText(/Not saved:/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: /Matched/ }));
    expect(screen.queryByText(/Not saved:/)).toBeNull();
  });

  it('keeps the match dialog open and says why when the company was not saved', async () => {
    setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for Example Eight' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Match to a company...' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Choose company' }));
    fetchMock.mockImplementation(async () => ok({ created: 0, createdOrgIds: [], skipped: [{ externalOrgId: '8', reason: 'Already mapped.' }] }) as never);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Match' }));
    expect(await within(screen.getByRole('dialog')).findByText('Already mapped.')).toBeInTheDocument();
  });

  it('shows the reason when a remove is refused', async () => {
    jest.spyOn(window, 'confirm').mockReturnValue(true);
    setup({ mappings: [mapping('m1', '7', 'Example Seven')] });
    fireEvent.click(await screen.findByRole('tab', { name: 'Matched (1)' }));
    fetchMock.mockResolvedValue({ ok: false, status: 409, data: null, problem: { detail: 'Mapping is locked.' } } as never);
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Example Seven' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove match' }));
    expect(await screen.findByText('Mapping is locked.')).toBeInTheDocument();
    expect(changed).not.toHaveBeenCalled();
  });

  it('shows a network failure when a remove cannot reach Weavestream', async () => {
    jest.spyOn(window, 'confirm').mockReturnValue(true);
    setup({ mappings: [mapping('m1', '7', 'Example Seven')] });
    fireEvent.click(await screen.findByRole('tab', { name: 'Matched (1)' }));
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Example Seven' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove match' }));
    expect(await screen.findByText('Could not reach Weavestream. Check the connection and try again.')).toBeInTheDocument();
    expect(changed).not.toHaveBeenCalled();
  });

  it('a double press of Accept suggested sends one request', async () => {
    setup();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Example One' }));
    const button = screen.getByRole('button', { name: 'Accept suggested (1)' });
    act(() => {
      button.click();
      button.click();
    });
    await waitFor(() => expect(changed).toHaveBeenCalled());
    expect(posts()).toHaveLength(1);
  });

  it('a double press of Match sends one request', async () => {
    setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for Example Eight' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Match to a company...' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Choose company' }));
    const match = within(dialog).getByRole('button', { name: 'Match' });
    act(() => {
      match.click();
      match.click();
    });
    await waitFor(() => expect(changed).toHaveBeenCalled());
    expect(posts()).toHaveLength(1);
  });

  it('tabs point at their panels, and move with the arrow, Home and End keys', async () => {
    setup();
    const unmatchedTab = await screen.findByRole('tab', { name: /Unmatched \(5\)/ });
    const matchedTab = screen.getByRole('tab', { name: 'Matched (1)' });
    const panel = document.getElementById(unmatchedTab.getAttribute('aria-controls')!);
    expect(panel).toHaveAttribute('role', 'tabpanel');
    expect(panel).toHaveAttribute('aria-labelledby', unmatchedTab.id);
    expect(unmatchedTab).toHaveAttribute('tabindex', '0');
    expect(matchedTab).toHaveAttribute('tabindex', '-1');

    const list = screen.getByRole('tablist');
    fireEvent.keyDown(list, { key: 'ArrowRight' });
    expect(matchedTab).toHaveAttribute('aria-selected', 'true');
    expect(document.activeElement).toBe(matchedTab);
    fireEvent.keyDown(list, { key: 'ArrowRight' });
    expect(unmatchedTab).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(list, { key: 'End' });
    expect(matchedTab).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(list, { key: 'Home' });
    expect(unmatchedTab).toHaveAttribute('aria-selected', 'true');
    expect(document.activeElement).toBe(unmatchedTab);
  });

  it('the header select-all is indeterminate when some but not all of the page is selected', async () => {
    setup();
    const header = (await screen.findByRole('checkbox', { name: 'Select all on this page' })) as HTMLInputElement;
    expect(header.indeterminate).toBe(false);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Example One' }));
    expect(header.indeterminate).toBe(true);
    expect(header).not.toBeChecked();
    fireEvent.click(header);
    expect(header.indeterminate).toBe(false);
    expect(header).toBeChecked();
  });
});
