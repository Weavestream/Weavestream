import {
  passwordSummarySchema,
  passwordVersionSummarySchema,
} from '@weavestream/shared';
import type {
  PasswordAccessUser as SharedPasswordAccessUser,
  PasswordDetail,
  PasswordFolderSchema,
  PasswordSummary,
  PasswordVersionSummary,
} from '@weavestream/shared';
import type { SameShape, WireJson } from '../common/wire-contract.js';
import type {
  PasswordAccessUser,
  SerializedPasswordDetail,
  SerializedPasswordFolder,
  SerializedPasswordSummary,
  SerializedPasswordVersion,
} from './passwords.service.js';

// Type-level contracts: the JSON form of each password serializer type must
// be exactly the shared contract that the web and mobile clients read. If
// either side changes alone, a `true` literal below stops type-checking.
describe('password wire contracts', () => {
  it('serializes SerializedPasswordSummary to the shared PasswordSummary', () => {
    const same: SameShape<WireJson<SerializedPasswordSummary>, PasswordSummary> = true;
    expect(same).toBe(true);
  });

  it('serializes SerializedPasswordDetail to the shared PasswordDetail', () => {
    const same: SameShape<WireJson<SerializedPasswordDetail>, PasswordDetail> = true;
    expect(same).toBe(true);
  });

  it('serializes SerializedPasswordVersion to the shared PasswordVersionSummary', () => {
    const same: SameShape<WireJson<SerializedPasswordVersion>, PasswordVersionSummary> = true;
    expect(same).toBe(true);
  });

  it('serializes SerializedPasswordFolder to the shared PasswordFolderSchema', () => {
    const same: SameShape<WireJson<SerializedPasswordFolder>, PasswordFolderSchema> = true;
    expect(same).toBe(true);
  });

  it('serializes PasswordAccessUser to the shared PasswordAccessUser', () => {
    const same: SameShape<WireJson<PasswordAccessUser>, SharedPasswordAccessUser> = true;
    expect(same).toBe(true);
  });

  // Runtime side of the same contract: a CLIENT_USER response carries null
  // for the staff user ids, and the schema must accept that. Staff responses
  // still carry real ids.
  const GUID = '11111111-1111-4111-8111-111111111111';
  const summary = (createdBy: string | null, updatedBy: string | null) => ({
    id: GUID,
    companyId: GUID,
    folderId: null,
    assetId: null,
    name: 'n',
    username: null,
    url: null,
    color: null,
    tags: [],
    hasTotp: false,
    passwordStrength: null,
    pwnedCount: null,
    lastRotatedAt: null,
    rotationReminderDays: null,
    expiresAt: null,
    visibleToClients: true,
    requireReasonToView: false,
    restrictedToUserIds: [],
    archivedAt: null,
    createdBy,
    updatedBy,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });

  it('accepts null createdBy/updatedBy (client reader) and keeps staff ids', () => {
    expect(passwordSummarySchema.parse(summary(null, null))).toMatchObject({
      createdBy: null,
      updatedBy: null,
    });
    expect(passwordSummarySchema.parse(summary(GUID, GUID))).toMatchObject({
      createdBy: GUID,
      updatedBy: GUID,
    });
    expect(passwordSummarySchema.safeParse(summary('not-a-guid', GUID)).success).toBe(false);
  });

  it('accepts null changedBy on a version summary and keeps staff ids', () => {
    const version = (changedBy: string | null) => ({
      version: 1,
      changedFields: [],
      changedBy,
      changedByName: null,
      changeReason: null,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    expect(passwordVersionSummarySchema.parse(version(null)).changedBy).toBeNull();
    expect(passwordVersionSummarySchema.parse(version(GUID)).changedBy).toBe(GUID);
    expect(passwordVersionSummarySchema.safeParse(version('nope')).success).toBe(false);
  });
});
