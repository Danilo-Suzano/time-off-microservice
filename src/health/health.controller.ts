import { Controller, Get } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

@Controller('v1')
export class HealthController {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  @Get('health')
  health() {
    return { status: 'ok', uptime: process.uptime() };
  }

  @Get('ready')
  async ready() {
    const dbOk = this.dataSource.isInitialized;
    try {
      if (dbOk) await this.dataSource.query('SELECT 1');
    } catch {
      return { status: 'unready', db: false };
    }
    return { status: 'ready', db: dbOk };
  }
}
