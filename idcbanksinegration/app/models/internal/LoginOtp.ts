import { Column, DataType, Model, PrimaryKey, Table } from 'sequelize-typescript';

@Table({ tableName: 'login_smtp_settings', timestamps: false })
export class LoginSmtpSettings extends Model {
  @PrimaryKey @Column(DataType.BIGINT)
  declare id: number;

  @Column(DataType.TEXT)
  declare configuration: string;

  @Column(DataType.BOOLEAN)
  declare enabled: boolean;
}
