import { Column, Entity, Index, PrimaryColumn } from 'typeorm';
import { BaseTimeEntity } from '../../src/utility';

@Entity('vip_user')
export class VipUserEntity extends BaseTimeEntity {
  @PrimaryColumn({ type: 'varchar', length: 128 })
  key!: string;

  @Index()
  @Column({ type: 'timestamp', nullable: true })
  vipExpireDate?: Date | null;

  @Column({ type: 'text', nullable: true })
  words?: string | null;

  @Column({ type: 'text', nullable: true })
  victory?: string | null;

  isVip(now = new Date()) {
    return !!this.vipExpireDate && this.vipExpireDate.getTime() > now.getTime();
  }
}
