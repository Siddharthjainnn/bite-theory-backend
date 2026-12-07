import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Category } from './category.entity';
import { CreateCategoryDto } from './create-category.dto';
import { UpdateCategoryDto } from './update-category.dto';
import { BrandsService } from '../brands/brands.service';

function slugify(s: string): string {
  return s.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

@Injectable()
export class CategoriesService {
  constructor(
    @InjectRepository(Category)
    private readonly repo: Repository<Category>,
    private readonly brands: BrandsService,
  ) {}

  // GET /categories  — only active ones, for the menu/dropdown
  async findAll(req?: any) {
    const brandId = await this.brands.scope(req);
    return this.repo.find({ where: brandId == null ? {} : { brandId }, order: { sortOrder: 'ASC' } });
  }

  // GET /categories/:id
  async findOne(id: number) {
    const cat = await this.repo.findOne({ where: { id } });
    if (!cat) throw new NotFoundException(`Category ${id} not found`);
    return cat;
  }

  // POST /categories
  async create(dto: CreateCategoryDto, req?: any) {
    const brandId = dto.brandId ?? (await this.brands.forRequest(req)).id;
    await this.brands.get(brandId);
    const cat = this.repo.create({
      ...dto,
      brandId,
      slug: slugify(dto.name),
    });
    return this.repo.save(cat);
  }

  // PATCH /categories/:id
  async update(id: number, dto: UpdateCategoryDto) {
    const cat = await this.findOne(id);
    if (dto.brandId != null && Number(dto.brandId) !== Number(cat.brandId)) {
      const [{ n }] = await this.repo.query(`SELECT COUNT(*)::int AS n FROM products WHERE category_id = $1`, [id]);
      if (n > 0) throw new BadRequestException('Move this category\'s products first; a category and its dishes stay on one brand.');
    }
    Object.assign(cat, dto);
    if (dto.name) cat.slug = slugify(dto.name);
    return this.repo.save(cat);
  }

  // DELETE /categories/:id
  async remove(id: number) {
    const cat = await this.findOne(id);
    /* Bug #50: deleting a category that still has products throws a raw
       foreign-key error the admin sees as "unable to delete". Check first and
       give a clear, actionable message. */
    const [{ count }] = await this.repo.manager.query(
      `SELECT COUNT(*)::int AS count FROM products WHERE category_id = $1`, [id]);
    if (Number(count) > 0) {
      throw new BadRequestException(
        `This category has ${count} product(s). Move or delete those products first, then delete the category.`);
    }
    await this.repo.remove(cat);
    return { deleted: true, id };
  }
}