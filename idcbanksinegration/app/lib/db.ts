// import mysql2 from 'mysql2';
// import dotenv from 'dotenv';
// import { Sequelize } from 'sequelize-typescript';
// import { User } from '../models/internal/User';
// import { PaymentQueueRequest } from '../models/internal/PaymentQueueRequest';
// import { CashbookReceipt } from '../models/internal/CashbookReceipt';
// import { ProcessedTransaction } from '../models/internal/Processed_transactions';
// import { RequestActivity } from '../models/internal/RequestActivity';

dotenv.config();
// const host = process.env.DB_HOST ?? 'localhost';
// const port = Number(process.env.DB_PORT ?? 3306);
// const username = process.env.DB_USER ?? 'root';
// const password = process.env.DB_PASSWORD ?? '';
// const database = process.env.DB_NAME ?? 'host2host';

// // Prevent automatic sync on requests. Use syncDatabase() manually when needed.
// process.env.DB_SYNC = 'false';

// const sequelize = new Sequelize({
//   dialect: 'mysql',
//   dialectModule: mysql2,
//   host,
//   port,
//   username,
//   password,
//   database,
//   models: [User, PaymentQueueRequest, CashbookReceipt, ProcessedTransaction],
//   logging: false,
//   define: {
//     underscored: true,
//   },
// });

// export async function connectDatabase(): Promise<void> {
//   try {
//     await sequelize.authenticate();
//   } catch (error) {
//     console.error('Unable to connect to MySQL database:', error);
//     throw error;
//   }
// }

// export async function syncDatabase(): Promise<void> {
//   try {
//     await sequelize.authenticate();
//     if (process.env.DB_SYNC === 'true') {
//       await sequelize.sync({ alter: true });
//     }
//   } catch (error) {
//     console.error('Unable to sync MySQL database:', error);
//     throw error;
//   }
// }

// export default sequelize;




import mysql2 from 'mysql2';
import dotenv from 'dotenv';
import { Sequelize } from 'sequelize-typescript';
import { User } from '../models/internal/User';
import { PaymentQueueRequest } from '../models/internal/PaymentQueueRequest';
import { CashbookReceipt } from '../models/internal/CashbookReceipt';
import { ProcessedTransaction } from '../models/internal/Processed_transactions';
import { CashbookRequest } from '../models/internal/CashbookRequest';
import { AuditLog } from '../models/internal/AuditLog';
import { SourceAccount } from '../models/internal/SourceAccount';
import { VendorBankDetail } from '../models/internal/VendorBankDetail';
import { PaymentRecoveryAction } from '../models/internal/PaymentRecoveryAction';
import { ApprovalWorkflow } from '../models/internal/ApprovalWorkflow';
import { syncSchemaAddOnly } from './schemaSync';
import { widenPortalVendorStorage } from './portalVendorSchema';
import { BACKFILL_PAYMENT_PROCESSED_AT_SQL } from './paymentProcessedAt';
import { ZicbH2hPayment, ZicbH2hEvent, PaymentDispatchReservation, ZicbPrcnSequence } from '../models/internal/ZicbH2hPayment';

import { LoginOtpChallenge, LoginSmtpSettings } from '../models/internal/LoginOtp';

import { RequestActivity } from '../models/internal/RequestActivity';

dotenv.config();

const INTERNAL_MODELS = [
  ApprovalWorkflow,
  LoginOtpChallenge,
  RequestActivity,
  LoginSmtpSettings,
  VendorBankDetail,
  PaymentRecoveryAction,
  ZicbH2hPayment,
  PaymentDispatchReservation,
  ZicbPrcnSequence,
  ZicbH2hEvent,
  User,
  PaymentQueueRequest,
  CashbookReceipt,
  ProcessedTransaction,
  CashbookRequest,
  AuditLog,
  SourceAccount,
];

// Don't initialize at top level - use a variable to hold the instance
let sequelizeInstance: Sequelize | null = null;
let schemaSynced = false;
let connectionPromise: Promise<void> | null = null;
let connectionReady = false;

// Function to get or create the Sequelize instance
function getSequelizeInstance(): Sequelize {
  if (!sequelizeInstance) {
    // Only read env vars and create connection when first needed
    const host = process.env.DB_HOST ?? 'localhost';
    const port = Number(process.env.DB_PORT ?? 3306);
    const username = process.env.DB_USER ?? 'root';
    const password = process.env.DB_PASSWORD ?? '';
    const database = process.env.DB_NAME ?? 'host2host';

    console.log(`Initializing database connection to ${host}:${port}/${database} as ${username}`);
    
    sequelizeInstance = new Sequelize({
      dialect: 'mysql',
      dialectModule: mysql2,
      host,
      port,
      username,
      password,
      database,
      models: INTERNAL_MODELS,
      logging: false,
      define: {
        underscored: true,
      },
    });
  }
  return sequelizeInstance;
}

// Export a proxy that initializes lazily
const sequelize = new Proxy({} as Sequelize, {
  get(target, prop) {
    // When any property is accessed, initialize the real instance
    const instance = getSequelizeInstance();
    const value = instance[prop as keyof Sequelize];
    return typeof value === 'function' ? value.bind(instance) : value;
  }
});

async function ensureSchemaSynced(instance: Sequelize): Promise<void> {
  if (schemaSynced || process.env.DB_SYNC === 'false') {
    return;
  }

  // Add missing portal tables/columns, then apply the specific widening fix.
  await syncSchemaAddOnly(instance, INTERNAL_MODELS);
  await widenPortalVendorStorage(instance);
  try { await instance.query(BACKFILL_PAYMENT_PROCESSED_AT_SQL); }
  catch (error) {
    // Malformed historical metadata must not disable login or Sage reads.
    // New callbacks still record their dedicated immutable timestamp.
    console.warn('Historical payment receipt dates could not be backfilled; unknown dates remain unrecorded.',
      { errorName: error instanceof Error ? error.name : 'UnknownError' });
  }
  schemaSynced = true;
  console.log('Portal MySQL schema checks completed without data deletion');
}

export async function connectDatabase(): Promise<void> {
  if (connectionReady) {
    return;
  }

  if (connectionPromise) {
    return connectionPromise;
  }

  connectionPromise = (async () => {
    const instance = getSequelizeInstance();
    await instance.authenticate();
    await ensureSchemaSynced(instance);
    connectionReady = true;
    console.log('Database connection established successfully');
  })();

  try {
    await connectionPromise;
  } catch (error) {
    connectionPromise = null;
    connectionReady = false;
    console.error('Unable to connect to MySQL database:', error);
    throw error;
  }
}

export async function syncDatabase(): Promise<void> {
  try {
    const instance = getSequelizeInstance();
    await instance.authenticate();
    schemaSynced = false;
    await ensureSchemaSynced(instance);
    connectionReady = true;
  } catch (error) {
    console.error('Unable to sync MySQL database:', error);
    throw error;
  }
}

// Also export a function to get the raw instance if needed
export async function getSequelize(): Promise<Sequelize> {
  return getSequelizeInstance();
}

// For backward compatibility, but discourage direct import
export default sequelize;
