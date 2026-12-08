// ============================================================
// CRM BĐS — Data Access Facade
//
// Import point duy nhất cho mọi API route.
// Routes to PostgreSQL khi module flag được bật,
// fallback về Google Sheets khi flag tắt.
//
// API routes: thay '@/lib/google-sheets' → '@/lib/data-access'
// ============================================================

import { unstable_cache, revalidateTag } from 'next/cache';
import * as GS from './google-sheets';
import { isPostgresEnabled, isStackingConfigPgReadsEnabled } from './db/feature-flags';
import { isShadowWriteEnabled } from './db/shadow-write-flags';
import { cached, invalidate } from './mem-cache';
import { readStackingConfigMirror, upsertStackingConfigMirror, deleteStackingConfigMirror } from './stacking-config-mirror';
import {
  getEmployeeRepository,
  getCustomerRepository,
  getPipelineRepository,
  getProjectRepository,
  getCrmTaskRepository,
  getContractRepository,
  getAttendanceOutsideRepository,
  getPayrollRepository,
} from './repository';
import type { CustomerAssignmentFields, CustomerDashboardSummary, CustomerDedupFields, PipelineCustomerRefFields, PipelineStatusFields } from './repository';
import { toAssignmentFields, toDashboardSummary, toDedupFields } from './khach-hang-list-query';
import type {
  NhanVien, KhachHang, Pipeline, DuAn,
  CongViec, HopDong, ChamCongNgoai,
} from './types';

// ── Re-export all types from google-sheets ────────────────────
export type * from './google-sheets';

// ── Vercel Data Cache wrappers (survive cold starts) ─────────
// unstable_cache stores results in Vercel's shared Data Cache,
// not in process memory — so they outlive container restarts.
const _pgNhanVien  = unstable_cache(() => getEmployeeRepository().findAll(),  ['nv'],  { revalidate: 60,  tags: ['nv']  });
const _pgKhachHang = unstable_cache(() => getCustomerRepository().findAll(),  ['kh'],  { revalidate: 30,  tags: ['kh']  });
// NEON_TRANSFER_AUDIT P0 — narrow projections of KhachHang for crm-access/
// dashboard (xem getKhachHangCrmAccessFields/getKhachHangDashboardSummary
// bên dưới). Payload nhỏ hơn nhiều so với _pgKhachHang (full 48 cột, gồm
// text lịch sử không giới hạn độ dài) nên unstable_cache ở đây thực sự ghi
// được (không rơi vào giới hạn >2MB/item đã audit chứng minh với _pgKhachHang).
const _pgKhachHangAssignmentFields = unstable_cache(() => getCustomerRepository().findAssignmentFields(), ['kh-assignment-fields'], { revalidate: 30, tags: ['kh'] });
const _pgKhachHangDashboardSummary = unstable_cache(() => getCustomerRepository().findDashboardSummary(), ['kh-dashboard-summary'], { revalidate: 30, tags: ['kh'] });
// IMPORT_DUPLICATE_CHECK_P0 — cùng revalidate 30s với _pgKhachHang (hàm full-
// shape cũ mà Import Excel từng gọi) — giữ NGUYÊN đặc tính "staleness tối đa
// 30s" đã có từ trước (KHÔNG phải rủi ro mới), chỉ giảm số cột/row width.
const _pgKhachHangDedupFields      = unstable_cache(() => getCustomerRepository().findDedupFields(),      ['kh-dedup-fields'],      { revalidate: 30, tags: ['kh'] });
const _pgPipeline  = unstable_cache(() => getPipelineRepository().findAll(),  ['pl'],  { revalidate: 30,  tags: ['pl']  });
// IMPORT_BATCH_P1 — narrow projection của Pipeline (chỉ id_khach_hang), cùng
// tag 'pl' với _pgPipeline nên addPipeline/updatePipeline/deletePipeline vẫn
// invalidate cache này như cũ (xem revalidateTag('pl', {}) ở các hàm write
// Pipeline bên dưới) — KHÔNG có invalidation path mới nào phải thêm.
const _pgPipelineCustomerRefFields = unstable_cache(() => getPipelineRepository().findCustomerRefs(), ['pl-customer-ref-fields'], { revalidate: 30, tags: ['pl'] });
// BANG_HANG_PIPELINE_P2 — narrow projection của Pipeline (ma_can/giai_doan/
// id_du_an) cho buildPipelineStatusMap (api/stacking/route.ts), cùng tag 'pl'
// với _pgPipeline nên addPipeline/updatePipeline/deletePipeline vẫn invalidate
// cache này như cũ — KHÔNG có invalidation path mới nào phải thêm.
const _pgPipelineStatusFields = unstable_cache(() => getPipelineRepository().findStatusFields(), ['pl-status-fields'], { revalidate: 30, tags: ['pl'] });
const _pgCongViec  = unstable_cache(() => getCrmTaskRepository().findAll(),   ['cv'],  { revalidate: 30,  tags: ['cv']  });
const _pgHopDong   = unstable_cache(() => getContractRepository().findAll(),  ['hd'],  { revalidate: 60,  tags: ['hd']  });
const _pgDuAn      = unstable_cache(() => getProjectRepository().findAll(),   ['da'],  { revalidate: 120, tags: ['da']  });

// ── Auto-fallback helper ──────────────────────────────────────
// Nếu PG throw → log lỗi → tự về GS, user không bị ảnh hưởng.
// Vercel logs sẽ hiện [PG:module:fn] để alert.
async function withPgFallback<T>(
  module: string,
  fn: string,
  pgCall: () => Promise<T>,
  gsCall: () => Promise<T>,
): Promise<T> {
  try {
    return await pgCall();
  } catch (e) {
    console.error(
      `[PG:${module}:${fn}] error, falling back to GS:`,
      e instanceof Error ? e.message : e,
    );
    return gsCall();
  }
}

// ── Pass-through: functions không có trong repository layer ──
// Luôn dùng Google Sheets, không phụ thuộc feature flag

// HRM — complex/special ops
export const syncManagerFromHrFile    = GS.syncManagerFromHrFile;
export const syncEmployeesFromHrFile  = GS.syncEmployeesFromHrFile;
export const backfillNhanVienIds      = GS.backfillNhanVienIds;
export const getManagerForEmployee    = GS.getManagerForEmployee;
export const getContractDatesFromHrFile = GS.getContractDatesFromHrFile;

