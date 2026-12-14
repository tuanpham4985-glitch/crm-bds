'use client';

// Campaign Foundation (M1A) + Sale CSKH model — modal để: (a) Admin chọn/tạo
// Campaign + chọn Leader phụ trách + phân tập customer đã chọn (từ bảng
// Khách hàng) cho Sale, HOẶC (b) Leader phân đúng CÁC MEMBERSHIP CHƯA PHÂN
// của Campaign họ phụ trách (fixedCampaign — tái dùng từ CampaignCskhWorkQueue,
// bỏ qua bước chọn/tạo Campaign). KHÔNG đụng CSKH interaction/qualification —
// chỉ tạo/phân CampaignMembership. Không có role "Telesale" riêng — người
// được phân là nhân viên vai_tro 'Sale' (eligibleCampaignSales).
import { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { AlertTriangle, ArrowRight, Layers, Loader2, Save, Users, X } from 'lucide-react';
import type { Campaign, DuAn, NhanVien } from '@/lib/types';
import { eligibleCampaignSales, filterSalesByRegion, isActiveSale, listActiveSaleDepartments, listActiveSaleRegions, mergeRecipientNames, resolveDepartmentSaleNames } from '@/lib/campaign-sale-eligibility';

type Mode = 'none' | 'round_robin' | 'quantity';

interface DistributeResult {
  requested: number;
  notFound: string[];
  alreadyMember: number;
  alreadyAssigned: number;
  created: number;
  newlyAssigned: number;
  reassigned?: number;
  lockedHandoff?: number;
  privateGroupSkipped?: number;
  stillUnassigned: number;
  noEligiblePreviousAssignee?: number;
}

interface DistributePreview {
  requested: number;
  notFound: number;
  notMember: number;
  unassigned: number;
  assigned: number;
  assignedBySale: { telesale_id: string | null; telesale_name: string; count: number }[];
  lockedHandoff: number;
  privateGroupSkipped?: number;
}

export function CampaignDistributeModal({ customerIds, customerFilter, customerRange, employees, projects, isAdmin, fixedCampaign, onClose, onDone }: {
  /** Danh sách id tường minh do UI chọn từng dòng (page-local selection). */
  customerIds?: string[];
  /**
   * "Chọn tất cả N khách hàng phù hợp bộ lọc" — thay cho customerIds khi
   * Admin chọn TẤT CẢ khách hàng khớp bộ lọc hiện tại trên /khach-hang
   * (dataset có thể vài nghìn dòng, không gửi id list từ client). `count` chỉ
   * để hiển thị — server tự resolve lại id thật theo search/from/to khi submit
   * (xem POST /api/campaigns/[id]/distribute), không tin count từ client.
   */
  customerFilter?: { search?: string; from?: string; to?: string; nguon?: string; du_an?: string; datasetIds?: string[]; count: number };
  /**
   * REMEDIATION — "Chọn khách: Từ [x] đến [y]" trên /khach-hang (Customer
   * range theo STT, KHÁC hẳn membership_range của CampaignCskhWorkQueue —
   * đó chọn CampaignMembership ĐÃ TRONG Campaign để chia Sale, đây chọn
   * KhachHang MỚI để đưa vào Campaign). from/to là vị trí (STT), 1-indexed.
   * `count` chỉ để hiển thị — server resolve lại thật khi submit.
   */
  customerRange?: { from: number; to: number; search?: string; dateFrom?: string; dateTo?: string; nguon?: string; du_an?: string; datasetIds?: string[]; campaignStatus?: 'all' | 'in_campaign' | 'not_in_campaign'; count: number };
  employees: NhanVien[];
  projects: DuAn[];
  isAdmin: boolean;
  /** Khi có giá trị (Leader phân data cho Campaign của chính họ): bỏ qua bước chọn/tạo Campaign. */
  fixedCampaign?: { id: string; name: string; id_du_an?: string | null };
  onClose: () => void;
  onDone: () => void;
}) {
  const router = useRouter();
  const selectionCount = customerFilter ? customerFilter.count : customerRange ? customerRange.count : (customerIds?.length ?? 0);
  const [campaigns, setCampaigns] = useState<Campaign[]>([]);
  const [loadingCampaigns, setLoadingCampaigns] = useState(!fixedCampaign);
  const [campaignId, setCampaignId] = useState<string>('');
  const [creatingNew, setCreatingNew] = useState(false);
  const [newName, setNewName] = useState('');
  const [newProjectId, setNewProjectId] = useState('');
  const [newLeaderName, setNewLeaderName] = useState('');
  const [selectedSales, setSelectedSales] = useState<string[]>([]);
  const [mode, setMode] = useState<Mode>('none');
  const [quantities, setQuantities] = useState<Record<string, number>>({});
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<DistributeResult | null>(null);
  // Chỉ set khi lần submit này THỰC SỰ vừa tạo Campaign mới (không phải chọn
  // Campaign có sẵn) — dùng để hiện đúng câu "Đã tạo Campaign X với Y khách
  // hàng" + link "đi thẳng" sang CSKH → Theo Campaign của ĐÚNG Campaign đó.
  const [createdCampaign, setCreatedCampaign] = useState<{ id: string; name: string } | null>(null);
  const [preview, setPreview] = useState<DistributePreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [reassignAssigned, setReassignAssigned] = useState(false);
  const [avoidPreviousAssignees, setAvoidPreviousAssignees] = useState(false);

  const activeCampaign = fixedCampaign || campaigns.find(item => item.id === campaignId);
  // Chưa chọn/tạo Campaign nào (bước tạo mới của Admin — POST /api/campaigns
  // chỉ Admin gọi được) -> chưa có gì để thu hẹp, coi như không giới hạn.
  // Khi ĐÃ có activeCampaign: dùng đúng eligibleCampaignSales — nếu Leader
  // không có roster đáng tin cậy, kết quả blocked:true và KHÔNG được rơi về
  // toàn bộ Sale công ty (đúng kiến trúc đã duyệt).
  const eligibility = activeCampaign
    ? eligibleCampaignSales(isAdmin, activeCampaign, projects, employees)
    : { blocked: false as const, scoped: false, sales: employees.filter(isActiveSale) };
  const eligibleSales = eligibility.blocked ? [] : eligibility.sales;

  // CUSTOMER_DEPARTMENT_DISTRIBUTION — "Phòng" CHỈ là bulk selector cho
  // selectedSales, KHÔNG phải recipient/allocation level mới. Danh sách
  // Phòng + resolve theo Phòng đều là hàm THUẦN tái dùng từ
  // campaign-sale-eligibility.ts (test riêng ở đó) — không tự viết lại logic
  // ở component, không fetch thêm (employees đã có sẵn từ props).
  // Khu vực — bộ lọc hiển thị: thu hẹp danh sách Sale + danh sách Phòng.
  // Sale đã tick nhưng bị bộ lọc ẩn VẪN được phân (báo rõ số đang ẩn).
  const activeSaleRegions = useMemo(() => listActiveSaleRegions(employees), [employees]);
  const [regionFilter, setRegionFilter] = useState('');
  const [saleSearch, setSaleSearch] = useState('');
  const regionSales = filterSalesByRegion(eligibleSales, regionFilter);
  const normalizeSaleName = (value: string) => value.toLocaleLowerCase('vi').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').trim();
  const visibleSales = regionSales.filter(item => normalizeSaleName(item.ho_ten).includes(normalizeSaleName(saleSearch)));
  const activeSaleDepartments = useMemo(
    () => listActiveSaleDepartments(filterSalesByRegion(employees, regionFilter)),
    [employees, regionFilter],
  );
  const [deptFeedback, setDeptFeedback] = useState<{ dept: string; matched: number } | null>(null);
  const hiddenSelectedCount = selectedSales.filter(name => !visibleSales.some(item => item.ho_ten === name)).length;
  const allVisibleSelected = visibleSales.length > 0 && visibleSales.every(item => selectedSales.includes(item.ho_ten));

  function toggleAllVisible() {
    const names = visibleSales.map(item => item.ho_ten);
    setSelectedSales(current => allVisibleSelected
      ? current.filter(name => !names.includes(name))
      : mergeRecipientNames(current, names));
  }

  function handleDeptSelect(event: React.ChangeEvent<HTMLSelectElement>) {
    const dept = event.target.value;
    event.target.value = ''; // one-shot action, không giữ lại lựa chọn trên select
    if (!dept) return;
    // resolveDepartmentSaleNames chỉ giao với eligibleSales hiện có (roster
    // Dự án/Admin-scope đã áp dụng sẵn) — Department bulk-select KHÔNG được
    // bypass eligibility.
    const names = resolveDepartmentSaleNames(regionSales, dept);
    setSelectedSales(current => mergeRecipientNames(current, names));
    setDeptFeedback({ dept, matched: names.length });
  }

  useEffect(() => {
    if (eligibility.blocked && mode !== 'none') setMode('none');
  }, [eligibility.blocked, mode]);

  useEffect(() => {
    if (fixedCampaign) return;
    (async () => {
      setLoadingCampaigns(true);
      try {
        const res = await fetch('/api/campaigns');
        const data = await res.json();
        if (data.success) {
          setCampaigns(data.data);
          if (data.data.length === 0) setCreatingNew(true);
        }
      } catch { /* để trống, form vẫn dùng được cho tạo mới */ }
      finally { setLoadingCampaigns(false); }
    })();
  }, [fixedCampaign]);

  // Cùng payload chọn khách cho cả lần preview (cảnh báo) lẫn lần ghi thật.
  const selectionPayload = (customerFilter
    ? { customer_filter: { search: customerFilter.search, from: customerFilter.from, to: customerFilter.to, nguon: customerFilter.nguon, du_an: customerFilter.du_an, datasetIds: customerFilter.datasetIds } }
    : customerRange
      ? { customer_range: { from: customerRange.from, to: customerRange.to, search: customerRange.search, dateFrom: customerRange.dateFrom, dateTo: customerRange.dateTo, nguon: customerRange.nguon, du_an: customerRange.du_an, datasetIds: customerRange.datasetIds, campaignStatus: customerRange.campaignStatus } }
      : { customer_ids: customerIds });
  // Key dạng chuỗi — prop customerIds có thể là mảng mới mỗi lần parent render.
  const selectionKey = JSON.stringify(selectionPayload);

  // Cảnh báo TRƯỚC khi xác nhận: khách đã có Sale trong Campaign đang chọn sẽ
  // bị bỏ qua (giữ Sale cũ) trừ khi Admin tick "Thu hồi & chia lại".
  // Campaign tạo mới chưa có ai -> không cần kiểm tra.
  const previewCampaignId = creatingNew && !fixedCampaign ? '' : (fixedCampaign?.id || campaignId);
  useEffect(() => {
    setPreview(null);
    setReassignAssigned(false);
    setAvoidPreviousAssignees(false);
    if (!previewCampaignId) return;
    let cancelled = false;
    setPreviewLoading(true);
    (async () => {
      try {
        const res = await fetch(`/api/campaigns/${previewCampaignId}/distribute`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...JSON.parse(selectionKey), preview: true }),
        });
        const data = await res.json();
        if (!cancelled && data.success) setPreview(data.data);
      } catch { /* chỉ là cảnh báo — lỗi thì không hiện */ }
      finally { if (!cancelled) setPreviewLoading(false); }
    })();
    return () => { cancelled = true; };
  }, [previewCampaignId, selectionKey]);

  // Khớp planBulkDistribution: khách đang thuộc chính 1 Sale đã chọn hoặc đã
  // chuyển giao (handoff) không bao giờ bị chia lại.
  const selectedSaleIds = new Set(employees.filter(item => selectedSales.includes(item.ho_ten)).map(item => item.id_nhan_vien));
  const reassignableCount = preview && mode !== 'none'
    ? Math.max(0, preview.assignedBySale
      .filter(item => avoidPreviousAssignees || !(item.telesale_id && selectedSaleIds.has(item.telesale_id)))
      .reduce((sum, item) => sum + item.count, 0) - preview.lockedHandoff)
    : 0;
  const willDistributeCount = preview ? preview.notMember + preview.unassigned + (reassignAssigned ? reassignableCount : 0) : 0;

  function toggleSale(name: string) {
    setSelectedSales(current => current.includes(name) ? current.filter(item => item !== name) : [...current, name]);
  }

  async function submit() {
    setError('');
    if (!fixedCampaign) {
      if (creatingNew && !newName.trim()) { setError('Nhập tên Campaign.'); return; }
      if (!creatingNew && !campaignId) { setError('Chọn một Campaign.'); return; }
    }
    if ((mode === 'round_robin' || mode === 'quantity') && eligibility.blocked) {
      setError(eligibility.reason);
      return;
    }
    if ((mode === 'round_robin' || mode === 'quantity') && selectedSales.length === 0) {
      setError('Chọn ít nhất 1 Sale để phân, hoặc chọn "Chưa phân (chỉ thêm vào Campaign)".');
      return;
    }
    setSubmitting(true);
    try {
      let targetId = fixedCampaign?.id || campaignId;
      if (!fixedCampaign && creatingNew) {
        const project = projects.find(item => item.id_du_an === newProjectId);
        const leader = employees.find(item => item.ho_ten === newLeaderName);
        const createRes = await fetch('/api/campaigns', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: newName.trim(),
            ...(project ? { id_du_an: project.id_du_an, ten_du_an: project.ten_du_an } : {}),
            owner_id: leader?.id_nhan_vien || undefined,
            owner_name: leader?.ho_ten || undefined,
          }),
        });
        const created = await createRes.json();
        if (!created.success) throw new Error(created.error);
        targetId = created.data.id;
        setCreatedCampaign({ id: created.data.id, name: created.data.name });
      }
      const distributeRes = await fetch(`/api/campaigns/${targetId}/distribute`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...selectionPayload,
          telesale_names: selectedSales, mode, quantities,
          reassign_assigned: isAdmin && mode !== 'none' && reassignAssigned,
          avoid_previous_assignees: isAdmin && mode === 'round_robin' && reassignAssigned && avoidPreviousAssignees,
        }),
      });
      const distributed = await distributeRes.json();
      if (!distributed.success) throw new Error(distributed.error);
      setResult(distributed.data);
      onDone();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Không thể phân data vào Campaign.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content" style={{ maxWidth: 620 }} onClick={event => event.stopPropagation()}>
        <div className="modal-header">
          <h3 className="modal-title"><Layers size={18} /> {fixedCampaign ? `Phân Sale — ${fixedCampaign.name}` : 'Thêm vào Campaign & phân Sale'}</h3>
          <button className="btn btn-ghost btn-icon" onClick={onClose}><X size={18} /></button>
        </div>
        <div className="modal-body">
          {result ? (
            <div>
              <div style={{ padding: 12, background: '#ecfdf5', color: '#047857', borderRadius: 8, marginBottom: 12, fontWeight: 600 }}>
                {createdCampaign
                  ? `Đã tạo Campaign "${createdCampaign.name}" với ${result.created} khách hàng.`
                  : 'Đã xử lý xong.'}
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, fontSize: 13 }}>
                <div>Đã chọn: <strong>{result.requested}</strong></div>
                <div>Đã có sẵn trong Campaign: <strong>{result.alreadyMember}</strong></div>
                <div>Vừa thêm mới: <strong>{result.created}</strong></div>
                <div>Đã phân từ trước: <strong>{result.alreadyAssigned}</strong></div>
                <div>Vừa phân Sale: <strong>{result.newlyAssigned}</strong></div>
                {(result.reassigned ?? 0) > 0 && <div>Trong đó thu hồi & chia lại: <strong>{result.reassigned}</strong></div>}
                {(result.lockedHandoff ?? 0) > 0 && <div>Đã chuyển giao (giữ nguyên): <strong>{result.lockedHandoff}</strong></div>}
                {(result.noEligiblePreviousAssignee ?? 0) > 0 && <div style={{ gridColumn: '1 / -1', color: '#9a3412' }}>Không còn Sale phù hợp vì đã từng nhận: <strong>{result.noEligiblePreviousAssignee}</strong></div>}
                {(result.privateGroupSkipped ?? 0) > 0 && <div style={{ gridColumn: '1 / -1' }}>Bỏ qua vì thuộc Nhóm riêng: <strong>{result.privateGroupSkipped}</strong></div>}
                <div style={{ gridColumn: '1 / -1' }}>Còn chưa phân: <strong>{result.stillUnassigned}</strong></div>
                {result.notFound.length > 0 && <div style={{ color: '#b91c1c' }}>Không tìm thấy: <strong>{result.notFound.length}</strong></div>}
              </div>
              {!fixedCampaign && (
                <button
                  className="btn btn-secondary"
                  style={{ marginTop: 14, width: '100%', justifyContent: 'center' }}
                  onClick={() => router.push(`/phan-khach?mode=campaign&campaignId=${createdCampaign?.id || campaignId}`)}
                >
                  Đi tới CSKH → Theo Campaign <ArrowRight size={15} />
                </button>
              )}
            </div>
          ) : (
            <>
              {error && <div style={{ background: '#fef2f2', color: '#b91c1c', borderRadius: 7, padding: 10, marginBottom: 12 }}>{error}</div>}
              <div style={{ padding: 10, background: '#f8fafc', borderRadius: 7, marginBottom: 14, fontSize: 13 }}>
                <Users size={14} style={{ verticalAlign: -2, marginRight: 5 }} />
                Đang thao tác trên <strong>{selectionCount}</strong> khách hàng đã chọn.
              </div>

              {fixedCampaign ? (
                <div className="form-group">
                  <label className="form-label">Campaign</label>
                  <div style={{ padding: '8px 12px', background: '#f8fafc', borderRadius: 7, fontSize: 13, fontWeight: 600 }}>{fixedCampaign.name}</div>
                </div>
              ) : (
                <div className="form-group">
                  <label className="form-label">Campaign</label>
                  {loadingCampaigns ? <Loader2 size={16} className="spin" /> : (
                    <>
                      {!creatingNew && (
                        <select className="form-select" value={campaignId} onChange={event => setCampaignId(event.target.value)}>
                          <option value="">— Chọn Campaign —</option>
                          {campaigns.map(item => <option key={item.id} value={item.id}>{item.name}{item.ten_du_an ? ` · ${item.ten_du_an}` : ''}</option>)}
                        </select>
                      )}
                      <button type="button" className="btn btn-ghost btn-sm" style={{ marginTop: 6 }} onClick={() => setCreatingNew(current => !current)}>
                        {creatingNew ? '← Chọn Campaign có sẵn' : '+ Tạo Campaign mới'}
                      </button>
                    </>
                  )}
                </div>
              )}

              {!fixedCampaign && creatingNew && (
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                  <div className="form-group">
                    <label className="form-label">Tên Campaign *</label>
                    <input className="form-input" value={newName} onChange={event => setNewName(event.target.value)} placeholder="VD: Green Paradise - đợt 1" />
                  </div>
                  <div className="form-group">
                    <label className="form-label">Dự án <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>(tuỳ chọn)</span></label>
                    <select className="form-select" value={newProjectId} onChange={event => setNewProjectId(event.target.value)}>
                      <option value="">— Chưa chọn, Sale sẽ gán theo từng khách —</option>
                      {projects.filter(item => item.hien_thi !== 0).map(item => <option key={item.id_du_an} value={item.id_du_an}>{item.ten_du_an}</option>)}
                    </select>
                  </div>
                  <div className="form-group" style={{ gridColumn: '1 / -1' }}>
                    <label className="form-label">Leader phụ trách</label>
                    <select className="form-select" value={newLeaderName} onChange={event => setNewLeaderName(event.target.value)}>
                      <option value="">— Chưa cấu hình —</option>
                      {employees.filter(item => item.trang_thai !== 'Nghỉ việc').map(item => <option key={item.id_nhan_vien} value={item.ho_ten}>{item.ho_ten} · {item.employee_type}</option>)}
                    </select>
                  </div>
                </div>
              )}

              {eligibility.blocked && (
                <div style={{ padding: 12, background: '#fff7ed', color: '#9a3412', borderRadius: 8, fontSize: 13, marginBottom: 14 }}>
                  {eligibility.reason}
                </div>
              )}

              <div className="form-group">
                <label className="form-label">Cách phân Sale</label>
                <div style={{ display: 'flex', gap: 14, fontSize: 13 }}>
                  <label style={{ display: 'flex', gap: 5, alignItems: 'center' }}>
                    <input type="radio" checked={mode === 'none'} onChange={() => setMode('none')} /> Chưa phân (chỉ thêm vào Campaign)
                  </label>
                  <label style={{ display: 'flex', gap: 5, alignItems: 'center', opacity: eligibility.blocked ? 0.5 : 1 }}>
                    <input type="radio" checked={mode === 'round_robin'} disabled={eligibility.blocked} onChange={() => setMode('round_robin')} /> Chia đều (round-robin)
                  </label>
                  <label style={{ display: 'flex', gap: 5, alignItems: 'center', opacity: eligibility.blocked ? 0.5 : 1 }}>
                    <input type="radio" checked={mode === 'quantity'} disabled={eligibility.blocked} onChange={() => setMode('quantity')} /> Theo số lượng
                  </label>
                </div>
              </div>

              {!eligibility.blocked && mode !== 'none' && (
                <div className="form-group">
                  <label className="form-label">Chọn Sale</label>
                  <input className="form-input" style={{ marginBottom: 8 }} value={saleSearch} onChange={event => setSaleSearch(event.target.value)} placeholder="Tìm tên Sale" aria-label="Tìm tên Sale" />
                  {activeSaleRegions.length > 0 && (
                    <div style={{ marginBottom: 8 }}>
                      <select className="form-select" value={regionFilter} onChange={event => { setRegionFilter(event.target.value); setDeptFeedback(null); }} style={{ fontSize: 12.5 }}>
                        <option value="">Tất cả khu vực</option>
                        {activeSaleRegions.map(region => <option key={region} value={region}>{region}</option>)}
                      </select>
                    </div>
                  )}
                  {activeSaleDepartments.length > 0 && (
                    <div style={{ marginBottom: 8 }}>
                      <select className="form-select" defaultValue="" onChange={handleDeptSelect} style={{ fontSize: 12.5 }}>
                        <option value="">— Chọn theo Phòng để tự động tick —</option>
                        {activeSaleDepartments.map(dept => <option key={dept} value={dept}>{dept}</option>)}
                      </select>
                      {deptFeedback && (
                        <p style={{ fontSize: 11.5, color: deptFeedback.matched === 0 ? '#b91c1c' : 'var(--text-muted)', margin: '4px 0 0' }}>
                          {deptFeedback.matched === 0
                            ? `Phòng "${deptFeedback.dept}" không có Sale nào trong phạm vi Campaign này.`
                            : `Đã chọn ${deptFeedback.matched} Sale thuộc Phòng "${deptFeedback.dept}"${regionFilter ? ` (khu vực ${regionFilter})` : ''}.`}
                        </p>
                      )}
                    </div>
                  )}
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12, color: 'var(--text-muted)', marginBottom: 6 }}>
                    <span>
                      Đã chọn <strong>{selectedSales.length}</strong> Sale
                      {hiddenSelectedCount > 0 && ` (${hiddenSelectedCount} đang ẩn bởi bộ lọc)`}
                    </span>
                    {visibleSales.length > 0 && (
                      <button type="button" className="btn btn-ghost btn-sm" onClick={toggleAllVisible}>
                        {allVisibleSelected ? 'Bỏ chọn tất cả' : `Chọn tất cả (${visibleSales.length})`}
                      </button>
                    )}
                  </div>
                  <div style={{ maxHeight: 200, overflowY: 'auto', border: '1px solid var(--border)', borderRadius: 8 }}>
                    {visibleSales.length === 0 && <div style={{ padding: 10, fontSize: 12, color: 'var(--text-muted)' }}>{saleSearch.trim() ? 'Không tìm thấy Sale phù hợp với tên và khu vực đã chọn.' : regionFilter ? `Không có Sale nào thuộc khu vực "${regionFilter}" trong phạm vi Campaign này.` : 'Không có Sale nào đang hoạt động trong phạm vi Campaign này.'}</div>}
                    {visibleSales.map(item => (
                      <div key={item.id_nhan_vien} style={{ display: 'flex', alignItems: 'center', gap: 9, padding: '8px 12px', borderBottom: '1px solid var(--border)' }}>
                        <input type="checkbox" checked={selectedSales.includes(item.ho_ten)} onChange={() => toggleSale(item.ho_ten)} />
                        <span style={{ flex: 1, fontSize: 13 }}>
                          {item.ho_ten}
                          {(item.phong_KD || item.khu_vuc) && (
                            <span style={{ marginLeft: 6, fontSize: 11.5, color: 'var(--text-muted)' }}>
                              {[item.phong_KD, item.khu_vuc].filter(Boolean).join(' · ')}
                            </span>
                          )}
                        </span>
                        {mode === 'quantity' && selectedSales.includes(item.ho_ten) && (
                          <input
                            type="number" min={0} className="form-input" style={{ width: 72, fontSize: 12 }}
                            value={quantities[item.ho_ten] ?? ''}
                            onChange={event => setQuantities(current => ({ ...current, [item.ho_ten]: Number(event.target.value) || 0 }))}
                            placeholder="SL"
                          />
                        )}
                      </div>
                    ))}
                  </div>
                  {mode === 'quantity' && (
                    <p style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 6 }}>
                      Phần dư sau khi chia đủ số lượng sẽ được thêm vào Campaign ở trạng thái Chưa phân.
                    </p>
                  )}
                </div>
              )}

              {previewLoading && (
                <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>
                  <Loader2 size={13} className="spin" style={{ verticalAlign: -2 }} /> Đang kiểm tra khách đã chọn…
                </div>
              )}
              {preview && (preview.privateGroupSkipped ?? 0) > 0 && (
                <div style={{ padding: 10, background: '#eff6ff', color: '#1e40af', borderRadius: 8, fontSize: 12.5, marginTop: 4, marginBottom: 6 }}>
                  {preview.privateGroupSkipped} khách thuộc Nhóm riêng sẽ được bỏ qua (không thêm vào Campaign) — tránh trùng người chăm sóc.
                </div>
              )}
              {preview && preview.assigned > 0 && (
                <div style={{ padding: 12, background: '#fff7ed', color: '#9a3412', borderRadius: 8, fontSize: 13, marginTop: 4 }}>
                  <div style={{ display: 'flex', gap: 6, alignItems: 'flex-start', fontWeight: 600 }}>
                    <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
                    <span>
                      {preview.assigned}/{preview.requested - (preview.privateGroupSkipped ?? 0)} khách đã có Sale trong Campaign này
                      {!reassignAssigned && ' — sẽ GIỮ NGUYÊN Sale cũ, không chia lại'}.
                    </span>
                  </div>
                  <div style={{ marginTop: 6, fontSize: 12.5 }}>
                    {preview.assignedBySale.map(item => `${item.telesale_name}: ${item.count}`).join(' · ')}
                  </div>
                  <div style={{ marginTop: 6, fontSize: 12.5 }}>
                    Sẽ thêm/phân mới: <strong>{willDistributeCount}</strong> khách
                    {' '}({preview.notMember} chưa vào Campaign, {preview.unassigned} chưa có Sale
                    {reassignAssigned && reassignableCount > 0 ? `, ${reassignableCount} thu hồi & chia lại` : ''}).
                  </div>
                  {isAdmin && mode !== 'none' && (
                    <label style={{ display: 'flex', gap: 6, alignItems: 'flex-start', marginTop: 10, color: '#7c2d12', cursor: 'pointer' }}>
                      <input type="checkbox" checked={reassignAssigned} onChange={event => setReassignAssigned(event.target.checked)} style={{ marginTop: 2 }} />
                      <span>
                        <strong>Thu hồi & chia lại</strong> khách đang thuộc Sale khác cho các Sale đã chọn
                        {reassignableCount > 0 ? ` (${reassignableCount} khách)` : ''}.
                        {' '}Sale cũ sẽ không còn thấy các khách này; lịch sử chăm sóc được giữ nguyên.
                        {preview.lockedHandoff > 0 && ` ${preview.lockedHandoff} khách đã chuyển giao luôn giữ nguyên.`}
                      </span>
                    </label>
                  )}
                  {isAdmin && mode === 'round_robin' && reassignAssigned && (
                    <label style={{ display: 'flex', gap: 6, alignItems: 'flex-start', marginTop: 10, color: '#166534', cursor: 'pointer' }}>
                      <input type="checkbox" checked={avoidPreviousAssignees} onChange={event => setAvoidPreviousAssignees(event.target.checked)} style={{ marginTop: 2 }} />
                      <span><strong>Không chia lại cho Sale đã từng nhận khách</strong>. Áp dụng theo lịch sử của từng khách trong Campaign này; lịch sử chăm sóc vẫn được giữ nguyên.</span>
                    </label>
                  )}
                </div>
              )}
              {preview && preview.assigned === 0 && preview.requested - (preview.privateGroupSkipped ?? 0) > 0 && (
                <div style={{ fontSize: 12.5, color: 'var(--text-muted)', marginTop: 4 }}>
                  Cả {preview.requested - (preview.privateGroupSkipped ?? 0)} khách đều chưa có Sale trong Campaign này.
                </div>
              )}
            </>
          )}
        </div>
        <div className="modal-footer">
          {result ? (
            <button className="btn btn-primary" onClick={onClose}>Đóng</button>
          ) : (
            <>
              <button className="btn btn-secondary" onClick={onClose} disabled={submitting}>Hủy</button>
              <button className="btn btn-primary" onClick={() => void submit()} disabled={submitting}>
                {submitting ? <Loader2 size={15} className="spin" /> : <Save size={15} />} Xác nhận
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
