import {
  Controller, Get, Post, Patch, Delete, Param, Body, ParseIntPipe, Req,
} from '@nestjs/common';
import { Request } from 'express';
import { BannerService } from './banners.service';
import { CreateBannerDto } from './create-banner.dto';
import { UpdateBannerDto } from './update-banner.dto';

@Controller('banners')
export class BannerController {
  constructor(private readonly service: BannerService) {}

  /** This brand's banners (?brand=all for every brand). */
  @Get()
  findAll(@Req() req: Request) {
    return this.service.findAll(req);
  }

  @Get(':id')
  findOne(@Param('id', ParseIntPipe) id: number) {
    return this.service.findOne(id);
  }

  @Post()
  create(@Body() dto: CreateBannerDto, @Req() req: Request) {
    return this.service.create(dto, req);
  }

  @Patch(':id')
  update(@Param('id', ParseIntPipe) id: number, @Body() dto: UpdateBannerDto) {
    return this.service.update(id, dto);
  }

  @Delete(':id')
  remove(@Param('id', ParseIntPipe) id: number) {
    return this.service.remove(id);
  }
}
