import {
  Controller, Get, Post, Patch, Delete, Param, Body, ParseIntPipe, Req,
} from '@nestjs/common';
import { Request } from 'express';
import { BrandsService } from '../brands/brands.service';
import { Throttle } from '@nestjs/throttler';
import { CouponService } from './coupons.service';
import { ValidateCouponDto } from './validate-coupon.dto';
import { CreateCouponDto } from './create-coupon.dto';
import { UpdateCouponDto } from './update-coupon.dto';

@Controller('coupons')
export class CouponController {
  constructor(private readonly service: CouponService, private readonly brands: BrandsService) {}

  @Get()
  findAll() {
    return this.service.findAll();
  }

  /** Customer-facing: validate a code against a cart subtotal. */
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Post('validate')
  async validate(@Body() dto: ValidateCouponDto, @Req() req: Request) {
    return this.service.validate(dto.code, dto.subtotal, dto.userId, (await this.brands.forRequest(req)).id);
  }

  @Get(':id')
  findOne(@Param('id', ParseIntPipe) id: number) {
    return this.service.findOne(id);
  }

  @Post()
  create(@Body() dto: CreateCouponDto) {
    return this.service.create(dto);
  }

  @Patch(':id')
  update(@Param('id', ParseIntPipe) id: number, @Body() dto: UpdateCouponDto) {
    return this.service.update(id, dto);
  }

  @Delete(':id')
  remove(@Param('id', ParseIntPipe) id: number) {
    return this.service.remove(id);
  }
}
