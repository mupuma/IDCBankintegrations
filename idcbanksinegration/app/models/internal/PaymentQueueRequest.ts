import {
  Model,
  Table,
  Column,
  DataType,
  PrimaryKey,
  AutoIncrement,
  AllowNull,
} from 'sequelize-typescript';

interface PaymentQueueRequestAttributes {
  id: number;
  queueId: string;
  paymentId: string;
  bankCode: string;
  sourceBank?: string | null;
  paymentPayload: string;
  approvalSnapshot?: string | null;
  approvalMailNextAt?: Date | null;
  dispatchNotBefore?: Date | null;
  dispatchWeekdays?: number | null;
  status: string;
  attempts: number;
  lastError?: string;
  responsePayload?: string;
  lockedBy?: string | null;
  lockedAt?: Date | null;
  claimedAt?: Date | null;
  processedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

interface PaymentQueueRequestCreationAttributes extends Omit<PaymentQueueRequestAttributes, 'id' | 'createdAt' | 'updatedAt'> {
  id?: number;
}

@Table({
  tableName: 'payment_queue_requests',
  timestamps: true,
  underscored: true,
})
export class PaymentQueueRequest extends Model<PaymentQueueRequest, PaymentQueueRequestCreationAttributes> {
  @PrimaryKey
  @AutoIncrement
  @Column({
    type: DataType.BIGINT,
    field: 'id',
    allowNull: false,
    autoIncrement: true,
  })
  declare id: number;

  @Column({
    type: DataType.STRING(100),
    field: 'queue_id',
    allowNull: false,
    unique: true,
  })
  declare queueId: string;

  @Column({
    type: DataType.STRING(100),
    field: 'payment_id',
    allowNull: false,
  })
  declare paymentId: string;

  @Column({
    type: DataType.STRING(20),
    field: 'bank_code',
    allowNull: false,
  })
  declare bankCode: string;

  @AllowNull
  @Column({
    type: DataType.STRING(100),
    field: 'source_bank',
    allowNull: true,
  })
  declare sourceBank?: string;

  @Column({
    type: DataType.TEXT,
    field: 'payment_payload',
    allowNull: false,
  })
  declare paymentPayload: string;

  @Column({ type: DataType.TEXT('long'), allowNull: true })
  declare approvalSnapshot: string | null;

  @Column({ type: DataType.DATE(3), allowNull: true })
  declare approvalMailNextAt: Date | null;

  @Column({ type: DataType.DATE(3), allowNull: true })
  declare dispatchNotBefore: Date | null;

  @Column({ type: DataType.INTEGER, allowNull: true })
  declare dispatchWeekdays: number | null;

  @Column({
    type: DataType.STRING(32),
    field: 'status',
    allowNull: false,
  })
  declare status: string;

  @Column({
    type: DataType.INTEGER,
    field: 'attempts',
    allowNull: false,
    defaultValue: 0,
  })
  declare attempts: number;

  @AllowNull
  @Column({
    type: DataType.TEXT,
    field: 'last_error',
    allowNull: true,
  })
  declare lastError?: string;

  @AllowNull
  @Column({
    type: DataType.TEXT,
    field: 'response_payload',
    allowNull: true,
  })
  declare responsePayload?: string;

  @AllowNull
  @Column({
    type: DataType.STRING(100),
    field: 'locked_by',
    allowNull: true,
  })
  declare lockedBy?: string;

  @AllowNull
  @Column({
    type: DataType.DATE,
    field: 'locked_at',
    allowNull: true,
  })
  declare lockedAt?: Date;

  @AllowNull
  @Column({
    type: DataType.DATE,
    field: 'claimed_at',
    allowNull: true,
  })
  declare claimedAt?: Date;

  @AllowNull
  @Column({ type: DataType.DATE(3), field: 'processed_at', allowNull: true })
  declare processedAt?: Date | null;
}
