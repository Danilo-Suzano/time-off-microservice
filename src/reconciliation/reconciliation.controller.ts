import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query } from '@nestjs/common';
import { DiscrepancyResolution } from '../domain/enums/classification.enum';
import { BatchPayload, ReconciliationService } from './reconciliation.service';

@Controller('v1')
export class ReconciliationController {
  constructor(private readonly service: ReconciliationService) {}

  @Post('hcm/batch-balances')
  @HttpCode(HttpStatus.ACCEPTED)
  async ingestBatch(@Body() payload: BatchPayload) {
    const run = await this.service.ingestBatch(payload);
    return {
      runId: run.id,
      status: run.status,
      rowsCompared: run.rowsCompared,
      discrepanciesFound: run.discrepanciesFound,
    };
  }

  @Get('admin/reconciliation/runs')
  async listRuns(@Query('limit') limit?: string) {
    const runs = await this.service.listRuns(limit ? Number(limit) : 50);
    return { items: runs };
  }

  @Get('admin/reconciliation/runs/:id')
  async getRun(@Param('id') id: string) {
    const { run, discrepancies } = await this.service.getRun(id);
    return { run, discrepancies };
  }

  @Post('admin/discrepancies/:id/resolve')
  async resolveDiscrepancy(
    @Param('id') id: string,
    @Body() body: { resolution: DiscrepancyResolution },
  ) {
    return this.service.resolveDiscrepancy(id, body.resolution);
  }
}
