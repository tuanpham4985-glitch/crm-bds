import { NextRequest, NextResponse } from 'next/server';
import { getDuAn, getKhachHang, findKhachHangById, getNhanVien, getPipeline, addKhachHang, updateKhachHang, deleteKhachHang } from '@/lib/data-access';
import { canManageCustomer, canViewCustomer, customerDeleteBlockReason, getCrmSessionUser, isCrmAdmin, isDirectManager } from '@/lib/crm-auth';
import { getCampaignMembershipCustomerRefs, getCampaignNamesByCustomerIds, getPrivateGroupCustomerRefs } from '@/lib/crm-funnel/campaign';
import { getDatasetMembershipCustomerRefs } from '@/lib/crm-funnel/dataset';
import { readDatasetIds } from '@/lib/dataset-filter';
import { createManualCustomerWithGroupLink, DuplicatePhoneError, getPrivateGroupLinksForCustomers, getPrivateGroupMembersForGroups, getPrivateGroupsByIds, getPrivateGroupVisibleCustomerIdsForEmployee, GroupNotAllowedError, GroupSelectionRequiredError } from '@/lib/crm-funnel/private-group';
import { buildCustomerGroupBadges } from '@/lib/private-group-auth';
import { TransactionalCrmRequiredError } from '@/lib/crm-funnel/transactional-workflow';
import { isPostgresEnabled } from '@/lib/db/feature-flags';
import { matchesCampaignStatusFilter, summarizeCampaignMembership, type CampaignStatusFilter } from '@/lib/khach-hang-campaign-status';
import { buildKhachHangBaseWhere, type KhachHangListFilters } from '@/lib/khach-hang-list-query';
import { prisma } from '@/lib/db/client';
import { toKhachHang } from '@/lib/repository/postgresql/customer.repo';
import type { Prisma } from '@/generated/prisma/client';
import type { KhachHang } from '@/lib/types';

const CAMPAIGN_STATUS_FILTERS = new Set<string>(['all', 'in_campaign', 'not_in_campaign']);

