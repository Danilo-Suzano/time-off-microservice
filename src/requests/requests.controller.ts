import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { Balance } from '../domain/entities';
import { RequestStatus } from '../domain/enums/request-status.enum';
import { IdempotencyService } from '../idempotency/idempotency.service';
import { CreateRequestDto } from './dto/create-request.dto';
import { RequestResponseDto } from './dto/request-response.dto';
import { RequestsService } from './requests.service';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

@Controller('v1')
export class RequestsController {
  constructor(
    private readonly service: RequestsService,
    private readonly idempotency: IdempotencyService,
    @InjectRepository(Balance) private readonly balances: Repository<Balance>,
  ) {}

  @Post('requests')
  @HttpCode(HttpStatus.ACCEPTED)
  async create(
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() dto: CreateRequestDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    if (!idempotencyKey) {
      throw new BadRequestException({
        error: { code: 'IDEMPOTENCY_KEY_REQUIRED', message: 'Idempotency-Key header required' },
      });
    }

    const cached = await this.idempotency.lookup(idempotencyKey, dto);
    if (cached) {
      res.status(cached.status);
      return cached.body;
    }

    const req = await this.service.create(dto, idempotencyKey);
    const bal = await this.balances.findOne({ where: { id: req.balanceId } });
    const estimate = bal ? bal.availableDays - bal.pendingDays : undefined;
    const body = RequestResponseDto.from(req, estimate);

    await this.idempotency.store(idempotencyKey, dto, {
      status: HttpStatus.ACCEPTED,
      body,
    });
    return body;
  }

  @Get('requests/:id')
  async getById(@Param('id') id: string) {
    const req = await this.service.findById(id);
    return RequestResponseDto.from(req);
  }

  @Get('employees/:employeeId/requests')
  async listByEmployee(
    @Param('employeeId') employeeId: string,
    @Query('status') status?: RequestStatus,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    const { items, nextCursor } = await this.service.listByEmployee(employeeId, {
      status,
      from,
      to,
      limit: limit ? Number(limit) : undefined,
      cursor,
    });
    return {
      items: items.map((r) => RequestResponseDto.from(r)),
      nextCursor,
    };
  }

  @Post('requests/:id/cancel')
  async cancel(@Param('id') id: string) {
    const req = await this.service.cancel(id);
    return RequestResponseDto.from(req);
  }
}