// CRM — stacking (chưa có PG model)
//
// Root cause đã audit (GOOGLE_SHEETS_READ_AMPLIFICATION_ROOT_CAUSE_PROVEN) —
// TRƯỚC ĐÂY 5 hàm dưới đây là pass-through TRẦN (khác hẳn getPipeline/getDuAn/
// v.v. ở dưới, vốn đã bọc `cached()` từ lâu) — MỖI lần chọn dự án/mở Bảng
// hàng đều đọc THẬT từ Google Sheets, KHÔNG có bảo vệ nào trước việc gọi lặp
// lại đúng cùng 1 dữ liệu trong thời gian ngắn (VD chọn lại đúng dự án vừa
// xem, hoặc 2 request gần như đồng thời do race/re-render). Bọc `cached()`
// (đã nâng cấp — chia sẻ Promise ĐANG CHẠY, không chỉ cache kết quả xong, xem
// mem-cache.ts) — TTL ngắn (20-30s), đủ giảm áp lực quota mà vẫn phản ánh
// thay đổi gần như ngay. Cache KEY BẮT BUỘC gồm ĐỦ tham số ảnh hưởng tới kết
// quả (sheetId + tab/project/tower + visibleColumns) — 2 dự án/sheet khác
// nhau KHÔNG BAO GIỜ dùng chung 1 key, tránh trộn nhầm dữ liệu.
//
// `probeStackingSheet` CỐ Ý KHÔNG cache — đây là bước Admin bấm "Kiểm tra"
// để xác nhận NGAY kết nối/tab hiện có của 1 Sheet (VD sau khi vừa đổi Sheet
// ID hoặc đổi tên tab bên ngoài) — cần độ mới tuyệt đối, không phải dữ liệu
// "không cần fresh ngay" theo đúng tinh thần yêu cầu.
//
// Key builder export riêng để API route (`/api/stacking`) gọi `invalidate()`
// ĐÚNG key này khi User bấm "Làm mới" thủ công (`?refresh=1`) — bắt buộc
// dùng LẠI cùng 1 công thức, không viết lại lần 2 (tránh lệch key).
export const stackingListRowsCacheKey = (sheetId: string, tab: string, visibleColumns?: readonly string[]) =>
  `gs:stacking_list:${sheetId}:${tab}:${(visibleColumns ?? []).join('|')}`;
export const stackingUnitsCacheKey = (sheetId: string, project: string, tower: string) =>
  `gs:stacking_units:${sheetId}:${project}:${tower}`;
export const stackingSheetListCacheKey = (sheetId: string, projectCode?: string) =>
  `gs:stacking_sheets:${sheetId}:${projectCode ?? ''}`;

export function getStackingSheetList(sheetId: string, projectCode?: string) {
  return cached(stackingSheetListCacheKey(sheetId, projectCode), 30_000, () => GS.getStackingSheetList(sheetId, projectCode));
}
export function getStackingUnits(sheetId: string, project: string, tower: string) {
  return cached(stackingUnitsCacheKey(sheetId, project, tower), 20_000, () => GS.getStackingUnits(sheetId, project, tower));
}
export function getStackingListRows(sheetId: string, tab: string, visibleColumns?: readonly string[]) {
  return cached(stackingListRowsCacheKey(sheetId, tab, visibleColumns), 20_000, () => GS.getStackingListRows(sheetId, tab, visibleColumns));
}
export function getStackingListColumns(sheetId: string, tab: string) {
  return cached(`gs:stacking_columns:${sheetId}:${tab}`, 20_000, () => GS.getStackingListColumns(sheetId, tab));
}
export const probeStackingSheet        = GS.probeStackingSheet;

// PROPOSED — audit STACKING_CONFIG_QUOTA_INDEPENDENCE (migration Postgres
// `StackingConfig` CHƯA apply, xem prisma/schema.prisma + stacking-config-mirror.ts).
// Google Sheets VẪN LÀ WRITE AUTHORITY DUY NHẤT bất kể flag — 'stacking' chỉ
// đổi ĐỌC (GET) sang Postgres khi PG_ENABLED_MODULES có 'stacking'; mọi write
// (add/update/delete) LUÔN ghi Sheets TRƯỚC y hệt hôm nay, sau đó mirror-sync
// Postgres KHI module 'stacking' đang ở giai đoạn SHADOW hoặc PG_ENABLED (tái
// dùng CHÍNH 2 flag/lifecycle sẵn có ở feature-flags.ts/shadow-write-flags.ts
// — KHÔNG tạo flag mới). Mirror-sync lỗi CHỈ log (KHÔNG throw/fail request —
// Sheets write đã thành công là đủ để trả success, giống triết lý
// shadow-write.ts hiện có) nhưng ghi log RÕ RÀNG (không nuốt lỗi im lặng) để
// vận hành phát hiện + resyncStackingConfigMirror() thủ công khi cần.
function stackingMirrorWriteEnabled(): boolean {
  return isPostgresEnabled('stacking') || isShadowWriteEnabled('stacking');
}

export function getStackingConfigs() {
  // isStackingConfigPgReadsEnabled() — dedicated STACKING_CONFIG_PG_READS=1
  // flag, ĐỘC LẬP hoàn toàn với PG_ENABLED_MODULES (xem feature-flags.ts cho
  // lý do: PG_ENABLED_MODULES là 1 Vercel Secret không đọc lại được plaintext,
  // append 'stacking' an toàn vào đó cần biết giá trị hiện có mà không có
  // cách nào xác nhận — audit PG_ENABLED_MODULES safe cutover). Giữ NGUYÊN
  // isPostgresEnabled('stacking') song song — nếu sau này Admin tự xác nhận +
  // thêm 'stacking' vào PG_ENABLED_MODULES qua dashboard, nhánh đó vẫn hoạt
  // động đúng như thiết kế gốc, không bị thay thế.
  if (isPostgresEnabled('stacking') || isStackingConfigPgReadsEnabled()) return readStackingConfigMirror();
  return cached('gs:stacking_configs', 30_000, () => GS.getStackingConfigs());
}
export async function addStackingConfig(...args: Parameters<typeof GS.addStackingConfig>) {
  const result = await GS.addStackingConfig(...args);
  invalidate('gs:stacking_configs');
  if (stackingMirrorWriteEnabled()) {
    upsertStackingConfigMirror(result).catch(err =>
      console.error('[StackingConfigMirror] sync after addStackingConfig failed (Sheets write already succeeded, mirror is now stale):', err));
  }
  return result;
}
export async function updateStackingConfig(...args: Parameters<typeof GS.updateStackingConfig>) {
  const [id] = args;
  const result = await GS.updateStackingConfig(...args);
  invalidate('gs:stacking_configs');
  if (result && stackingMirrorWriteEnabled()) {
    // updateStackingConfig() gốc chỉ trả boolean — đọc lại 1 lần TRỰC TIẾP từ
    // Sheets (KHÔNG qua cache) để lấy đúng row ĐẦY ĐỦ sau khi ghi, mirror mới
    // đồng bộ đúng. Đây là 1 Sheets read PHỤ trên WRITE PATH (không phải mỗi
    // lần tải trang) — không tái tạo lại vấn đề quota trên critical path đọc.
    GS.getStackingConfigs()
      .then(fresh => {
        const row = fresh.find(c => c.id === id);
        if (row) return upsertStackingConfigMirror(row);
      })
      .catch(err =>
        console.error('[StackingConfigMirror] sync after updateStackingConfig failed (Sheets write already succeeded, mirror is now stale):', err));
  }
  return result;
}
export async function deleteStackingConfig(...args: Parameters<typeof GS.deleteStackingConfig>) {
  const [id] = args;
  const result = await GS.deleteStackingConfig(...args);
  invalidate('gs:stacking_configs');
  if (result && stackingMirrorWriteEnabled()) {
    deleteStackingConfigMirror(id).catch(err =>
      console.error('[StackingConfigMirror] sync after deleteStackingConfig failed (Sheets write already succeeded, mirror is now stale):', err));
  }
  return result;
}
export const extractSheetId            = GS.extractSheetId;

