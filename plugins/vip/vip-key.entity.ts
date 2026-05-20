import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import { BaseTimeEntity } from '../../src/utility';

@Entity('vip_key')
export class VipKeyEntity extends BaseTimeEntity {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id!: string;

  @Index({ unique: true })
  @Column({ type: 'varchar', length: 30 })
  key!: string;

  @Index()
  @Column({ type: 'int' })
  type!: number;

  @Index()
  @Column({ type: 'boolean', default: false })
  isUsed = false;

  @Index()
  @Column({ type: 'varchar', length: 128, nullable: true })
  usedByKey?: string | null;

  toJSON() {
    return {
      key: this.key,
      type: this.type,
    };
  }
}
