import { Op, literal } from 'sequelize';
import { currentDayMask } from './paymentDispatchSchedule';

export function dispatchEligibility(now = new Date()) {
  return {
    [Op.and]: [
      { [Op.or]: [{ dispatchNotBefore: null }, { dispatchNotBefore: { [Op.lte]: now } }] },
      literal(`(dispatch_weekdays IS NULL OR (dispatch_weekdays & ${currentDayMask(now)}) <> 0)`),
    ],
  };
}