// CRM — phan-khach (chưa có PG model)
export const probePhanKhachSheet       = GS.probePhanKhachSheet;
export const getPhanKhachConfigs       = GS.getPhanKhachConfigs;
export const importFromPhanKhachConfig = GS.importFromPhanKhachConfig;
export const addPhanKhachConfig        = GS.addPhanKhachConfig;
export const deletePhanKhachConfig     = GS.deletePhanKhachConfig;
export const exportQualityProjectionToGoogleSheet = GS.exportQualityProjectionToGoogleSheet;

// CRM — misc (GS pass-through, cached to reduce API round-trips)
export function getTonCoc() {
  return cached('gs:ton_coc', 2 * 60_000, () => GS.getTonCoc());
}
export function getTinhTrangGiaoDich() {
  return cached('gs:tinh_trang', 2 * 60_000, () => GS.getTinhTrangGiaoDich());
}
export function getTongHopGiaoDich(
  from?: Date,
  to?: Date,
  source: 'signed' | 'deposit' = 'signed',
) {
  const key = `gs:tonghop:${from?.toISOString().slice(0, 10) ?? ''}:${to?.toISOString().slice(0, 10) ?? ''}:${source}`;
  return cached(key, 5 * 60_000, () => GS.getTongHopGiaoDich(from, to, source));
}

// Finance / misc (GS pass-through, cached)
export function getTaiChinhHistory() {
  return cached('gs:tai_chinh', 2 * 60_000, () => GS.getTaiChinhHistory());
}
export function saveTaiChinhHistory(
  ...args: Parameters<typeof GS.saveTaiChinhHistory>
): ReturnType<typeof GS.saveTaiChinhHistory> {
  invalidate('gs:tai_chinh');
  return GS.saveTaiChinhHistory(...args);
}
export function getDanhMuc() {
  return cached('gs:danh_muc', 10 * 60_000, () => GS.getDanhMuc());
}
export function getNhiemVu() {
  return cached('gs:nhiem_vu', 10 * 60_000, () => GS.getNhiemVu());
}
export function getDataNhanSuForReport() {
  return cached('gs:nhan_su', 5 * 60_000, () => GS.getDataNhanSuForReport());
}

// ── HRM ──────────────────────────────────────────────────────

export function getNhanVien(): Promise<NhanVien[]> {
  if (!isPostgresEnabled('hrm')) return cached('gs:nv', 60_000, () => GS.getNhanVien());
  return _pgNhanVien().catch(e => {
    console.error('[PG:hrm:getNhanVien] error, falling back to GS:', e instanceof Error ? e.message : e);
    return GS.getNhanVien();
  });
}

/**
 * Tra cứu nhân viên theo email — dùng cho ĐĂNG NHẬP.
 *
 * PostgreSQL chỉ là bản sao, được cron /api/cron/sync-sheets nạp lại mỗi ngày
 * 01:00 UTC; Google Sheets mới là nguồn sự thật. Nhân viên vừa thêm vào sheet
 * chưa kịp có trong PG → PG trả về null (KHÔNG ném lỗi) → withPgFallback không
 * kích hoạt → người đó không đăng nhập được cho tới lần cron kế tiếp.
 *
 * Vì vậy ở đây coi "không tìm thấy" cũng là lý do phải hỏi lại Google Sheets.
 */
export async function findNhanVienByEmail(email: string): Promise<NhanVien | null> {
  if (!isPostgresEnabled('hrm')) return GS.findNhanVienByEmail(email);

  const fromPg = await withPgFallback('hrm', 'findNhanVienByEmail',
    () => getEmployeeRepository().findByEmail(email),
    () => GS.findNhanVienByEmail(email),
  );
  if (fromPg) return fromPg;

  // PG chạy bình thường nhưng không có người này → có thể là nhân viên mới.
  const fromSheet = await GS.findNhanVienByEmail(email).catch(e => {
    console.error('[hrm:findNhanVienByEmail] GS fallback lỗi:', e instanceof Error ? e.message : e);
    return null;
  });
  if (fromSheet) {
    console.warn(
      `[hrm:findNhanVienByEmail] "${email}" có trong NHAN_VIEN nhưng chưa có trong PostgreSQL — ` +
      'dùng dữ liệu từ Google Sheets. Chạy /api/cron/sync-sheets để nạp lại bản sao.',
    );
  }
  return fromSheet;
}

export async function addNhanVien(data: NhanVien): Promise<void> {
  revalidateTag('nv', {}); invalidate('gs:nv');
  if (!isPostgresEnabled('hrm')) return GS.addNhanVien(data);

  // Google Sheets là NGUỒN SỰ THẬT — đăng nhập (findEmployeeForAuth) đọc thẳng
  // từ sheet. Nếu chỉ tạo trong PostgreSQL, nhân viên mới KHÔNG đăng nhập được
  // vì login không thấy họ trong sheet. Ghi sheet trước (bắt buộc), rồi thêm vào
  // bản sao PG để màn hình đọc-nhanh hiện ngay. ID do route sinh sẵn ("NV…") nên
  // hai kho dùng chung một id_nhan_vien — không lệch.
  await GS.addNhanVien(data);

  await getEmployeeRepository().create(data).catch(e => {
    // Sheet đã có bản ghi (nguồn sự thật); PG là bản sao, cron sync sẽ nạp bù.
    console.error('[hrm:addNhanVien] tạo bản sao PostgreSQL lỗi (cron sync sẽ bù):', e instanceof Error ? e.message : e);
  });
}

