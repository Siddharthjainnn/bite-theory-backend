import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In } from 'typeorm';
import { Product } from './product.entity';
import { AuditService } from '../audit_logs/audit.service';
import { BrandsService } from '../brands/brands.service';
import { CreateProductDto } from './create-product.dto';
import { UpdateProductDto } from './update-product.dto';

/* pg returns numeric as a string; the storefront wants numbers or null */
const num = (v: unknown) => (v === null || v === undefined || v === '' ? null : Number(v));
function appPrices(p: Product) {
  return {
    zomatoPrice: num(p.zomatoPrice),
    swiggyPrice: num(p.swiggyPrice),
    toingPrice: num(p.toingPrice),
  };
}

function slugify(s: string): string {
  return s.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

@Injectable()
export class ProductsService {
  constructor(
    @InjectRepository(Product)
    private readonly repo: Repository<Product>,
    private readonly audit: AuditService,
    private readonly brands: BrandsService,
  ) {}

  /** A product's category must be on the same brand's menu. */
  private async checkCategory(categoryId: number | undefined, brandId: number) {
    if (categoryId == null) return;
    const [c] = await this.repo.query(`SELECT brand_id FROM categories WHERE id = $1`, [categoryId]);
    if (!c) throw new BadRequestException('That category does not exist.');
    if (Number(c.brand_id) !== Number(brandId)) {
      throw new BadRequestException('That category belongs to the other brand. Pick a category from this brand\'s menu.');
    }
  }

  /**
   * Bug #19: an offer must be a deliberate, valid discount. Normalize the
   * offerPrice so the storefront can never show a phantom "% OFF":
   *  - offerPrice <= 0  → treated as "no offer" (null)
   *  - offerPrice >= price → rejected (an offer can't be >= the base price)
   */
  private normalizeOffer(dto: { price?: number; offerPrice?: number | null }, basePrice?: number) {
    const price = dto.price ?? basePrice;
    if (dto.offerPrice != null) {
      if (dto.offerPrice <= 0) {
        dto.offerPrice = null;
      } else if (price != null && dto.offerPrice >= price) {
        throw new BadRequestException('Offer price must be lower than the base price');
      }
    }
  }

  // GET /products — storefront listing. Returns active + out-of-stock items
  // (out-of-stock show greyed as "Sold out"); inactive items are hidden entirely.
  async findAll(req?: any) {
    const brandId = await this.brands.scope(req);
    const products = await this.repo.find({
      where: brandId == null
        ? { status: In(['active', 'out_of_stock']) }
        : { status: In(['active', 'out_of_stock']), brandId },
      order: { sortOrder: 'ASC', id: 'ASC' },
    });
    const inv = await this.repo.query(
      `SELECT product_id, quantity, stock_status FROM inventory`);
    const by = new Map<number, any>(inv.map((r: any) => [Number(r.product_id), r]));
    return products.map((p) => {
      const row = by.get(Number(p.id));
      // an item is sold out if EITHER its product status or its inventory says so
      const soldOut = p.status === 'out_of_stock' || row?.stock_status === 'out_of_stock';
      return {
        ...p,
        ...appPrices(p),
        stockStatus: soldOut ? 'out_of_stock' : (row?.stock_status || 'in_stock'),
        stockQty: row ? Number(row.quantity) : null,
      };
    });
  }

  // GET /products/:id
  async findOne(id: number) {
    const product = await this.repo.findOne({ where: { id } });
    if (!product) throw new NotFoundException(`Product ${id} not found`);
    return product;
  }

  // POST /products
  async create(dto: CreateProductDto, req?: any) {
    this.normalizeOffer(dto as any);
    /* a dish belongs to its category's brand */
    const [cat] = await this.repo.query(`SELECT brand_id FROM categories WHERE id = $1`, [dto.categoryId]);
    const brandId = dto.brandId ?? (cat ? Number(cat.brand_id) : (await this.brands.forRequest(req)).id);
    await this.brands.get(brandId);
    await this.checkCategory(dto.categoryId, brandId);
    const product = this.repo.create({
      ...dto,
      brandId,
      slug: slugify(dto.name),
    });
    return this.repo.save(product);
  }

  // PATCH /products/:id
  async update(id: number, dto: UpdateProductDto, req?: any) {
    const product = await this.findOne(id);
    this.normalizeOffer(dto as any, Number(product.price));
    /* the dish follows its category: moving it to the other brand's category moves it to that brand */
    if ((dto as any).categoryId != null && (dto as any).brandId == null) {
      const [cat] = await this.repo.query(`SELECT brand_id FROM categories WHERE id = $1`, [(dto as any).categoryId]);
      if (cat) (dto as any).brandId = Number(cat.brand_id);
    }
    if ((dto as any).brandId != null && Number((dto as any).brandId) !== Number(product.brandId)) {
      await this.brands.get(Number((dto as any).brandId));
    }
    await this.checkCategory((dto as any).categoryId ?? (((dto as any).brandId != null) ? product.categoryId : undefined),
      Number((dto as any).brandId ?? product.brandId));

    /* Audit BEFORE mutating: a price drop from ₹250 to ₹1 is the single most
       damaging edit in this system and it used to leave no trace at all. */
    const before = { ...product };
    Object.assign(product, dto);
    // Only regenerate the slug when the name actually changed, keeping it unique
    // so an edit can never collide with another product's slug (which 500'd).
    if (dto.name && slugify(dto.name) !== product.slug) {
      const base = slugify(dto.name);
      let candidate = base;
      let n = 1;
      while (true) {
        const clash = await this.repo.findOne({ where: { slug: candidate } });
        if (!clash || clash.id === product.id) break;
        candidate = `${base}-${++n}`;
      }
      product.slug = candidate;
    }
    const saved = await this.repo.save(product);

    await this.audit.logUpdate('products', id, before, dto as any, req,
      ['name', 'price', 'offerPrice', 'status', 'categoryId', 'isTodaysSpecial', 'isVeg',
       'zomatoPrice', 'swiggyPrice', 'toingPrice']);
    return saved;
  }

  // DELETE /products/:id
  async remove(id: number, req?: any) {
    const product = await this.findOne(id);
    await this.repo.remove(product);
    await this.audit.log('product.delete', 'products', id,
      { name: product.name, price: product.price }, req);
    return { deleted: true, id };
  }
}
