import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import {
  createTagSchema,
  updateTagSchema,
  type CreateTagInput,
  type UpdateTagInput,
} from '@weavestream/shared';
import { TagsService } from './tags.service.js';
import {
  CurrentUser,
  type AuthedUser,
} from '../common/current-user.decorator.js';
import {
  AuthedOnly,
  RequirePermission,
} from '../rbac/require-permission.decorator.js';
import { ZodBody } from '../common/zod-validation.pipe.js';
import { requestMetaOf as meta } from '../common/request-meta.js';

/**
 * Global Tag surface. List + upsert are `@AuthedOnly` so any staff user can
 * pick an existing tag or coin a new one while editing an asset (a
 * CLIENT_USER gets an empty list and a 403 on create: the vocabulary is
 * shared across companies); rename and delete require `tag.manage.global`
 * (TAG_MANAGE / SUPER_ADMIN).
 */
@Controller({ path: 'tags', version: '1' })
export class TagsController {
  constructor(private readonly tags: TagsService) {}

  @Get()
  @AuthedOnly()
  async list(
    @CurrentUser() actor: AuthedUser,
    @Query('q') q?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    // The tag table is one global vocabulary across every company, so a
    // portal user must not read it. The portal never calls this route.
    if (actor.role === 'CLIENT_USER') return { items: [] };
    return {
      items: await this.tags.list({
        q,
        limit: limit ? Number(limit) : undefined,
        offset: offset ? Number(offset) : undefined,
      }),
    };
  }

  @Post()
  @AuthedOnly()
  @HttpCode(HttpStatus.OK)
  async create(
    @CurrentUser() actor: AuthedUser,
    @Body(new ZodBody(createTagSchema)) dto: CreateTagInput,
    @Req() req: Request,
  ) {
    // Coining a tag adds to the shared vocabulary; portal users are read-only.
    if (actor.role === 'CLIENT_USER') throw new ForbiddenException();
    return this.tags.create(actor, dto.name, meta(req));
  }

  @Patch(':id')
  @RequirePermission('tag.manage.global')
  async rename(
    @CurrentUser() actor: AuthedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodBody(updateTagSchema)) dto: UpdateTagInput,
    @Req() req: Request,
  ) {
    return this.tags.rename(actor, id, dto.name, meta(req));
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('tag.manage.global')
  async remove(
    @CurrentUser() actor: AuthedUser,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ) {
    await this.tags.remove(actor, id, meta(req));
  }
}