export async function updateNhanVien(data: NhanVien): Promise<boolean> {
  revalidateTag('nv', {}); invalidate('gs:nv');
  if (!isPostgresEnabled('hrm')) return GS.updateNhanVien(data);

  // Google Sheets là NGUỒN SỰ THẬT cho nhân sự — đăng nhập đọc thẳng từ sheet
  // (findEmployeeForAuth), và cron sync hằng ngày ghi đè PG bằng dữ liệu sheet.
  // Nếu chỉ ghi PostgreSQL thì mật khẩu mới không bao giờ tới sheet → login vẫn
  // dùng mật khẩu cũ, rồi lần sync kế tiếp còn xoá luôn thay đổi ở PG.
  // => Ghi sheet trước, sau đó cập nhật bản sao PG (best-effort) để màn hình
  //    đọc-nhanh không hiện dữ liệu cũ.
  const sheetOk = await GS.updateNhanVien(data).catch(e => {
    console.error('[hrm:updateNhanVien] ghi Google Sheets lỗi:', e instanceof Error ? e.message : e);
    return false;
  });

  // Nhân viên tạo trong app (mã "NV<timestamp>") chỉ tồn tại ở PG, không có dòng
  // trong sheet → sheetOk=false nhưng vẫn phải cập nhật PG.
  const pgOk = await getEmployeeRepository().update(data).catch(e => {
    console.error('[hrm:updateNhanVien] cập nhật PostgreSQL lỗi:', e instanceof Error ? e.message : e);
    return false;
  });

  return sheetOk || pgOk;
}

export async function deleteNhanVien(id: string): Promise<boolean> {
  revalidateTag('nv', {}); invalidate('gs:nv');
  if (!isPostgresEnabled('hrm')) return GS.deleteNhanVien(id);

  // Phải xoá khỏi Google Sheets (nguồn sự thật) — nếu chỉ xoá ở PostgreSQL thì:
  //  • nhân viên tạo-trong-app vẫn còn dòng trong sheet → VẪN ĐĂNG NHẬP ĐƯỢC;
  //  • và cron sync hằng ngày sẽ nạp họ trở lại PG.
  const sheetOk = await GS.deleteNhanVien(id).catch(e => {
    console.error('[hrm:deleteNhanVien] xoá Google Sheets lỗi:', e instanceof Error ? e.message : e);
    return false;
  });

  const pgOk = await getEmployeeRepository().delete(id).catch(e => {
    console.error('[hrm:deleteNhanVien] xoá PostgreSQL lỗi:', e instanceof Error ? e.message : e);
    return false;
  });

  return sheetOk || pgOk;
}

// ── CRM: KhachHang ───────────────────────────────────────────

export function getKhachHang(): Promise<KhachHang[]> {
  if (!isPostgresEnabled('crm')) return cached('gs:kh', 30_000, () => GS.getKhachHang());
  return _pgKhachHang().catch(e => {
    console.error('[PG:crm:getKhachHang] error, falling back to GS:', e instanceof Error ? e.message : e);
    return GS.getKhachHang();
  });
}

/**
 * Batch 2 — điểm tra cứu 1 khách hàng theo id, thay cho pattern
 * "(await getKhachHang()).find(...)" từng lặp lại ở nhiều route write/
 * validation (telesale interaction/assign/handoff, qualification,
 * khach-hang PUT/DELETE). PG: findUnique thật (KHÔNG qua unstable_cache —
 * point lookup theo id cần tươi ngay, không cần cache 30s của danh sách
 * đầy đủ). GS: giữ NGUYÊN hành vi cũ — gọi getKhachHang() (đã cached ở
 * mem-cache.ts, cùng cơ chế chống "Google Sheets read amplification") rồi
 * .find() trong JS, KHÔNG gọi getCustomerRepository().findById() cho nhánh
 * GS vì repo đó tự đọc GS.getKhachHang() RAW (google-sheets.ts), bỏ qua lớp
 * cache của data-access.ts — sẽ tăng số lần gọi Google Sheets API thật cho
 * mỗi lần tra cứu, đúng root cause đã audit + fix trước đây.
 */
export async function findKhachHangById(id: string): Promise<KhachHang | null> {
  if (!isPostgresEnabled('crm')) {
    const all = await getKhachHang();
    return all.find(kh => kh.id_khach_hang === id) ?? null;
  }
  try {
    return await getCustomerRepository().findById(id);
  } catch (e) {
    console.error('[PG:crm:findKhachHangById] error, falling back to GS:', e instanceof Error ? e.message : e);
    const all = await getKhachHang();
    return all.find(kh => kh.id_khach_hang === id) ?? null;
  }
}

// NEON_TRANSFER_AUDIT P0 — narrow read cho /api/crm-access (nhánh non-admin:
// telesale_phu_trach/sale_nhan_khach/sale_phu_trach/du_an để tính
// projectNamesFromAssignments + trang_thai_ban_giao cho handoffCount), xem
// CustomerAssignmentFields trong repository/interfaces.ts.
// GS: vẫn giữ NGUYÊN cơ chế cache cũ của getKhachHang() (đã cached ở
// mem-cache.ts) rồi rút gọn field trong JS — Sheets không có projection thật.
export async function getKhachHangCrmAccessFields(): Promise<CustomerAssignmentFields[]> {
  if (!isPostgresEnabled('crm')) {
    const all = await getKhachHang();
    return all.map(toAssignmentFields);
  }
  try {
    return await _pgKhachHangAssignmentFields();
  } catch (e) {
    console.error('[PG:crm:getKhachHangCrmAccessFields] error, falling back to GS:', e instanceof Error ? e.message : e);
    const all = await getKhachHang();
    return all.map(toAssignmentFields);
  }
}

// DASHBOARD_CUSTOMER_READ_OPTIMIZATION — thay findDashboardFields() (row-per-
// customer, 3 field, TOÀN BỘ population) bằng findDashboardSummary()
// (aggregate: count/count-where/group-count DB-side + 1 cột ngay_tao đọc
// theo hàng cho kh_moi_thang — xem CustomerDashboardSummary). GS fallback
// dùng CHUNG toDashboardSummary() với GoogleSheetsCustomerRepository (1 công
// thức, không lặp lại).
export async function getKhachHangDashboardSummary(): Promise<CustomerDashboardSummary> {
  if (!isPostgresEnabled('crm')) {
    const all = await getKhachHang();
    return toDashboardSummary(all);
  }
  try {
    return await _pgKhachHangDashboardSummary();
  } catch (e) {
    console.error('[PG:crm:getKhachHangDashboardSummary] error, falling back to GS:', e instanceof Error ? e.message : e);
    const all = await getKhachHang();
    return toDashboardSummary(all);
  }
}

