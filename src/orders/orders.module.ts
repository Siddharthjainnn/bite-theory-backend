import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Order } from './order.entity';
import { OrderStatusHistory } from './order-status-history.entity';
import { OrdersService } from './orders.service';
import { OrdersController } from './orders.controller';
import { RazorpayService } from './razorpay.service';
import { MailService } from '../common/mail.service';
import { SettingsModule } from '../settings/settings.module';
import { ThaliModule } from '../thali/thali.module';
import { ScratchModule } from '../scratch/scratch.module';
import { FlashModule } from '../flash/flash.module';
import { DeliveryPartnerModule } from '../delivery_partners/delivery_partners.module';
import { EtaModule } from '../delivery/eta.module';
import { NotifyModule } from '../notify/notify.module';
import { IncentivesModule } from '../incentives/incentives.module';
import { RiderPayModule } from '../riderpay/riderpay.module';

@Module({
  imports: [TypeOrmModule.forFeature([Order, OrderStatusHistory]), SettingsModule, ThaliModule,
    ScratchModule, FlashModule, DeliveryPartnerModule, EtaModule, NotifyModule, IncentivesModule, RiderPayModule],
  controllers: [OrdersController],
  providers: [OrdersService, RazorpayService, MailService],
  exports: [OrdersService], // DeliveryModule drives trips through the same state machine
})
export class OrdersModule {}