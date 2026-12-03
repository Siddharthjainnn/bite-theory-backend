import { Module } from '@nestjs/common';
import { IncentivesService } from './incentives.service';
import { IncentivesController } from './incentives.controller';

/** Rider incentive schemes, bonus ledger and weekly payouts. */
@Module({
  controllers: [IncentivesController],
  providers: [IncentivesService],
  exports: [IncentivesService],
})
export class IncentivesModule {}
