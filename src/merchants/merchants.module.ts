import { Module } from '@nestjs/common';
import { OrdersModule } from '../orders/orders.module';
import { SettingsModule } from '../settings/settings.module';
import { AuditLogModule } from '../audit_logs/audit_logs.module';
import { MerchantsService } from './merchants.service';
import { WebhooksService } from './webhooks.service';
import { MerchantAuthGuard } from './merchant-auth';
import { MerchantsController } from './merchants.controller';
import { MerchantApiController, MerchantAuthController, MerchantTrackController } from './merchant-api.controller';

@Module({
  imports: [OrdersModule, SettingsModule, AuditLogModule],
  controllers: [MerchantsController, MerchantAuthController, MerchantApiController, MerchantTrackController],
  providers: [MerchantsService, WebhooksService, MerchantAuthGuard],
})
export class MerchantsModule {}
