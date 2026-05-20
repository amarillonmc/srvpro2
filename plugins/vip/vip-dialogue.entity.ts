import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import { BaseTimeEntity } from '../../src/utility';

@Entity('vip_dialogue')
export class VipDialogueEntity extends BaseTimeEntity {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id!: string;

  @Index()
  @Column({ type: 'varchar', length: 128 })
  userKey!: string;

  @Index()
  @Column({ type: 'int' })
  cardCode!: number;

  @Column({ type: 'text' })
  text!: string;
}