export async function GET(request: NextRequest) {
  try {
    const user = await getCrmSessionUser();
    if (!user) return NextResponse.json({ success: false, error: 'Chưa đăng nhập' }, { status: 401 });
    const { searchParams } = new URL(request.url);
    const search = searchParams.get('search') || '';
    const id = searchParams.get('id') || '';
    const nguon = searchParams.get('nguon') || '';
    const sale = searchParams.get('sale') || '';
    const du_an = searchParams.get('du_an') || '';
    const from = searchParams.get('from') || '';
    const to = searchParams.get('to') || '';
    const campaignStatusRaw = searchParams.get('campaignStatus') || 'all';
    const campaignStatus: CampaignStatusFilter = CAMPAIGN_STATUS_FILTERS.has(campaignStatusRaw) ? (campaignStatusRaw as CampaignStatusFilter) : 'all';
    const datasetId = readDatasetIds(searchParams);
    if (datasetId === null) return NextResponse.json({ success: false, error: 'Dataset không hợp lệ' }, { status: 400 });
    const page = parseInt(searchParams.get('page') || '1');
    const limit = parseInt(searchParams.get('limit') || '20');

    // CUSTOMER USED-IN-CAMPAIGN VISIBILITY — getCampaignMembershipCustomerRefs()
    // trả về distinct customer_id đã có >=1 CampaignMembership qua ĐÚNG 1 query
    // (đã dùng sẵn cho delete-guard ở DELETE bên dưới) — KHÔNG query
    // CampaignMembership theo từng customer (N+1) dù dataset có hàng nghìn dòng.
    const [projects, employees, membershipRefs] = await Promise.all([
      getDuAn(), getNhanVien(), getCampaignMembershipCustomerRefs(),
    ]);
    const membershipSet = new Set(membershipRefs.map(ref => ref.customer_id));
    // CUSTOMER DATASET — query RIÊNG (không gộp vào Promise.all trên, giữ
    // đúng shape khoá bởi test), chỉ chạy khi có datasetId.
    const datasetMembershipRefs = datasetId ? await getDatasetMembershipCustomerRefs(datasetId) : [];
    const datasetMembershipSet = new Set(datasetMembershipRefs.map(ref => ref.customer_id));
    // NHÓM RIÊNG — ĐƯỜNG XEM BỔ SUNG (additional read path, KHÔNG thay thế
    // authority /khach-hang hiện có) — query RIÊNG (không gộp vào Promise.all
    // 4-tuple ở trên, giữ đúng shape khoá bởi test cùng tinh thần
    // datasetMembershipRefs): customer_id của MỌI Nhóm riêng mà user là
    // Leader/Sale thành viên (NEW policy, xem private-group-auth.ts đầu
    // file) — 3 query cố định, KHÔNG phụ thuộc allCustomers.length nên KHÔNG
    // N+1. Guard-trả-rỗng khi Postgres CRM tắt (route vẫn luôn chạy).
    const privateGroupVisibleIds = await getPrivateGroupVisibleCustomerIdsForEmployee(user.id_nhan_vien);
    // Khách thuộc BẤT KỲ Nhóm riêng nào — không tính là "Chưa vào Campaign"
    // (đã có người chăm sóc riêng), để Chia nhanh/Chọn khách không lấy nhầm.
    // Query riêng, giữ nguyên shape Promise.all ở trên.
    const privateGroupCustomerSet = new Set((await getPrivateGroupCustomerRefs()).map(ref => ref.customer_id));
    const isAdmin = isCrmAdmin(user);

    let total: number;
    let filteredTotal: number;
    let campaignSummary: { inCampaign: number; inPrivateGroup: number; notInCampaign: number };
    let paginatedData: KhachHang[];
    const start = (page - 1) * limit;

    // Batch 2 — Postgres path: WHERE/count/skip/take THẬT trên DB thay vì
    // getKhachHang() (load NGUYÊN bảng) -> JS filter -> slice. Google Sheets
    // path (isPostgresEnabled('crm') === false) giữ NGUYÊN 100% code cũ bên
    // dưới — Sheets không có SQL, không thể đẩy where/pagination xuống được,
    // và route PHẢI luôn hoạt động dù Postgres CRM tắt (xem toàn bộ guard-
    // trả-rỗng ở các hàm private-group/dataset phía trên).
    if (isPostgresEnabled('crm')) {
      const filters: KhachHangListFilters = { id, search, nguon, sale, du_an, from, to };
      const baseWhere = buildKhachHangBaseWhere(user, isAdmin, projects, employees, privateGroupVisibleIds, filters);

      // campaignStatus/datasetId là filter MỚI, tách biệt hoàn toàn khỏi
      // total/campaignSummary (tính trên baseWhere, KHÔNG gồm 2 filter này) —
      // giữ ĐÚNG ý nghĩa "total" đã khoá (xem comment gốc: Customer Range +
      // "Chọn tất cả N phù hợp bộ lọc" phụ thuộc con số này).
      const extraConditions: Prisma.KhachHangWhereInput[] = [];
      if (campaignStatus === 'in_campaign') extraConditions.push({ id_khach_hang: { in: [...membershipSet] } });
      else if (campaignStatus === 'not_in_campaign') extraConditions.push({ id_khach_hang: { notIn: [...membershipSet, ...privateGroupCustomerSet] } });
      if (datasetId) extraConditions.push({ id_khach_hang: { in: [...datasetMembershipSet] } });
      const filteredWhere = extraConditions.length > 0 ? { AND: [baseWhere, ...extraConditions] } : baseWhere;

      const privateGroupOnlyIds = [...privateGroupCustomerSet].filter(customerId => !membershipSet.has(customerId));
      const [totalCount, inCampaignCount, filteredTotalCount, rows, inPrivateGroupCount] = await Promise.all([
        prisma.khachHang.count({ where: baseWhere }),
        membershipSet.size > 0
          ? prisma.khachHang.count({ where: { AND: [baseWhere, { id_khach_hang: { in: [...membershipSet] } }] } })
          : Promise.resolve(0),
        prisma.khachHang.count({ where: filteredWhere }),
        prisma.khachHang.findMany({ where: filteredWhere, orderBy: [{ ngay_tao: 'desc' }, { id_khach_hang: 'asc' }], skip: start, take: limit }),
        privateGroupOnlyIds.length > 0
          ? prisma.khachHang.count({ where: { AND: [baseWhere, { id_khach_hang: { in: privateGroupOnlyIds } }] } })
          : Promise.resolve(0),
      ]);

      total = totalCount;
      campaignSummary = { inCampaign: inCampaignCount, inPrivateGroup: inPrivateGroupCount, notInCampaign: total - inCampaignCount - inPrivateGroupCount };
      filteredTotal = filteredTotalCount;
      paginatedData = rows.map(toKhachHang);
    } else {
      const allCustomers = await getKhachHang();
      // Visibility = existing CRM ownership (canViewCustomer/isDirectManager,
      // KHÔNG đổi) OR private-group-membership (privateGroupVisibleIds) — Nhóm
      // riêng CHỈ CỘNG THÊM đường xem, không thay thế authority cũ.
      let data = allCustomers.filter(customer => canViewCustomer(user, customer, projects)
        || isDirectManager(user, customer, employees)
        || privateGroupVisibleIds.has(customer.id_khach_hang));

      if (id) data = data.filter(kh => kh.id_khach_hang === id);
      // Apply filters
      if (search) {
        const q = search.toLowerCase();
        data = data.filter(kh =>
          kh.ten_KH.toLowerCase().includes(q) ||
          kh.so_dien_thoai.includes(q) ||
          kh.email.toLowerCase().includes(q)
        );
      }
      if (nguon) data = data.filter(kh => kh.nguon === nguon);
      if (sale === '__none__') data = data.filter(kh => !kh.sale_phu_trach);
      else if (sale) data = data.filter(kh => kh.sale_phu_trach === sale);
      if (du_an) data = data.filter(kh => kh.du_an === du_an);
      if (from) data = data.filter(kh => new Date(kh.ngay_tao) >= new Date(from));
      if (to) data = data.filter(kh => new Date(kh.ngay_tao) <= new Date(to + 'T23:59:59'));

      // "total" giữ NGUYÊN ý nghĩa cũ (khớp mọi filter phía trên, KHÔNG tính
      // campaignStatus) — Customer Range trên client (validateListRangeAgainstTotal)
      // và "Chọn tất cả N phù hợp bộ lọc" đều dựa vào đúng con số này, và
      // resolveCustomerIdsByRange/resolveCustomerIdsByFilter (Locked authority)
      // cũng KHÔNG biết gì về campaignStatus — đổi ý nghĩa "total" ở đây sẽ làm
      // range/select-all lệch với dữ liệu server thật sự resolve khi submit.
      total = data.length;
      campaignSummary = summarizeCampaignMembership(data.map(kh => kh.id_khach_hang), membershipSet, privateGroupCustomerSet);

      // campaignStatus là filter MỚI, tách biệt hoàn toàn khỏi total/scope ở
      // trên — chỉ thu hẹp tập hiển thị + phân trang, không đụng "total".
      data = data.filter(kh => matchesCampaignStatusFilter(kh.id_khach_hang, membershipSet, campaignStatus, privateGroupCustomerSet));
      // CUSTOMER DATASET — cùng tinh thần campaignStatus: filter MỚI, không đụng
      // "total" (đã tính ở trên trước khi áp dụng cả 2 filter này).
      if (datasetId) data = data.filter(kh => datasetMembershipSet.has(kh.id_khach_hang));

      filteredTotal = data.length;
      paginatedData = data.slice(start, start + limit);
    }
    // Badge/tooltip "Đã vào Campaign": chỉ query tên Campaign cho id CỦA TRANG
    // ĐANG HIỂN THỊ (tối đa `limit` dòng) đã có membership — 1 query duy nhất,
    // không tải toàn bộ CampaignMembership/Customer object nào khác về.
    const campaignByCustomer = await getCampaignNamesByCustomerIds(
      paginatedData.filter(kh => membershipSet.has(kh.id_khach_hang)).map(kh => kh.id_khach_hang),
    );

    // BADGE NHÓM RIÊNG — cùng tinh thần campaignByCustomer: chỉ query cho
    // customer_id CỦA TRANG ĐANG HIỂN THỊ (paginatedData), KHÔNG N+1. Permission
    // filtering (actor có được biết tên group này không) nằm ở
    // buildCustomerGroupBadges (tái dùng canViewGroupCustomer — KHÔNG duplicate
    // rule ở đây/frontend) — response CHỈ chứa badge actor thực sự được phép
    // biết, không trả nguyên rồi tin client tự ẩn.
    const pageCustomerIds = paginatedData.map(kh => kh.id_khach_hang);
    const privateGroupLinks = await getPrivateGroupLinksForCustomers(pageCustomerIds);
    const privateGroupIds = [...new Set(privateGroupLinks.map(l => l.group_id))];
    const privateGroups = await getPrivateGroupsByIds(privateGroupIds);
    const privateGroupsById = new Map(privateGroups.map(g => [g.id, g]));
    // Members CỦA ĐÚNG các group được tham chiếu bởi trang (privateGroupIds,
    // thường 0-1 nhóm/trang) — buildCustomerGroupBadges cần biết actor có
    // phải THÀNH VIÊN của group đó không (NEW READ policy) — KHÔNG N+1.
    const privateGroupMembers = await getPrivateGroupMembersForGroups(privateGroupIds);
    const privateGroupByCustomer = buildCustomerGroupBadges(user, privateGroupLinks, privateGroupsById, privateGroupMembers);

    return NextResponse.json({
      success: true,
      data: paginatedData,
      total,
      filteredTotal,
      campaignSummary,
      campaignByCustomer,
      privateGroupByCustomer,
      page,
      limit,
    });
  } catch (error) {
    console.error('KhachHang GET error:', error);
    return NextResponse.json({ success: false, error: 'Lỗi đọc dữ liệu' }, { status: 500 });
  }
}

