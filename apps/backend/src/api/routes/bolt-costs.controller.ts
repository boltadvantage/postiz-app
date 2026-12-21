// Bolt Advantage: client cost report (metered API use per client and channel).
import { Body, Controller, Get, HttpException, Put, Query, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Organization } from '@prisma/client';
import { Response } from 'express';
import { GetOrgFromRequest } from '@gitroom/nestjs-libraries/user/org.from.request';
import { requireOrgAdmin } from '@gitroom/nestjs-libraries/user/require.org.admin';
import { CostsService } from '@gitroom/nestjs-libraries/bolt-costs/costs.service';
import { PrismaService } from '@gitroom/nestjs-libraries/database/prisma/prisma.service';
import {
  envBudget,
  poolLimit,
  saveXBudgetSettings,
  spentThisMonth,
  spentToday,
  xBudgetSettings,
  xOwnerIntegrationId,
} from '@gitroom/nestjs-libraries/bolt-costs/x-billing';
import { nextSlot, PullKind, pullTimeFor, saveXSchedules, xSchedules } from '@gitroom/nestjs-libraries/bolt-costs/x-schedules';
import { xPullStateId } from '@gitroom/nestjs-libraries/bolt-analytics/bolt-analytics.service';
import { followCursorId } from '@gitroom/nestjs-libraries/bolt-inbox/follows.service';

@ApiTags('Costs')
@Controller('/bolt-costs')
export class BoltCostsController {
  constructor(private _costs: CostsService, private _prisma: PrismaService) {}

  /** The X budget and prices (install-wide), what's been spent today, and the X channels to pick the app owner from. */
  @Get('/x-budget')
  async xBudget(@GetOrgFromRequest() org: Organization) {
    requireOrgAdmin(org);
    return this.budgetView(org.id);
  }

  @Put('/x-budget')
  async saveXBudget(@GetOrgFromRequest() org: Organization, @Body() body: any) {
    requireOrgAdmin(org);
    if (body?.ownerIntegrationId) {
      const ok = await this._prisma.integration.count({
        where: { id: String(body.ownerIntegrationId), organizationId: org.id, providerIdentifier: 'x', deletedAt: null },
      });
      if (!ok) throw new HttpException('Pick one of your X channels', 400);
    }
    try {
      await saveXBudgetSettings(this._prisma, {
        dailyUsd: body?.dailyUsd,
        inboxUsd: body?.inboxUsd,
        timeZone: body?.timeZone,
        monthlyCapOn: body?.monthlyCapOn,
        monthlyCapUsd: body?.monthlyCapUsd,
        ...(body && 'ownerIntegrationId' in body ? { ownerIntegrationId: body.ownerIntegrationId || null } : {}),
        prices: body?.prices && typeof body.prices === 'object' ? body.prices : undefined,
      });
    } catch (e: any) {
      throw new HttpException(e?.message || 'Could not save', 400);
    }
    return this.budgetView(org.id);
  }

  private async budgetView(organizationId: string) {
    const [settings, spent, month, ownerId, channels] = await Promise.all([
      xBudgetSettings(this._prisma),
      spentToday(this._prisma),
      spentThisMonth(this._prisma),
      xOwnerIntegrationId(this._prisma),
      this._prisma.integration.findMany({
        where: { organizationId, providerIdentifier: 'x', deletedAt: null },
        orderBy: { createdAt: 'asc' },
        select: { id: true, name: true, picture: true },
      }),
    ]);
    const round = (n: number) => Math.round(n * 10000) / 10000;
    return {
      ...settings,
      historyUsd: poolLimit(settings, 'x'),
      ownerIntegrationId: settings.ownerIntegrationId,
      effectiveOwnerId: ownerId,
      defaults: envBudget(),
      spentToday: { history: round(spent.history), inbox: round(spent.inbox), total: round(spent.total) },
      spentThisMonth: round(month),
      xChannels: channels,
    };
  }

  /** When X stats and new followers are pulled: the default and each client's own time, with each X channel's last and next pull. */
  @Get('/x-schedules')
  async getXSchedules(@GetOrgFromRequest() org: Organization) {
    requireOrgAdmin(org);
    return this.schedulesView(org.id);
  }

  @Put('/x-schedules')
  async saveSchedules(@GetOrgFromRequest() org: Organization, @Body() body: any) {
    requireOrgAdmin(org);
    const clients = await this._prisma.customer.findMany({ where: { orgId: org.id, deletedAt: null }, select: { id: true } });
    try {
      await saveXSchedules(this._prisma, body, new Set(clients.map((c) => c.id)));
    } catch (e: any) {
      throw new HttpException(e?.message || 'Could not save', 400);
    }
    return this.schedulesView(org.id);
  }

  private async schedulesView(organizationId: string) {
    const [schedules, { timeZone }, clients, channels] = await Promise.all([
      xSchedules(this._prisma),
      xBudgetSettings(this._prisma),
      this._prisma.customer.findMany({ where: { orgId: organizationId, deletedAt: null }, select: { id: true, name: true }, orderBy: { name: 'asc' } }),
      this._prisma.integration.findMany({
        where: { organizationId, providerIdentifier: 'x', deletedAt: null },
        orderBy: { createdAt: 'asc' },
        select: { id: true, name: true, picture: true, customerId: true },
      }),
    ]);
    const ids = new Set(clients.map((c) => c.id));
    const mine = (kind: PullKind) => ({
      default: schedules[kind].default,
      // only this workspace's clients
      clients: Object.fromEntries(Object.entries(schedules[kind].clients).filter(([id]) => ids.has(id))),
    });
    const states = await this._prisma.inboxCursor.findMany({
      where: { integrationId: { in: channels.flatMap((c) => [xPullStateId(c.id), followCursorId(c.id)]) } },
      select: { integrationId: true, lastRunAt: true },
    });
    const last = new Map(states.map((s) => [s.integrationId, s.lastRunAt]));
    const now = new Date();
    return {
      timeZone,
      stats: mine('stats'),
      follows: mine('follows'),
      clients,
      xChannels: channels.map((c) => ({
        ...c,
        stats: { lastAt: last.get(xPullStateId(c.id)) || null, nextAt: nextSlot(now, pullTimeFor(schedules, 'stats', c.customerId), timeZone) },
        follows: { lastAt: last.get(followCursorId(c.id)) || null, nextAt: nextSlot(now, pullTimeFor(schedules, 'follows', c.customerId), timeZone) },
      })),
    };
  }

  @Get('/')
  async report(@GetOrgFromRequest() org: Organization, @Query('from') from?: string, @Query('to') to?: string) {
    requireOrgAdmin(org);
    try {
      return await this._costs.report(org.id, from, to);
    } catch (e: any) {
      throw new HttpException(e?.message || 'Bad dates', 400);
    }
  }

  @Get('/export.csv')
  async csv(
    @GetOrgFromRequest() org: Organization,
    @Res() res: Response,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('daily') daily?: string
  ) {
    requireOrgAdmin(org);
    try {
      const { filename, body } = await this._costs.csv(org.id, from, to, daily === 'true');
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.send(body);
    } catch (e: any) {
      res.status(400).type('text/plain').send(e?.message || 'Bad dates');
    }
  }
}
