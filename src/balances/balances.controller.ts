import { Controller, Get, HttpException, HttpStatus, Param, Post, Res } from '@nestjs/common';
import type { Response } from 'express';
import { BalancesService } from './balances.service';
import { BalanceResponseDto } from './dto/balance-response.dto';

@Controller('v1')
export class BalancesController {
  constructor(private readonly service: BalancesService) {}

  @Get('employees/:employeeId/balances')
  async listByEmployee(@Param('employeeId') employeeId: string) {
    const balances = await this.service.listByEmployee(employeeId);
    return {
      employeeId,
      balances: balances.map(BalanceResponseDto.from),
    };
  }

  @Get('balances/:balanceId')
  async getById(@Param('balanceId') id: string) {
    const b = await this.service.findById(id);
    return BalanceResponseDto.from(b);
  }

  @Post('balances/:balanceId/refresh')
  async refresh(@Param('balanceId') id: string, @Res({ passthrough: true }) res: Response) {
    try {
      const b = await this.service.refreshFromHcm(id);
      return BalanceResponseDto.from(b);
    } catch (err) {
      const e = err as Error & { status?: number; retryAfter?: number };
      if (e.status === 429) {
        res.setHeader('Retry-After', String(e.retryAfter ?? 60));
        throw new HttpException(
          { error: { code: 'RATE_LIMITED', message: 'Refresh rate limit exceeded' } },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      throw err;
    }
  }
}
