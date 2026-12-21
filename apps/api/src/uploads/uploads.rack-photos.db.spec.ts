import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import sharp from 'sharp';
import { AuditLogService } from '../audit/audit.service.js';
import type { AuthedUser } from '../common/current-user.decorator.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { RacksService } from '../racks/racks.service.js';
import { UploadsService } from './uploads.service.js';

const describeDb =
  process.env.WEAVESTREAM_RUN_DB_INTEGRATION_TESTS === '1' ? describe : describe.skip;

describeDb('rack photos', () => {
  const db = new PrismaService();
  const audit = new AuditLogService(db);
  const racks = new RacksService(db, audit);
  const companyId = randomUUID();
  const rackId = randomUUID();
  const actor = { id: randomUUID(), role: 'OPERATOR' } as AuthedUser;
  const admin = { ...actor, role: 'SUPER_ADMIN' } as const;
  const reader = { ...actor, role: 'CONTRACTOR' } as const;
  const meta = { ip: '127.0.0.1', userAgent: 'jest' };
  const sessions = new Map<string, string>();
  const files = new Map<string, Buffer>();
  const redis = {
    client: {
      get: async (key: string) => sessions.get(key),
      set: async (key: string, value: string) => {
        sessions.set(key, value);
        return 'OK';
      },
      del: async (key: string) => sessions.delete(key),
    },
  };
  const storage = {
    ensureBucket: jest.fn(),
    uploadKey: (company: string, id: string) => company + '/' + id,
    thumbnailKey: (company: string, id: string) => company + '/' + id + '/thumb',
    putObjectStream: async (_company: string, key: string, body: Readable) => {
      const chunks: Buffer[] = [];
      for await (const chunk of body) chunks.push(chunk);
      files.set(key, Buffer.concat(chunks));
    },
    putObject: async (_company: string, key: string, image: Buffer) => files.set(key, image),
    headObject: async (_company: string, key: string) => ({
      ContentLength: files.get(key)?.length,
    }),
    getObjectHead: async (_company: string, key: string) => files.get(key),
    getObjectPath: async (_company: string, key: string) => files.get(key),
    getObjectStream: async (_company: string, key: string) => ({
      body: Readable.from([files.get(key)]),
    }),
  };
  const env = { values: { MAX_UPLOAD_MB: 5, ALLOWED_UPLOAD_MIME: 'image/png,text/plain' } };
  const uploads = new UploadsService(db, storage as never, redis as never, audit, env as never);
  const input = {
    attachedToType: 'rack' as const,
    attachedToId: rackId,
    filename: 'cabinet.png',
    sizeBytes: 100,
    mimeType: 'image/png',
  };
  const detail = () => racks.detail(actor, companyId, rackId);
  const begin = async () => {
    const png = await sharp({ create: { width: 20, height: 12, channels: 3, background: 'grey' } })
      .png()
      .toBuffer();
    const { uploadId } = await uploads.init(actor, companyId, { ...input, sizeBytes: png.length });
    await uploads.relayPut(actor, companyId, uploadId, Readable.from([png]), {});
    return uploadId;
  };

  beforeAll(async () => {
    const log = audit.logWithClient.bind(audit);
    jest.spyOn(audit, 'logWithClient').mockImplementation((tx, entry) => {
      expect(entry.actorId).toBe(actor.id);
      return log(tx, { ...entry, actorId: null });
    });
    await db.company.create({ data: { id: companyId, name: 'Rack photos', slug: companyId } });
    await db.rack.create({ data: { companyId, id: rackId, name: 'Cabinet', height: 12 } });
    await db.user.create({
      data: {
        id: actor.id,
        email: actor.id + '@example.com',
        passwordHash: randomUUID(),
        name: 'Photo test',
        role: 'OPERATOR',
        globalAccess: 'FULL',
      },
    });
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    await db.company.deleteMany({ where: { id: companyId } });
    await db.user.deleteMany({ where: { id: actor.id } });
    await db.$disconnect();
  });

  it('requires an in-company rack, a photo and an interactive writer throughout the upload', async () => {
    await expect(uploads.init(actor, randomUUID(), input)).rejects.toThrow(NotFoundException);
    await expect(
      uploads.init(actor, companyId, { ...input, attachedToId: undefined }),
    ).rejects.toThrow(BadRequestException);
    await expect(
      uploads.init(actor, companyId, { ...input, mimeType: 'text/plain' }),
    ).rejects.toThrow(UnsupportedMediaTypeException);
    for (const mimeType of ['image/heic', 'image/heif']) {
      await expect(
        uploads.init(actor, companyId, { ...input, filename: 'rack.heic', mimeType }),
      ).rejects.toThrow('HEIC and HEIF photos are not supported');
    }
    const uploadId = await begin();
    for (const user of [
      reader,
      { ...actor, apiKeyId: randomUUID() },
      { ...actor, mcpConnectionId: randomUUID() },
    ]) {
      await expect(uploads.init(user, companyId, input)).rejects.toThrow(NotFoundException);
      await expect(uploads.confirm(user, companyId, { uploadId }, meta)).rejects.toThrow(
        NotFoundException,
      );
    }
    await expect(
      uploads.confirm(actor, companyId, { uploadId, attachedToType: 'asset' }, meta),
    ).rejects.toThrow(BadRequestException);
    await expect(
      uploads.confirm(actor, companyId, { uploadId, rackCaption: 'Bearer ' + randomUUID() }, meta),
    ).rejects.toThrow(BadRequestException);
    jest.mocked(audit.logWithClient).mockRejectedValueOnce(new Error('audit unavailable'));
    await expect(uploads.confirm(actor, companyId, { uploadId }, meta)).rejects.toThrow(
      'audit unavailable',
    );
    expect((await detail()).photoCount).toBe(0);
  });

  it('does not publish a broken tile if thumbnail storage fails', async () => {
    const uploadId = await begin();
    const write = jest
      .spyOn(storage, 'putObject')
      .mockRejectedValueOnce(new Error('storage offline'));
    try {
      await expect(uploads.confirm(actor, companyId, { uploadId }, meta)).rejects.toThrow(
        BadRequestException,
      );
      expect((await detail()).photoCount).toBe(0);
    } finally {
      write.mockRestore();
    }
  });

  it('uses one upload in both galleries, keeps archived racks read-only and audits the lifecycle', async () => {
    const uploadId = await begin();
    const caption = 'Rear of cabinet';
    const photo = await uploads.confirm(actor, companyId, { uploadId, rackCaption: caption }, meta);
    expect(photo).toMatchObject({ caption, filename: input.filename, width: 20, height: 12 });
    const where = { companyId, entityType: 'Upload', entityId: uploadId };
    for (const opts of [{}, { attachedToType: 'rack' as const, attachedToId: rackId }]) {
      const page = await uploads.listPhotos(companyId, { actor: reader, ...opts });
      expect(page.items).toEqual([photo]);
    }
    const rack = await detail();
    expect(rack.photoCount).toBe(1);
    expect(await uploads.openImageStream(companyId, uploadId, 'thumb', reader)).toBeTruthy();
    expect(await uploads.openImageStream(companyId, uploadId, 'original', reader)).toBeTruthy();
    for (const user of [
      { ...actor, role: 'CLIENT_USER' as const },
      { ...actor, apiKeyId: randomUUID() },
      { ...actor, mcpConnectionId: randomUUID() },
    ]) {
      await expect(uploads.download(companyId, uploadId, { actor: user })).rejects.toThrow(
        NotFoundException,
      );
      await expect(uploads.openImageStream(companyId, uploadId, 'thumb', user)).rejects.toThrow(
        NotFoundException,
      );
      await expect(uploads.softDelete(user, companyId, uploadId, meta)).rejects.toThrow(
        NotFoundException,
      );
    }
    await expect(uploads.softDeleteFromPhotos(reader, companyId, uploadId, meta)).rejects.toThrow(
      NotFoundException,
    );
    const pending = await begin();
    const archived = await racks.archive(
      actor,
      companyId,
      rackId,
      { revision: rack.revision },
      meta,
    );
    expect(archived.photoCount).toBe(1);
    await expect(uploads.confirm(actor, companyId, { uploadId: pending }, meta)).rejects.toThrow(
      NotFoundException,
    );
    await expect(uploads.softDelete(actor, companyId, uploadId, meta)).rejects.toThrow(
      ConflictException,
    );
    await racks.restore(
      actor,
      companyId,
      rackId,
      { revision: archived.revision, detachIds: [] },
      meta,
    );
    await uploads.softDeleteFromPhotos(actor, companyId, uploadId, meta);
    expect((await detail()).photoCount).toBe(0);
    expect((await uploads.listPhotos(companyId, { actor })).items).toEqual([]);
    await uploads.restore(admin, companyId, uploadId, meta);
    expect((await detail()).photoCount).toBe(1);
    const entries = await db.auditLog.findMany({ where, select: { action: true, after: true } });
    expect(entries.map((e) => e.action).sort()).toEqual([
      'upload.create',
      'upload.delete',
      'upload.restore',
    ]);
    expect(JSON.stringify(entries)).not.toContain(caption);
  });
});
