import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Banner } from './banner.entity';
import { CreateBannerDto } from './create-banner.dto';
import { UpdateBannerDto } from './update-banner.dto';
import { BrandsService } from '../brands/brands.service';

@Injectable()
export class BannerService {
  constructor(
    @InjectRepository(Banner)
    private readonly repo: Repository<Banner>,
    private readonly brands: BrandsService,
  ) {}

  async findAll(req?: any) {
    const brandId = await this.brands.scope(req);
    return this.repo.find({ where: brandId == null ? {} : { brandId }, order: { id: 'DESC' } });
  }

  async findOne(id: number) {
    const item = await this.repo.findOne({ where: { id } });
    if (!item) throw new NotFoundException('Banner not found');
    return item;
  }

  async create(dto: CreateBannerDto, req?: any) {
    const brandId = dto.brandId ?? (await this.brands.forRequest(req)).id;
    const item = this.repo.create({ ...(dto as Partial<Banner>), brandId });
    return this.repo.save(item);
  }

  async update(id: number, dto: UpdateBannerDto) {
    await this.findOne(id);
    await this.repo.update(id, dto as Partial<Banner>);
    return this.findOne(id);
  }

  async remove(id: number) {
    const item = await this.findOne(id);
    await this.repo.remove(item);
    return { deleted: true, id };
  }
}