// "Thêm khách hàng" mở cho MỌI user CRM hợp lệ (không chỉ Admin — locked
// business decision) — mọi user đã đăng nhập (getCrmSessionUser() non-null)
// đều là "user CRM hợp lệ"; việc vào được trang /khach-hang đã có gate riêng
// ở tầng trang, đây là authority SERVER cho chính hành động tạo khách, không
// chỉ bỏ UI gate mà quên server gate.
export async function POST(request: NextRequest) {
  try {
    const user = await getCrmSessionUser();
    if (!user) return NextResponse.json({ success: false, error: 'Chưa đăng nhập' }, { status: 401 });
    const body = await request.json();

    // ✅ Validate
    if (!body.ten_KH || !body.so_dien_thoai) {
      return NextResponse.json(
        { success: false, error: 'Thiếu tên hoặc SĐT' },
        { status: 400 }
      );
    }

    // Non-admin tự nhập -> LUÔN tự gán chính mình làm sale_phu_trach (không
    // tin sale_phu_trach client gửi lên — tránh 1 Sale gán khách cho đồng
    // nghiệp khác mà không có quyền). Đây CHÍNH LÀ cách "Sale tự nhập mặc
    // định được quyền chăm sóc" hoạt động — canViewCustomer (crm-auth.ts) đã
    // cho phép xem theo đúng sale_phu_trach === tên mình, không cần thêm
    // authority mới cho /khach-hang. Admin giữ nguyên hành vi cũ (tự chọn
    // hoặc để trống).
    const sale_phu_trach = isCrmAdmin(user) ? (body.sale_phu_trach || '') : user.ho_ten;

    // Nhóm riêng (Flow D) CHỈ hoạt động khi Postgres CRM đã bật — cùng
    // ràng buộc với Campaign/Dataset (Private Group là model Postgres-only,
    // xem prisma/schema.prisma). Postgres tắt -> fallback đúng hành vi CŨ
    // (dedupe + tạo qua Google Sheets/PG non-transactional), KHÔNG có group-
    // link — trang /khach-hang vẫn phải luôn dùng được (cùng nguyên tắc với
    // getDatasetMembershipCustomerRefs/getCampaignMembershipCustomerRefs).
    if (isPostgresEnabled('crm') && process.env.DATABASE_URL) {
      try {
        const result = await createManualCustomerWithGroupLink({
          actor: user,
          ten_KH: body.ten_KH,
          so_dien_thoai: body.so_dien_thoai,
          email: body.email,
          nguon: body.nguon,
          nhu_cau: body.nhu_cau,
          ghi_chu: body.ghi_chu,
          du_an: body.du_an,
          sale_phu_trach,
          // Nhóm riêng (multi-group support) — string | undefined, server tự
          // validate lại actor có thực sự thuộc group này không (xem
          // resolveManualCustomerGroup trong createManualCustomerWithGroupLink),
          // KHÔNG tin groupId client gửi lên.
          groupId: typeof body.groupId === 'string' && body.groupId ? body.groupId : undefined,
        });
        return NextResponse.json({
          success: true,
          data: result.customer,
          privateGroup: result.groupLink ? { id: result.groupLink.group_id, name: result.groupLink.group_name } : null,
        });
      } catch (err) {
        if (err instanceof DuplicatePhoneError) {
          return NextResponse.json({ success: false, error: err.message }, { status: 409 });
        }
        if (err instanceof GroupSelectionRequiredError) {
          return NextResponse.json({ success: false, error: err.message, code: 'GROUP_SELECTION_REQUIRED' }, { status: 400 });
        }
        if (err instanceof GroupNotAllowedError) {
          return NextResponse.json({ success: false, error: err.message }, { status: 403 });
        }
        if (err instanceof TransactionalCrmRequiredError) {
          // Rơi xuống nhánh legacy bên dưới thay vì lỗi cứng — Postgres CRM
          // báo bật nhưng thật ra chưa migrate xong (hiếm, phòng thủ).
        } else {
          throw err;
        }
      }
    }

    // ─── Legacy path (Postgres CRM chưa bật) — hành vi GIỮ NGUYÊN như cũ,
    // chỉ bỏ gate Admin-only (đã chuyển lên trên) và dùng sale_phu_trach đã
    // tự gán ở trên. KHÔNG có group-link (Private Group cần Postgres). ────
    const rawSdt = body.so_dien_thoai ?? '';
    const sdt = rawSdt.startsWith('0')
      ? rawSdt
      : '0' + rawSdt;
    const phoneKey = (value: string) => value.replace(/\D/g, '').slice(-9);
    if ((await getKhachHang()).some(customer => phoneKey(customer.so_dien_thoai) === phoneKey(sdt))) {
      return NextResponse.json({ success: false, error: 'Số điện thoại đã tồn tại trong CRM' }, { status: 409 });
    }

    const kh: KhachHang = {
      id_khach_hang: `KH_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
      ngay_tao: new Date().toISOString(),
      ten_KH: body.ten_KH,
      so_dien_thoai: sdt,
      email: body.email || '',
      nguon: body.nguon || '',
      nhu_cau: body.nhu_cau || '',
      ghi_chu: body.ghi_chu || '',
      sale_phu_trach,
      label_khach: `${body.ten_KH} - ${sdt}`,
      du_an: body.du_an || '',
      telesale_phu_trach: body.telesale_phu_trach || '',
      sale_nhan_khach: body.sale_nhan_khach || '',
      trang_thai_cham_soc: body.trang_thai_cham_soc || 'Chưa gọi',
      muc_do_quan_tam: body.muc_do_quan_tam || 'Chưa xác định',
      so_lan_lien_he: 0,
      lich_su_cham_soc: '[]',
      trang_thai_ban_giao: 'Chưa bàn giao',
      lich_su_ban_giao: '[]',
    };

    await addKhachHang(kh);

    return NextResponse.json({ success: true, data: kh, privateGroup: null });

  } catch (error) {
    console.error('KhachHang POST error:', error);
    return NextResponse.json(
      { success: false, error: 'Lỗi thêm khách hàng' },
      { status: 500 }
    );
  }
}

export async function PUT(request: NextRequest) {
  try {
    const user = await getCrmSessionUser();
    if (!user) return NextResponse.json({ success: false, error: 'Chưa đăng nhập' }, { status: 401 });
    const body = await request.json();
    // Batch 2 — point lookup (findKhachHangById, PG: findUnique thật) thay vì
    // getKhachHang() nguyên bảng rồi .find() 1 dòng. projects/employees VẪN
    // load đủ (2 bảng nhỏ, không đổi) — canManageCustomer/isDirectManager cần
    // toàn bộ để check quyền, không phải chỉ 1 dòng.
    const [current, projects, employees] = await Promise.all([findKhachHangById(body.id_khach_hang), getDuAn(), getNhanVien()]);
    if (!current) return NextResponse.json({ success: false, error: 'Không tìm thấy khách hàng' }, { status: 404 });
    if (!canManageCustomer(user, current, projects) && !isDirectManager(user, current, employees)) {
      return NextResponse.json({ success: false, error: 'Không có quyền cập nhật khách hàng' }, { status: 403 });
    }

    const phoneKey = (value: string) => value.replace(/\D/g, '').slice(-9);
    const requestedPhone = String(body.so_dien_thoai ?? current.so_dien_thoai);
    if ((await getKhachHang()).some(customer => customer.id_khach_hang !== current.id_khach_hang
      && phoneKey(customer.so_dien_thoai) === phoneKey(requestedPhone))) {
      return NextResponse.json({ success: false, error: 'Số điện thoại đã tồn tại trong CRM' }, { status: 409 });
    }
    const safeUpdate: KhachHang = {
      ...current,
      ten_KH: String(body.ten_KH ?? current.ten_KH),
      so_dien_thoai: String(body.so_dien_thoai ?? current.so_dien_thoai),
      email: String(body.email ?? current.email),
      nguon: String(body.nguon ?? current.nguon),
      nhu_cau: String(body.nhu_cau ?? current.nhu_cau),
      ghi_chu: String(body.ghi_chu ?? current.ghi_chu),
      du_an: String(body.du_an ?? current.du_an ?? ''),
      label_khach: `${String(body.ten_KH ?? current.ten_KH)} - ${String(body.so_dien_thoai ?? current.so_dien_thoai)}`,
    };
    const updated = await updateKhachHang(safeUpdate);
    if (!updated) {
      return NextResponse.json({ success: false, error: 'Không tìm thấy khách hàng' }, { status: 404 });
    }
    return NextResponse.json({ success: true, data: safeUpdate });
  } catch (error) {
    console.error('KhachHang PUT error:', error);
    return NextResponse.json({ success: false, error: 'Lỗi cập nhật' }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const user = await getCrmSessionUser();
    if (!user) return NextResponse.json({ success: false, error: 'Chưa đăng nhập' }, { status: 401 });
    const { id } = await request.json();
    // Batch 2 — point lookup thay vì getKhachHang() nguyên bảng. pipelines/
    // campaignMemberships VẪN load đủ (customerDeleteBlockReason dùng chung
    // cho single-delete lẫn bulk-delete, đổi signature/scope của nó ngoài
    // phạm vi Batch 2 — xem Final Report mục "occurrences NOT converted").
    const [current, projects, employees, pipelines, campaignMemberships] = await Promise.all([
      findKhachHangById(id), getDuAn(), getNhanVien(), getPipeline(), getCampaignMembershipCustomerRefs(),
    ]);
    if (!current) return NextResponse.json({ success: false, error: 'Không tìm thấy khách hàng' }, { status: 404 });
    if (!canManageCustomer(user, current, projects) && !isDirectManager(user, current, employees)) {
      return NextResponse.json({ success: false, error: 'Không có quyền xóa khách hàng' }, { status: 403 });
    }
    const blockReason = customerDeleteBlockReason(current, pipelines, campaignMemberships);
    if (blockReason) {
      return NextResponse.json({ success: false, error: blockReason }, { status: 409 });
    }
    const deleted = await deleteKhachHang(id);
    if (!deleted) {
      return NextResponse.json({ success: false, error: 'Không tìm thấy khách hàng' }, { status: 404 });
    }
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('KhachHang DELETE error:', error);
    return NextResponse.json({ success: false, error: 'Lỗi xóa' }, { status: 500 });
  }
}