// IMPORT_DUPLICATE_CHECK_P0 — Import Excel (import-excel/route.ts) chỉ cần
// id_khach_hang + so_dien_thoai của TOÀN BỘ customer hiện có để dựng
// phoneKey Set/Map cho duplicate-check, KHÔNG cần full ~48 cột. Cùng pattern
// PG→GS fallback với getKhachHangCrmAccessFields/getKhachHangDashboardSummary.
export async function getKhachHangImportDedupFields(): Promise<CustomerDedupFields[]> {
  if (!isPostgresEnabled('crm')) {
    const all = await getKhachHang();
    return all.map(toDedupFields);
  }
  try {
    return await _pgKhachHangDedupFields();
  } catch (e) {
    console.error('[PG:crm:getKhachHangImportDedupFields] error, falling back to GS:', e instanceof Error ? e.message : e);
    const all = await getKhachHang();
    return all.map(toDedupFields);
  }
}

// crm-access nhánh Admin: chỉ cần ĐẾM khách trang_thai_ban_giao === status
// (mặc định 'Chờ xác nhận') — count() trên DB, KHÔNG load bất kỳ dòng nào.
export async function getKhachHangHandoffPendingCount(status = 'Chờ xác nhận'): Promise<number> {
  if (!isPostgresEnabled('crm')) {
    const all = await getKhachHang();
    return all.filter(kh => kh.trang_thai_ban_giao === status).length;
  }
  try {
    return await getCustomerRepository().countByHandoffStatus(status);
  } catch (e) {
    console.error('[PG:crm:getKhachHangHandoffPendingCount] error, falling back to GS:', e instanceof Error ? e.message : e);
    const all = await getKhachHang();
    return all.filter(kh => kh.trang_thai_ban_giao === status).length;
  }
}

export function addKhachHang(data: KhachHang): Promise<void> {
  revalidateTag('kh', {}); invalidate('gs:kh');
  if (!isPostgresEnabled('crm')) return GS.addKhachHang(data);
  return withPgFallback('crm', 'addKhachHang',
    () => getCustomerRepository().create(data),
    () => GS.addKhachHang(data),
  );
}

/**
 * Dùng riêng cho Excel Import khi cần provenance chắc chắn: import_batch_id
 * phải được ghi ATOMIC trong cùng lần tạo customer, không phải một bước
 * update riêng sau đó (dễ bị bỏ sót/âm thầm thất bại).
 *
 * Khác addKhachHang(): KHÔNG fallback sang Google Sheets khi ghi PG lỗi — vì
 * GS không có cột import_batch_id, fallback ở đây sẽ tạo ra customer "mất
 * dấu" (tồn tại nhưng không có batch provenance) mà route vẫn tưởng đã
 * batch-tracked thành công. Ném lỗi để caller báo per-row error, không âm
 * thầm tạo record không rõ nguồn gốc.
 *
 * Bắt buộc gọi trong trạng thái isPostgresEnabled('crm') === true; tự throw
 * nếu không, để không bao giờ vô tình rơi vào nhánh Google Sheets.
 */
export async function addKhachHangWithBatch(data: KhachHang, importBatchId: string): Promise<void> {
  if (!isPostgresEnabled('crm')) {
    throw new Error('addKhachHangWithBatch requires Postgres CRM (PG_ENABLED_MODULES=crm) — batch provenance is not supported over Google Sheets.');
  }
  revalidateTag('kh', {}); invalidate('gs:kh');
  return getCustomerRepository().create({ ...data, import_batch_id: importBatchId });
}

/**
 * Bulk variant của addKhachHangWithBatch() — 1 lệnh createMany() cho cả mảng
 * thay vì N round-trip tuần tự. Thêm để sửa timeout thật trên file lớn (VD
 * "DATA MKT VIN HẠ LONG XANH.xlsx": 3387 dòng) — N create() tuần tự dễ vượt
 * maxDuration=60 của route import-excel, khiến serverless function bị kill
 * giữa chừng và client nhận lỗi kết nối thô thay vì response JSON có ý nghĩa.
 *
 * Cùng nguyên tắc atomic/no-GS-fallback như addKhachHangWithBatch() — GS
 * không có cột import_batch_id nên KHÔNG được lấy làm fallback (customer sẽ
 * "mất dấu" batch provenance). Ném lỗi để caller tự quyết định retry per-row
 * cho đúng phần bị lỗi (route import-excel làm việc này để cô lập lỗi ở
 * đúng 1 dòng, không fail nguyên chunk).
 */
export async function addKhachHangBatchWithImportBatch(data: KhachHang[], importBatchId: string): Promise<void> {
  if (!isPostgresEnabled('crm')) {
    throw new Error('addKhachHangBatchWithImportBatch requires Postgres CRM (PG_ENABLED_MODULES=crm) — batch provenance is not supported over Google Sheets.');
  }
  if (data.length === 0) return;
  revalidateTag('kh', {}); invalidate('gs:kh');
  await getCustomerRepository().createBatch(data.map(kh => ({ ...kh, import_batch_id: importBatchId })));
}

export function addKhachHangBatch(data: KhachHang[]): Promise<void> {
  revalidateTag('kh', {}); invalidate('gs:kh');
  if (!isPostgresEnabled('crm')) return GS.addKhachHangBatch(data);
  return withPgFallback('crm', 'addKhachHangBatch',
    () => getCustomerRepository().createBatch(data),
    () => GS.addKhachHangBatch(data),
  );
}

export function updateKhachHang(data: KhachHang): Promise<boolean> {
  revalidateTag('kh', {}); invalidate('gs:kh');
  if (!isPostgresEnabled('crm')) return GS.updateKhachHang(data);
  return withPgFallback('crm', 'updateKhachHang',
    () => getCustomerRepository().update(data),
    () => GS.updateKhachHang(data),
  );
}

export function deleteKhachHang(id: string): Promise<boolean> {
  revalidateTag('kh', {}); invalidate('gs:kh');
  if (!isPostgresEnabled('crm')) return GS.deleteKhachHang(id);
  return withPgFallback('crm', 'deleteKhachHang',
    () => getCustomerRepository().delete(id),
    () => GS.deleteKhachHang(id),
  );
}

// ── CRM: Pipeline ─────────────────────────────────────────────

