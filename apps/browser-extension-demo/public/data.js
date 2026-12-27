// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * All data of the demo. Everything here is invented and public: the page and
 * the Worker both load this file, and any visitor can read it. Never put a
 * real key, login, company or address in it.
 */

/** Not a secret. The page shows it, and it opens only the entries below. */
export const DEMO_KEY = 'ws_000000000000000000_PUBLIC-DEMO-KEY-FAKE-DATA';

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

export const companies = [
  { id: uuid(1), name: 'Harbor Light Logistics' },
  { id: uuid(2), name: 'Maple Street Dental' },
];
const [harbor, maple] = companies;

/** An entry without a `url` belongs to the demo site itself. */
export const entries = [
  {
    company: harbor,
    name: 'Demo customer portal',
    username: 'dispatch@harbor-light.example',
    password: 'Fake-Harbor-Portal-1',
  },
  {
    company: harbor,
    name: 'Booking website',
    username: 'editor',
    password: 'Fake-Harbor-Booking-2',
    url: 'https://booking.harbor-light.example/login',
  },
  {
    company: harbor,
    name: 'Office firewall',
    username: 'admin',
    password: 'Fake-Harbor-Firewall-3',
    url: 'https://firewall.harbor-light.example',
    totpSecret: 'JBSWY3DPEHPK3PXP',
  },
  {
    company: harbor,
    name: 'Warehouse router',
    username: 'admin',
    password: 'Fake-Harbor-Router-4',
    url: 'https://192.168.10.1',
  },
  {
    company: maple,
    name: 'Demo customer portal',
    username: 'frontdesk@maple-dental.example',
    password: 'Fake-Maple-Portal-5',
  },
  {
    company: maple,
    name: 'Backup server',
    username: 'backup-admin',
    password: 'Fake-Maple-Backup-6',
    url: 'https://backup.maple-dental.example:8443',
  },
  {
    company: maple,
    name: 'Domain administrator',
    username: 'MAPLE\\administrator',
    password: 'Fake-Maple-Domain-7',
    requireReasonToView: true,
  },
  {
    company: maple,
    name: 'Email administration',
    username: 'admin@maple-dental.example',
    password: 'Fake-Maple-Email-8',
    url: 'https://mail.maple-dental.example/admin',
    totpSecret: 'KRSXG5CTMVRXEZLU',
  },
  {
    company: maple,
    name: 'Reception router',
    username: 'admin',
    password: 'Fake-Maple-Router-9',
    url: 'https://192.168.1.1',
  },
].map((entry, i) => ({ ...entry, id: uuid(101 + i) }));

export const isPortal = (entry) => entry.name === 'Demo customer portal';
