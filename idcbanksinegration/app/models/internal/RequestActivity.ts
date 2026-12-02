import { Column, DataType, Model, PrimaryKey, Table } from 'sequelize-typescript';

@Table({ tableName: 'request_activity', timestamps: false, underscored: true, indexes: [{ fields: ['source', 'timestamp'] }] })
export class RequestActivity extends Model {
  @PrimaryKey @Column(DataType.STRING(64)) declare eventId: string;
  @Column(DataType.STRING(10)) declare source: string;
  @Column(DataType.STRING(128)) declare correlationId: string;
  @Column(DataType.STRING(24)) declare method: string;
  @Column(DataType.STRING(400)) declare path: string;
  @Column(DataType.INTEGER) declare status: number | null;
  @Column(DataType.BIGINT) declare durationMs: number;
  @Column(DataType.BIGINT) declare timestamp: number;
  @Column(DataType.TEXT) declare payload: string | null;
}
