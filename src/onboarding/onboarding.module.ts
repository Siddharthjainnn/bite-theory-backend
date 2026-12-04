import { Module } from '@nestjs/common';
import { AuditLogModule } from '../audit_logs/audit_logs.module';
import { OnboardingController } from './onboarding.controller';
import { OnboardingService } from './onboarding.service';

/** Admin-run rider onboarding with encrypted KYC documents. */
@Module({
  imports: [AuditLogModule],
  controllers: [OnboardingController],
  providers: [OnboardingService],
})
export class OnboardingModule {}
