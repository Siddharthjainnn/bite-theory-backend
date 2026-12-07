import { Body, Controller, Get, Param, ParseIntPipe, Patch, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { AdminAuthGuard, Roles } from '../common/admin-auth.guard';
import { SettingsService } from '../settings/settings.service';
import { BrandsService } from './brands.service';

/**
 * /api/brands
 *   GET  /            PUBLIC: the brands (for the websites' footers and the admin switcher)
 *   GET  /current     PUBLIC: the brand this request is for (domain / ?brand=), with its home-page settings
 *   PATCH /:id        admin: name, tagline, contacts, domains, status, home-page settings
 */
@Controller('brands')
export class BrandsController {
  constructor(private readonly brands: BrandsService, private readonly settings: SettingsService) {}

  @Get()
  async list() {
    return (await this.brands.list()).filter((b) => b.status !== 'hidden').map((b) => this.brands.publicView(b));
  }

  @Get('current')
  async current(@Req() req: Request) {
    const b = await this.brands.forRequest(req);
    const store = await this.settings.get();
    return { ...this.brands.publicView(b), storefrontConfig: this.brands.storefront(b, store.storefrontConfig) };
  }

  @UseGuards(AdminAuthGuard)
  @Get('admin/all')
  async all() {
    const store = await this.settings.get();
    return (await this.brands.list(true)).map((b) => ({
      ...this.brands.publicView(b), domains: b.domains, templatePrefix: b.templatePrefix,
      storefrontConfig: this.brands.storefront(b, store.storefrontConfig),
    }));
  }

  @UseGuards(AdminAuthGuard)
  @Roles('super_admin')
  @Patch(':id')
  async update(@Param('id', ParseIntPipe) id: number, @Body() body: Record<string, unknown>) {
    const b = await this.brands.update(id, body || {});
    const store = await this.settings.get();
    return { ...this.brands.publicView(b), domains: b.domains, storefrontConfig: this.brands.storefront(b, store.storefrontConfig) };
  }
}
