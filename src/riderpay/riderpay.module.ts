import { Module } from '@nestjs/common';
import { RiderPayController } from './riderpay.controller';
import { RiderPayService } from './riderpay.service';

/** Daily rider pay (RazorpayX), cash netting, UPI and counter cash deposits. */
@Module({
  controllers: [RiderPayController],
  providers: [RiderPayService],
  exports: [RiderPayService],
})
export class RiderPayModule {}
