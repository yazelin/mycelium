// 測試程序的預載模組（node --import）：把盤點表核對掛到 Store 的 emit。只在測試啟用，正式程式不載這個檔。
// 執行：npm run test:core，或 node --import ./tests/core/helpers/op-check-hook.mjs --test …
// ref-inventory.test.mjs 有一條測試確認鉤子掛上了；沒用 --import 跑，那條會紅。
import { HANDLERS } from '../../../core/apply.mjs';
import { checkOp, spaceKind } from './op-check.mjs';

// 預載當下 apply.mjs 註冊的操作類型才核對；測試自己臨時註冊的示範類型（demo_*）不是正式操作，略過。
const REAL = new Set(Object.keys(HANDLERS));

globalThis.__myceliumOpCheck = (op, db) => {
  if (!REAL.has(op.type)) {
    if (/^demo_/.test(op.type)) return;
    throw new Error(`盤點表核對：沒註冊的操作類型 ${op.type}`);
  }
  const sp = op.type === 'create_space' ? { kind: op.data?.kind, time_axis: op.data?.timeAxis }
    : db.prepare('SELECT kind, time_axis FROM spaces WHERE id IS ?').get(op.space ?? null);
  checkOp(op, spaceKind(sp?.kind), sp?.time_axis ?? null);
};