export async function getPipeline(): Promise<Pipeline[]> {
  if (!isPostgresEnabled('crm')) return cached('gs:pl', 30_000, () => GS.getPipeline());

  try {
    const rows = await _pgPipeline();
    if (rows.length > 0) return rows;

    // PostgreSQL is a read replica of Google Sheets. An empty replica can occur
    // before the first sync (or after switching databases), while PIPELINE in
    // Sheets still contains the signed deals needed by the Dashboard.
    console.warn('[PG:crm:getPipeline] empty replica, falling back to GS');
    return cached('gs:pl', 30_000, () => GS.getPipeline());
  } catch (e) {
    console.error('[PG:crm:getPipeline] error, falling back to GS:', e instanceof Error ? e.message : e);
    return cached('gs:pl', 30_000, () => GS.getPipeline());
  }
}

// IMPORT_BATCH_P1 — Import Batch detail (import-batches/[id]/route.ts) và
// delete-preflight (import-batches/[id]/delete/route.ts) chỉ cần id_khach_hang
// của TOÀN BỘ Pipeline để customerDeleteBlockReason check "khách đang có deal,
// không được xóa" — KHÔNG cần 31 cột tài chính còn lại mà getPipeline() trả
// về. Giữ NGUYÊN "empty replica → fallback GS" safety net của getPipeline()
// ở trên (cùng bảng Pipeline, cùng rủi ro trước lần sync đầu tiên) — gọi thẳng
// cached('gs:pl',...) + GS.getPipeline() (không gọi lại getPipeline() ở nhánh
// PG-enabled để tránh lặp lại đúng lỗi/empty-check đã fail).
export async function getPipelineCustomerRefFields(): Promise<PipelineCustomerRefFields[]> {
  if (!isPostgresEnabled('crm')) {
    const rows = await cached('gs:pl', 30_000, () => GS.getPipeline());
    return rows.map(toPipelineCustomerRefFields);
  }
  try {
    const rows = await _pgPipelineCustomerRefFields();
    if (rows.length > 0) return rows;
    console.warn('[PG:crm:getPipelineCustomerRefFields] empty replica, falling back to GS');
    const gsRows = await cached('gs:pl', 30_000, () => GS.getPipeline());
    return gsRows.map(toPipelineCustomerRefFields);
  } catch (e) {
    console.error('[PG:crm:getPipelineCustomerRefFields] error, falling back to GS:', e instanceof Error ? e.message : e);
    const gsRows = await cached('gs:pl', 30_000, () => GS.getPipeline());
    return gsRows.map(toPipelineCustomerRefFields);
  }
}

function toPipelineCustomerRefFields(p: Pipeline): PipelineCustomerRefFields {
  return { id_khach_hang: p.id_khach_hang };
}

// BANG_HANG_PIPELINE_P2 — /api/stacking (buildPipelineStatusMap) chỉ cần
// ma_can/giai_doan/id_du_an của TOÀN BỘ Pipeline để suy ra trạng thái Còn
// hàng/Đang xem/Đã bán + lọc theo dự án — KHÔNG cần 29 cột tài chính còn lại
// mà getPipeline() trả về. Giữ NGUYÊN "empty replica → fallback GS" safety
// net của getPipeline() ở trên (cùng bảng Pipeline, cùng rủi ro trước lần
// sync đầu tiên) — gọi thẳng cached('gs:pl',...) + GS.getPipeline() (không
// gọi lại getPipeline() ở nhánh PG-enabled để tránh lặp lại đúng lỗi/empty-
// check đã fail), cùng pattern getPipelineCustomerRefFields() ở trên.
export async function getPipelineStatusFields(): Promise<PipelineStatusFields[]> {
  if (!isPostgresEnabled('crm')) {
    const rows = await cached('gs:pl', 30_000, () => GS.getPipeline());
    return rows.map(toPipelineStatusFields);
  }
  try {
    const rows = await _pgPipelineStatusFields();
    if (rows.length > 0) return rows;
    console.warn('[PG:crm:getPipelineStatusFields] empty replica, falling back to GS');
    const gsRows = await cached('gs:pl', 30_000, () => GS.getPipeline());
    return gsRows.map(toPipelineStatusFields);
  } catch (e) {
    console.error('[PG:crm:getPipelineStatusFields] error, falling back to GS:', e instanceof Error ? e.message : e);
    const gsRows = await cached('gs:pl', 30_000, () => GS.getPipeline());
    return gsRows.map(toPipelineStatusFields);
  }
}

function toPipelineStatusFields(p: Pipeline): PipelineStatusFields {
  return { ma_can: p.ma_can, giai_doan: p.giai_doan, id_du_an: p.id_du_an };
}

export function addPipeline(data: Pipeline): Promise<void> {
  revalidateTag('pl', {}); invalidate('gs:pl');
  if (!isPostgresEnabled('crm')) return GS.addPipeline(data);
  return withPgFallback('crm', 'addPipeline',
    () => getPipelineRepository().create(data),
    () => GS.addPipeline(data),
  );
}

export function updatePipeline(data: Pipeline): Promise<{ updated: boolean; oldGiaiDoan: string }> {
  revalidateTag('pl', {}); invalidate('gs:pl');
  if (!isPostgresEnabled('crm')) return GS.updatePipeline(data);
  return withPgFallback('crm', 'updatePipeline',
    () => getPipelineRepository().update(data),
    () => GS.updatePipeline(data),
  );
}

export function deletePipeline(id: string): Promise<boolean> {
  revalidateTag('pl', {}); invalidate('gs:pl');
  if (!isPostgresEnabled('crm')) return GS.deletePipeline(id);
  return withPgFallback('crm', 'deletePipeline',
    () => getPipelineRepository().delete(id),
    () => GS.deletePipeline(id),
  );
}

// ── CRM: CongViec ────────────────────────────────────────────

export function getCongViec(): Promise<CongViec[]> {
  if (!isPostgresEnabled('crm')) return cached('gs:cv', 30_000, () => GS.getCongViec());
  return _pgCongViec().catch(e => {
    console.error('[PG:crm:getCongViec] error, falling back to GS:', e instanceof Error ? e.message : e);
    return GS.getCongViec();
  });
}

export function addCongViec(data: CongViec): Promise<void> {
  revalidateTag('cv', {}); invalidate('gs:cv');
  if (!isPostgresEnabled('crm')) return GS.addCongViec(data);
  return withPgFallback('crm', 'addCongViec',
    () => getCrmTaskRepository().create(data),
    () => GS.addCongViec(data),
  );
}

export function updateCongViec(data: CongViec): Promise<boolean> {
  revalidateTag('cv', {}); invalidate('gs:cv');
  if (!isPostgresEnabled('crm')) return GS.updateCongViec(data);
  return withPgFallback('crm', 'updateCongViec',
    () => getCrmTaskRepository().update(data),
    () => GS.updateCongViec(data),
  );
}

