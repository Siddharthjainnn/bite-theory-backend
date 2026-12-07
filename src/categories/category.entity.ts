import {
  Entity, PrimaryGeneratedColumn, Column,
  CreateDateColumn, UpdateDateColumn,
} from 'typeorm';

@Entity('categories')
export class Category {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id!: number;

  @Column({ type: 'varchar' })
  name!: string;

  @Column({ type: 'text', nullable: true })
  description!: string;

  @Column({ type: 'varchar' })
  slug!: string;

  @Column({ type: 'text', nullable: true })
  image!: string;

  @Column({ name: 'sort_order', type: 'int', default: 0 })
  sortOrder!: number;

  @Column({ name: 'is_active', type: 'boolean', default: true })
  isActive!: boolean;

  /* featured categories get their own section at the top of the home page */
  @Column({ type: 'boolean', default: false })
  featured!: boolean;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;
  /* multi-brand: 1 = Bites Theory, 2 = Pearl Platter (migrations/2026-12-14-brands.sql) */
  @Column({ name: 'brand_id', type: 'smallint', default: 1 })
  brandId!: number;
}
