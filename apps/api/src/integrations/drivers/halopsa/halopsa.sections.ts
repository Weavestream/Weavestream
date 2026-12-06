import type { IntegrationSection } from '@weavestream/shared';
import type { CompanyProfileFacts } from '../integration-driver.js';
import { badge, bool, datetime, facts, group, list, normalizePhone, obj, str, text, toIso } from '../section-rows.js';

/**
 * Halo rows the driver reads. Only these keys are used; the many finance,
 * tax and billing fields Halo returns on a client are never read or synced.
 */
export interface HaloClient {
  id?: number | string;
  name?: string;
  inactive?: boolean;
  toplevel_id?: number | string;
  toplevel_name?: string;
  main_site_id?: number | string;
  website?: string;
  [key: string]: unknown;
}

export interface HaloSite {
  id?: number | string;
  name?: string;
  client_id?: number | string;
  client_name?: string;
  phonenumber?: string;
  timezone?: string;
  maincontact_id?: number | string;
  maincontact_name?: string;
  inactive?: boolean;
  isinvoicesite?: boolean;
  [key: string]: unknown;
}

export interface HaloUser {
  id?: number | string;
  name?: string;
  firstname?: string;
  surname?: string;
  emailaddress?: string;
  email2?: string;
  email3?: string;
  client_id?: number | string;
  client_name?: string;
  site_id?: number | string;
  site_name?: string;
  azureoid?: string;
  phonenumber?: string;
  phonenumber_preferred?: string;
  mobilenumber?: string;
  inactive?: boolean;
  isserviceaccount?: boolean;
  isimportantcontact?: boolean;
  lastupdate?: string;
  linked_agent_id?: number | string;
  [key: string]: unknown;
}

const SECTION_TITLE = 'HaloPSA';
const ZERO_GUID = '00000000-0000-0000-0000-000000000000';
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A Halo id as a string, or undefined. */
export function haloId(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === 'string' && /^[0-9]{1,12}$/.test(value.trim()) && Number(value) > 0) return value.trim();
  return undefined;
}

/** Lowercased, trimmed email; undefined when it does not look like one. */
export function normalizeEmail(value: unknown): string | undefined {
  const s = str(value)?.toLowerCase();
  return s && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s) ? s : undefined;
}

/** The Entra object id (lowercased GUID); Halo sends the zero GUID or blanks for "none". */
export function entraObjectId(value: unknown): string | undefined {
  const s = str(value)?.toLowerCase();
  return s && GUID.test(s) && s !== ZERO_GUID ? s : undefined;
}

/**
 * Halo timestamps carry no zone; Halo stores them in UTC. Read as UTC so
 * the incremental high-water mark compares like with like.
 */
export function haloTimestamp(value: unknown): string | null {
  const s = str(value);
  if (!s) return null;
  const zoned = /([zZ]|[+-]\d{2}:?\d{2})$/.test(s) ? s : `${s}Z`;
  const iso = toIso(zoned);
  // Halo uses 1900-01-01 for "never".
  return iso && iso >= '1971-01-01' ? iso : null;
}

export function userDisplayName(u: HaloUser): string | undefined {
  return str(u.name) ?? ([str(u.firstname), str(u.surname)].filter(Boolean).join(' ') || undefined);
}

/** Standard facts of a user (layout fields). */
export function userStandardFields(u: HaloUser): Record<string, string> {
  return facts({
    phone: [u.phonenumber_preferred, u.phonenumber, u.mobilenumber].map((p) => normalizePhone(str(p))).find(Boolean),
    entra_object_id: entraObjectId(u.azureoid),
  });
}

export function siteStandardFields(s: HaloSite): Record<string, string> {
  return facts({ phone: normalizePhone(str(s.phonenumber)), timezone: str(s.timezone) });
}

export function buildUserSection(u: HaloUser, emailSource: 'list' | 'detail' | 'none'): IntegrationSection {
  const alternates = [normalizeEmail(u.email2), normalizeEmail(u.email3)].filter((e): e is string => !!e);
  const groups = [
    group('halo', 'Contact', undefined, [
      u.inactive === true ? badge('Status', 'Inactive', 'warning') : badge('Status', 'Active', 'success'),
      text('Client', str(u.client_name)),
      text('Site', str(u.site_name)),
      bool('Important contact', u.isimportantcontact === true),
      u.isserviceaccount === true ? badge('Account type', 'Service account', 'neutral') : null,
      alternates.length > 0 ? list('Other email addresses', alternates) : null,
      emailSource === 'none' ? text('Email', 'Halo has no email address for this user; matched by Halo user id within this company only.') : null,
      datetime('Last updated in Halo', haloTimestamp(u.lastupdate)),
      text('Halo user ID', haloId(u.id)),
    ]),
  ];
  return { title: SECTION_TITLE, groups: groups.filter((g) => g.rows.length > 0) };
}

export function buildSiteSection(s: HaloSite): IntegrationSection {
  const groups = [
    group('halo', 'Site', undefined, [
      text('Client', str(s.client_name)),
      text('Main contact', str(s.maincontact_name)),
      bool('Invoice site', s.isinvoicesite === true),
      text('Halo site ID', haloId(s.id)),
    ]),
  ];
  return { title: SECTION_TITLE, groups: groups.filter((g) => g.rows.length > 0) };
}

const COUNTRY_NAMES = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' });

/** English name of an ISO 3166 alpha-2 code; anything else (Halo's own numeric ids included) names nothing. */
function countryName(code: unknown): string | undefined {
  const iso = str(code)?.toUpperCase();
  if (!iso || !/^[A-Z]{2}$/.test(iso) || iso === 'ZZ') return undefined;
  return COUNTRY_NAMES.of(iso);
}

/**
 * Company profile from a Halo client and its main site. Halo keeps the
 * address on the site (`delivery_address` / `invoice_address`, lines 1-4
 * and postcode); the website, when Halo has one, on the client.
 */
export function companyProfileFrom(client: HaloClient, site: HaloSite | null): CompanyProfileFacts | null {
  const address = obj(site?.['delivery_address']) ?? obj(site?.['invoice_address']);
  const profile: CompanyProfileFacts = {};
  const set = (key: keyof CompanyProfileFacts, value: string | undefined) => {
    if (value) profile[key] = value.slice(0, 200);
  };
  set('phone', normalizePhone(str(site?.phonenumber)));
  set('website', str(client.website));
  set('addressLine1', str(address?.['line1']));
  set('addressLine2', str(address?.['line2']));
  set('city', str(address?.['line3']));
  set('region', str(address?.['line4']));
  set('postalCode', str(address?.['postcode']));
  set('country', str(site?.['country_code_name']) ?? countryName(site?.['country_code']));
  return Object.keys(profile).length > 0 ? profile : null;
}
