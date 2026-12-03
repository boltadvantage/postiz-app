// Bolt Advantage: private team notes on posts (never published).
import { Body, Controller, Get, HttpException, Param, Put } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Organization, User } from '@prisma/client';
import { GetOrgFromRequest } from '@gitroom/nestjs-libraries/user/org.from.request';
import { GetUserFromRequest } from '@gitroom/nestjs-libraries/user/user.from.request';
import { NotesService } from '@gitroom/nestjs-libraries/bolt-notes/notes.service';

const wrap = async <T>(fn: () => Promise<T>) => {
  try {
    return await fn();
  } catch (e: any) {
    throw new HttpException(e?.message || 'Something went wrong', 400);
  }
};

@ApiTags('Bolt Notes')
@Controller('/bolt-notes')
export class BoltNotesController {
  constructor(private _notes: NotesService) {}

  /** Every note, by post group (the calendar shows which posts have one). */
  @Get('/')
  all(@GetOrgFromRequest() org: Organization) {
    return this._notes.all(org.id);
  }

  @Get('/:group')
  get(@GetOrgFromRequest() org: Organization, @Param('group') group: string) {
    return this._notes.get(org.id, group);
  }

  @Put('/:group')
  set(@GetOrgFromRequest() org: Organization, @GetUserFromRequest() user: User, @Param('group') group: string, @Body() body: { text?: string }) {
    const who = [user?.name, (user as any)?.lastName].filter(Boolean).join(' ') || user?.email?.split('@')[0] || null;
    return wrap(() => this._notes.set(org.id, group, body?.text, who));
  }
}