export function deleteCongViec(id: string): Promise<boolean> {
  revalidateTag('cv', {}); invalidate('gs:cv');
  if (!isPostgresEnabled('crm')) return GS.deleteCongViec(id);
  return withPgFallback('crm', 'deleteCongViec',
    () => getCrmTaskRepository().delete(id),
    () => GS.deleteCongViec(id),
  );
}

// ── CRM: DuAn ────────────────────────────────────────────────

export function getDuAn(): Promise<DuAn[]> {
  if (!isPostgresEnabled('crm')) return cached('gs:da', 120_000, () => GS.getDuAn());
  return _pgDuAn().catch(e => {
    console.error('[PG:crm:getDuAn] error, falling back to GS:', e instanceof Error ? e.message : e);
    return GS.getDuAn();
  });
}

export function addDuAn(data: DuAn): Promise<void> {
  revalidateTag('da', {}); invalidate('gs:da');
  if (!isPostgresEnabled('crm')) return GS.addDuAn(data);
  return withPgFallback('crm', 'addDuAn',
    () => getProjectRepository().create(data),
    () => GS.addDuAn(data),
  );
}

export function updateDuAn(data: DuAn): Promise<boolean> {
  revalidateTag('da', {}); invalidate('gs:da');
  if (!isPostgresEnabled('crm')) return GS.updateDuAn(data);
  return withPgFallback('crm', 'updateDuAn',
    () => getProjectRepository().update(data),
    () => GS.updateDuAn(data),
  );
}

export function deleteDuAn(id: string): Promise<boolean> {
  revalidateTag('da', {}); invalidate('gs:da');
  if (!isPostgresEnabled('crm')) return GS.deleteDuAn(id);
  return withPgFallback('crm', 'deleteDuAn',
    () => getProjectRepository().delete(id),
    () => GS.deleteDuAn(id),
  );
}

// ── Contracts: HopDong ────────────────────────────────────────

export function getHopDong(): Promise<HopDong[]> {
  if (!isPostgresEnabled('contracts')) return cached('gs:hd', 60_000, () => GS.getHopDong());
  return _pgHopDong().catch(e => {
    console.error('[PG:contracts:getHopDong] error, falling back to GS:', e instanceof Error ? e.message : e);
    return GS.getHopDong();
  });
}

export function addHopDong(data: HopDong): Promise<void> {
  revalidateTag('hd', {}); invalidate('gs:hd');
  if (!isPostgresEnabled('contracts')) return GS.addHopDong(data);
  return withPgFallback('contracts', 'addHopDong',
    () => getContractRepository().create(data),
    () => GS.addHopDong(data),
  );
}

export function updateHopDong(data: HopDong): Promise<boolean> {
  revalidateTag('hd', {}); invalidate('gs:hd');
  if (!isPostgresEnabled('contracts')) return GS.updateHopDong(data);
  return withPgFallback('contracts', 'updateHopDong',
    () => getContractRepository().update(data),
    () => GS.updateHopDong(data),
  );
}

export function deleteHopDong(id: string): Promise<boolean> {
  revalidateTag('hd', {}); invalidate('gs:hd');
  if (!isPostgresEnabled('contracts')) return GS.deleteHopDong(id);
  return withPgFallback('contracts', 'deleteHopDong',
    () => getContractRepository().delete(id),
    () => GS.deleteHopDong(id),
  );
}

// ── Attendance: ChamCongNgoai ─────────────────────────────────

export function getChamCongNgoai(
  idNhanVien?: string,
  qlTrucTiep?: string,
): Promise<ChamCongNgoai[]> {
  if (!isPostgresEnabled('attendance')) return GS.getChamCongNgoai(idNhanVien, qlTrucTiep);
  // Không fallback sang Sheet khi PG lỗi: Sheet chỉ giữ dấu "Có ảnh", nên
  // fallback sẽ làm mất ảnh Base64 khi tải lại danh sách mà không báo lỗi.
  return getAttendanceOutsideRepository().findAll(idNhanVien, qlTrucTiep);
}

// NEON_TRANSFER_AUDIT P0 — /api/cham-cong-ngoai/pending-count chỉ cần 1 số
// đếm, KHÔNG cần full rows (kể cả field hinh_anh base64) — dùng
// countPending() (đã có sẵn trong repo, trước đây không ai gọi) thay vì
// getChamCongNgoai() + .filter().length. Giữ NGUYÊN 2 use-case hiện có:
// Admin/HR đếm tất cả 'cho_duyet'; Quản lý đếm theo qlTrucTiep, loại trừ
// đơn của chính mình (excludeEmployeeId).
export function getChamCongNgoaiPendingCount(
  employeeId?: string,
  qlTrucTiep?: string,
  excludeEmployeeId?: string,
): Promise<number> {
  if (!isPostgresEnabled('attendance')) {
    return GS.getChamCongNgoai(employeeId, qlTrucTiep).then(rows =>
      rows.filter(r => r.trang_thai === 'cho_duyet' && (!excludeEmployeeId || r.id_nhan_vien !== excludeEmployeeId)).length);
  }
  return withPgFallback('attendance', 'getChamCongNgoaiPendingCount',
    () => getAttendanceOutsideRepository().countPending(employeeId, qlTrucTiep, excludeEmployeeId),
    () => GS.getChamCongNgoai(employeeId, qlTrucTiep).then(rows =>
      rows.filter(r => r.trang_thai === 'cho_duyet' && (!excludeEmployeeId || r.id_nhan_vien !== excludeEmployeeId)).length),
  );
}

export function addChamCongNgoai(
  data: Omit<ChamCongNgoai, 'id' | 'created_at' | 'trang_thai' | 'nguoi_duyet' | 'ghi_chu_duyet'>,
): Promise<ChamCongNgoai> {
  if (!isPostgresEnabled('attendance')) return GS.addChamCongNgoai(data);
  const createInPostgres = async () => {
    const created = await getAttendanceOutsideRepository().create(data);
    await mirrorChamCongNgoaiToSheet(created, 'addChamCongNgoai');
    return created;
  };

  // Không ghi đơn có ảnh vào Sheet khi PG lỗi: Sheet chỉ lưu dấu "Có ảnh"
  // chứ không lưu file, khiến ảnh biến mất sau lần refresh tiếp theo.
  if (data.hinh_anh) return createInPostgres();

  return withPgFallback('attendance', 'addChamCongNgoai', createInPostgres,
    () => GS.addChamCongNgoai(data),
  );
}

export function updateChamCongNgoaiStatus(
  id: string,
  status: 'da_duyet' | 'tu_choi',
  approver: string,
  note?: string,
  requiredQL?: string,
): Promise<boolean | 'forbidden'> {
  if (!isPostgresEnabled('attendance'))
    return GS.updateChamCongNgoaiStatus(id, status, approver, note, requiredQL);
  return withPgFallback('attendance', 'updateChamCongNgoaiStatus',
    async () => {
      const repo = getAttendanceOutsideRepository();
      const ok = await repo.updateStatus(id, status, approver, note, requiredQL);
      if (ok === true) {
        const updated = await repo.findById(id);
        if (updated) await mirrorChamCongNgoaiToSheet(updated, 'updateChamCongNgoaiStatus');
      }
      return ok;
    },
    () => GS.updateChamCongNgoaiStatus(id, status, approver, note, requiredQL),
  );
}

export function deleteChamCongNgoai(id: string, employeeId: string): Promise<boolean> {
  if (!isPostgresEnabled('attendance')) return GS.deleteChamCongNgoai(id, employeeId);
  return withPgFallback('attendance', 'deleteChamCongNgoai',
    async () => {
      const ok = await getAttendanceOutsideRepository().delete(id, employeeId);
      if (ok) await mirrorDeleteChamCongNgoaiFromSheet(id, 'deleteChamCongNgoai');
      return ok;
    },
    () => GS.deleteChamCongNgoai(id, employeeId),
  );
}

// Admin/HR xóa đơn bất kỳ (bỏ ràng buộc chủ đơn + trạng thái). Ủy quyền ở API route.
export function adminDeleteChamCongNgoai(id: string): Promise<boolean> {
  if (!isPostgresEnabled('attendance')) return GS.deleteChamCongNgoaiById(id);
  return withPgFallback('attendance', 'adminDeleteChamCongNgoai',
    async () => {
      const ok = await getAttendanceOutsideRepository().deleteAny(id);
      if (ok) await mirrorDeleteChamCongNgoaiFromSheet(id, 'adminDeleteChamCongNgoai');
      return ok;
    },
    () => GS.deleteChamCongNgoaiById(id),
  );
}

// Xóa ảnh hết hạn lưu (xem attendance-photo-retention.ts). Ảnh gốc chỉ nằm ở
// PostgreSQL; sheet mirror giữ nguyên dấu "Có ảnh" nên không cần mirror.
export async function purgeExpiredChamCongNgoaiPhotos(cutoff: string): Promise<number> {
  if (!isPostgresEnabled('attendance')) return 0;
  return getAttendanceOutsideRepository().purgePhotosBefore(cutoff);
}

// Attendance mirror: khi PG bật, vẫn phản chiếu CHAM_CONG_NGOAI về Google Sheet.
async function mirrorChamCongNgoaiToSheet(row: ChamCongNgoai, fn: string): Promise<void> {
  try {
    await GS.upsertChamCongNgoai(row);
  } catch (e) {
    console.error(
      `[GS:attendance:${fn}] mirror failed:`,
      e instanceof Error ? e.message : e,
    );
  }
}

async function mirrorDeleteChamCongNgoaiFromSheet(id: string, fn: string): Promise<void> {
  try {
    await GS.deleteChamCongNgoaiById(id);
  } catch (e) {
    console.error(
      `[GS:attendance:${fn}] mirror delete failed:`,
      e instanceof Error ? e.message : e,
    );
  }
}

// Payroll
export function getBangLuong(): Promise<import('./types').BangLuong[]> {
  if (!isPostgresEnabled('payroll')) return GS.getBangLuong();
  return withPgFallback('payroll', 'getBangLuong',
    () => getPayrollRepository().getBangLuong(),
    () => GS.getBangLuong(),
  );
}

export function addBangLuong(
  bl: Omit<import('./types').BangLuong, 'id' | 'created_at'>,
): Promise<string> {
  if (!isPostgresEnabled('payroll')) return GS.addBangLuong(bl);
  return withPgFallback('payroll', 'addBangLuong',
    () => getPayrollRepository().addBangLuong(bl),
    () => GS.addBangLuong(bl),
  );
}

export function updateBangLuong(
  id: string,
  updates: import('./repository/interfaces').BangLuongUpdateFields,
): Promise<boolean> {
  if (!isPostgresEnabled('payroll')) return GS.updateBangLuong(id, updates);
  return withPgFallback('payroll', 'updateBangLuong',
    () => getPayrollRepository().updateBangLuong(id, updates),
    () => GS.updateBangLuong(id, updates),
  );
}

export function deleteBangLuong(id: string): Promise<boolean> {
  if (!isPostgresEnabled('payroll')) return GS.deleteBangLuong(id);
  return withPgFallback('payroll', 'deleteBangLuong',
    () => getPayrollRepository().deleteBangLuong(id),
    () => GS.deleteBangLuong(id),
  );
}

export function getPayrollRecords(
  thang: number,
  nam: number,
): Promise<import('./types').PayrollRecord[]> {
  if (!isPostgresEnabled('payroll')) return GS.getPayrollRecords(thang, nam);
  return withPgFallback('payroll', 'getPayrollRecords',
    () => getPayrollRepository().getPayrollRecords(thang, nam),
    () => GS.getPayrollRecords(thang, nam),
  );
}

export function getPayrollItems(
  payrollIds: string[],
): Promise<import('./types').PayrollItemRecord[]> {
  if (!isPostgresEnabled('payroll')) return GS.getPayrollItems(payrollIds);
  return withPgFallback('payroll', 'getPayrollItems',
    () => getPayrollRepository().getPayrollItems(payrollIds),
    () => GS.getPayrollItems(payrollIds),
  );
}

export function getPayrollAdjustments(
  thang: number,
  nam: number,
): Promise<import('./types').PayrollAdjustment[]> {
  if (!isPostgresEnabled('payroll')) return GS.getPayrollAdjustments(thang, nam);
  return withPgFallback('payroll', 'getPayrollAdjustments',
    () => getPayrollRepository().getPayrollAdjustments(thang, nam),
    () => GS.getPayrollAdjustments(thang, nam),
  );
}

export function savePayrollBatch(
  entries: import('./repository/interfaces').PayrollBatchEntry[],
): Promise<{ savedIds: string[]; errors: string[] }> {
  if (!isPostgresEnabled('payroll')) return GS.savePayrollBatch(entries);
  return withPgFallback('payroll', 'savePayrollBatch',
    () => getPayrollRepository().saveBatch(entries),
    () => GS.savePayrollBatch(entries),
  );
}
