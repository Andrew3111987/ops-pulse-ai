'use strict';

/**
 * Kho tri thức Quy trình chuẩn Phòng Thi công (PTC) — Alliance Construction & Fine Furniture
 * Tổng hợp từ:
 *  - Downloads/Đào Tạo/2.QUY TRÌNH THI CÔNG:
 *      + QT-QLDA-01 (QĐ 10.11/2026/QĐ-BGĐ): Quy trình Quản lý Tiến độ Thi công Nội thất (BM-QLDA-01..18)
 *      + TC/QT-01 (Rev.02): Quy trình Tổng thể Triển khai Thi công (TC/QT-01/M01..M27)
 *      + BCH-PHĐ-P.KSCP/QT/2026 (Rev.01): Quy trình Quyết toán tạm TP/NCC 9 bước (BM-01..BM-06)
 *      + TC-QT-02 (Đặt hàng vật tư), TC-QT-03 (Đặt hàng thầu phụ), Quy trình đặt hàng Nhà máy (Rev.03),
 *        MVL-QT-2026 (Trình mẫu vật liệu), SD-QT-2026 (Shop Drawing), TC-QT-QS (Cập nhật phát sinh)
 *  - Google Drive (1bnZ45iSvaCliVKHb56PZygm-dcOUjZMr):
 *      + ALLIANCE - Báo cáo (01 MA TRACKING, 02 SD TRACKING, 03 MATERIAL PROCUREMENT PLAN,
 *        04 PROCUREMENT TRACKING, 05 PRODUCTION TRACKING, 07 VO SUMMARY, 08 IPC REGISTER,
 *        09 Contract Review, Project RACI-matrix, Lesson Learned Register)
 *      + Form mẫu PTC-SM (Báo cáo vướng mắc 16h Thứ 5, Báo cáo tuần 16h Thứ 5, Báo cáo đặt hàng NM, FORM ĐNTU-GIAI CHI-ĐNTT)
 */

const PTC_PROCEDURES = {
  'Tiến độ': {
    sop_code: 'QT-QLDA-01 (Mục 4.3, 4.4) & TC/QT-01',
    sop_title: 'Quy trình Quản lý Tiến độ Thi công Nội thất (QĐ 10.11/2026/QĐ-BGĐ)',
    forms: ['BM-QLDA-05 (Báo cáo ngày/tuần)', 'BM-QLDA-09 (Nhật ký vướng mắc)', 'BM-QLDA-10 (Ma trận căn/phòng)', 'BM-QLDA-11 (Sổ VO & EOT)', 'MẪU BÁO CÁO VƯỚNG MẮC 16h Thứ 5'],
    escalation_rules: [
      'Mức 1 (VÀNG — trễ 1–2 ngày đường găng hoặc 0,90 ≤ SPI < 0,95): SM/FM tự điều phối tăng ca, bổ sung nhân sự trong quyền hạn; ghi nhận nguyên nhân & biện pháp vào BM-QLDA-05; bù xong trong tuần.',
      'Mức 2 (ĐỎ — trễ 3–5 ngày hoặc SPI < 0,90): PM phát hành Thông báo cảnh báo tiến độ, họp khẩn trong 24 giờ, lập Recovery Plan trong 48 giờ (tăng ca đêm, chia 2–3 ca, huy động thêm thầu phụ/xưởng vệ tinh); PC theo dõi hằng ngày.',
      'Mức 3 (Trễ > 5 ngày, SPI < 0,85 hoặc nguy cơ trễ hạn HĐ): PM báo cáo trực tiếp BGĐ/GĐTC trong 24 giờ; BGĐ can thiệp nguồn lực cấp Công ty và làm việc với CĐT.',
      'Chậm trễ không do Alliance gây ra (CĐT chậm mặt bằng/duyệt mẫu/bản vẽ, nhà thầu khác): SM/PC ghi ngay BM-QLDA-09 kèm bằng chứng; PM gửi văn bản thông báo CĐT trong vòng 03 ngày để bảo lưu quyền gia hạn EOT (BM-QLDA-11).',
      'Chỉ Re-baseline (Rev.01, Rev.02...) khi EOT được CĐT duyệt bằng văn bản, thay đổi lớn phạm vi hoặc BGĐ duyệt Recovery Plan; tuyệt đối không ghi đè Baseline Rev.00.',
    ],
    kpi_targets: 'On-Time Delivery ≥ 95% · SPI ≥ 0,95 · Xử lý vướng mắc mức ĐỎ có người & hạn trong 24h (100%)',
  },

  'Nhà thầu phụ': {
    sop_code: 'QT-QLDA-01 (Mục 6.4f, 6.5) & BCH-PHĐ-P.KSCP/QT/2026 (9 bước)',
    sop_title: 'Kiểm soát Thầu phụ (PPC) & Quy trình Quyết toán tạm cắt khối lượng TP/NCC',
    forms: ['BM-01 (BB hiện trường ghi nhận vi phạm)', 'BM-02 (Cảnh báo lần 1–2)', 'BM-03 (Cảnh báo lần 3)', 'BM-05 (Bảng KL Quyết toán tạm)', 'BM-06 (Đặt hàng KL dang dở)', 'BM-QLDA-18 (Đánh giá TP)', '04 PROCUREMENT TRACKING'],
    escalation_rules: [
      'Thang PPC (Mục 6.5 QT-QLDA-01): PPC < 80% trong 1 tuần hoặc quân số thực tế < 80% cam kết 2 ngày liên tiếp → SM nhắc nhở bằng văn bản, yêu cầu kế hoạch bù trong tuần.',
      'PPC < 80% trong 2 tuần liên tiếp → PM yêu cầu tăng nhân lực trong 48 giờ và tạm giữ thanh toán đợt kế tiếp.',
      'PPC < 80% trong 3 tuần hoặc ảnh hưởng đường găng → PM đề xuất, BGĐ duyệt cắt giảm khối lượng giao đơn vị khác; chi phí phát sinh do TP chịu theo HĐ.',
      'Quy trình 9 bước Quyết toán tạm (BCH-PHĐ-P.KSCP/QT/2026): B1 Tập hợp chứng cứ & lập BM-01 → B2.1 Gửi cảnh báo lần 1–2 (BM-02, Cc: PHĐ, P.KSCP/PVT, P.GĐTC/GĐTC) → B2.2 Sau lần 2 gửi ngay BM-06 (ĐH KL dang dở dự kiến) về P.KSCP → B3 Gửi cảnh báo lần 3 (BM-03) → B4 PM/CHT+QS+P.KSCP+PHĐ chốt giá trị QTT, kiểm tra đủ chịu phạt vi phạm HĐ (12% giá trị QTT) + chi phí thay thế → B5 Trình P.GĐTC/GĐTC duyệt → B6 Thông báo cắt KL → B7 Gửi BM-05 về PHĐ & BM-06 chính thức về P.KSCP → B8–9 PHĐ ra công văn pháp lý & P.KSCP ký PO mới hoặc bàn giao ngân sách cho BCH tự thi công.',
      'BCH hỗ trợ nhân công/bảo vệ thành phẩm khi TP không đáp ứng phải lập biên bản xác nhận khối lượng & chi phí hằng ngày để khấu trừ thanh toán của TP (TC/QT-01).',
    ],
    kpi_targets: 'PPC thầu phụ ≥ 80% · Gửi đề nghị giao thầu cho P.KSCP trước 15 ngày (gói thường) / 20 ngày (gói lớn)',
  },

  'Nhà máy': {
    sop_code: 'QT-QLDA-01 (Bước 3, Mục 6.4, 6.6) & TC/QT-01 & QT Đặt hàng Nhà máy (Rev.03)',
    sop_title: 'Quy trình Đặt hàng Nhà máy (ERP), Sản xuất Off-site & Giao hàng Just-in-Time',
    forms: ['BM-QLDA-04 (Checklist QC Xưởng)', 'BM-QLDA-14 (Sổ theo dõi đặt hàng)', 'BM-QLDA-15 (Phiếu giao & kiểm nhận)', '05 PRODUCTION TRACKING', 'MẪU BÁO CÁO ĐẶT HÀNG NHÀ MÁY (16h)'],
    escalation_rules: [
      '4 điều kiện bắt buộc trước khi đặt hàng/sản xuất: Bản vẽ trạng thái A/B + Mẫu/Mock-up duyệt + QS kiểm tra chéo khối lượng + Giá trị trong dự toán. Đơn phát sinh bắt buộc có VO và đặt trên hệ thống ERP (TC/QT-01 & QT Đặt hàng NM Rev.03).',
      'Xác nhận công suất: FM xác nhận khả năng đáp ứng trong vòng 01 ngày kể từ khi nhận Lệnh sản xuất; nếu vượt tải xưởng phải báo ngay PM để Phòng Mua hàng thuê xưởng vệ tinh / gia công ngoài.',
      'Đo kích thước tinh (Hold Point): Khi xây dựng cơ bản đạt 70%, SM báo Kỹ thuật & NM đo Final Check và ký biên bản kích thước thống nhất với các TP liên quan (kính, inox, thạch cao).',
      'Khi thiếu vật tư đầu vào (vải, ván, phụ kiện): NM & PVT báo ngay PM/PD để tách nhóm hàng đã đủ vật tư xuất xưởng cuốn chiếu trước, song song thúc NCC hoặc trình CĐT vật liệu tương đương có sẵn.',
      'Xuất xưởng & Giao nhận: Bắt buộc qua Checklist QC Xưởng (BM-QLDA-04), đặt lịch xe trước ≥ 48 giờ, mặt bằng đạt điều kiện (xong sơn lớp 1, sạch bụi ẩm, có khóa), kiểm nhận theo BM-QLDA-15 (lập biên bản thiếu/lỗi trong 24 giờ).',
    ],
    kpi_targets: 'First-Time Pass Rate ≥ 90% · Đơn hàng giao đúng hạn ≥ 95% · Báo cáo sản xuất hằng ngày trước 17h30',
  },

  'Nhà cung cấp': {
    sop_code: 'QT-QLDA-01 (Mục 6.3, 6.4, 6.6) & TC-QT-02 & BCH-PHĐ-P.KSCP/QT/2026',
    sop_title: 'Quy trình Đặt hàng Vật tư, Đôn đốc NCC & Xử lý NCC chậm giao hàng',
    forms: ['BM-QLDA-14 (Sổ theo dõi đặt hàng)', 'BM-QLDA-15 (Phiếu kiểm nhận)', 'BM-02/BM-03 (Cảnh báo NCC)', '03 MATERIAL PROCUREMENT PLAN', 'VT-QT-01-M01 (Phiếu YCMH)'],
    escalation_rules: [
      'Mốc đôn đốc bắt buộc (Mục 6.4e QT-QLDA-01): NCC xác nhận PO trong 02 ngày; báo cáo tiến độ sản xuất kèm hình ảnh hằng tuần; xác nhận lại ngày giao trước 07 ngày; đảm bảo vật tư về kho trước ngày cần sử dụng tối thiểu 03 ngày.',
      'Cảnh báo sớm: NCC chậm xác nhận đơn quá 03 ngày hoặc lùi ngày giao ảnh hưởng Look-ahead 2 tuần → Phòng Mua hàng/PVT báo ngay PC ghi BM-QLDA-09 và PM kích hoạt cảnh báo Mức 1/2/3.',
      'Đặt dự phòng 3–5% cùng lô cho đá, ván phủ, vải, thảm, giấy dán tường; với hàng nhập khẩu phải tính đủ thời gian sản xuất + vận chuyển + thông quan (5–7 ngày) + giao công trường (TC/QT-01).',
      'NCC chậm giao lặp lại (lần 2–3): Áp dụng Quy trình BCH-PHĐ-P.KSCP/QT/2026 — gửi cảnh báo BM-02/BM-03 (Cc: PHĐ, PVT, P.GĐTC/GĐTC), kích hoạt NCC dự phòng từ danh sách 3 báo giá đã duyệt, tách giao hàng cuốn chiếu theo khu vực đường găng.',
      'Hàng giao đến kiểm nhận ngay theo BM-QLDA-15 đối chiếu mẫu đối chứng + CO/CQ; thiếu/lỗi lập biên bản trong 24 giờ và theo dõi ngày giao bù trên BM-QLDA-14.',
    ],
    kpi_targets: 'Tỷ lệ đơn hàng giao đúng hạn ≥ 95% · Cập nhật BM-QLDA-14 & 03 MATERIAL PROCUREMENT PLAN 02 lần/tuần',
  },

  'Chất lượng': {
    sop_code: 'QT-QLDA-01 (Mục 6.2, 6.3, 6.7, Bước 6) & SD-QT-2026 & MVL-QT-2026',
    sop_title: 'Quy trình Shop Drawing, Trình mẫu Vật liệu (MVL), Mock-up & Kiểm soát Defect/Punch List',
    forms: ['BM-QLDA-03 (Phiếu trình duyệt mẫu)', 'BM-QLDA-07 (Punch List)', 'BM-QLDA-12 (Nghiệm thu Mock-up)', 'BM-QLDA-13 (Sổ trình duyệt SD/Mẫu)', 'BM-QLDA-16 (Yêu cầu nghiệm thu)', 'BM-QLDA-17 (Checklist phòng/căn)', '01 MA TRACKING', '02 SD TRACKING', 'TC/QT-01/M25 (Danh mục Defect)'],
    escalation_rules: [
      'Shop Drawing (Mục 6.2 QT-QLDA-01 & SD-QT-2026): Kiểm tra 3 lớp (Họa viên → Trưởng nhóm KT → PM); Trạng thái B (duyệt có ý kiến) cập nhật trong 02 ngày; Trạng thái C (không duyệt) sửa trình lại trong 03 ngày và ghi ngày ảnh hưởng vào BM-QLDA-09. Hồ sơ chờ CĐT > 05 ngày nhắc văn bản + ghi BM-QLDA-09.',
      'Trình mẫu vật liệu (Mục 6.3 & MVL-QT-2026): Một mã vật liệu – một mẫu duyệt, lưu 03 bộ đối chứng có tem & chữ ký (CĐT – Công trường – Xưởng/NCC). Mẫu chờ CĐT > 10 ngày nhắc bằng văn bản & ghi BM-QLDA-09; với vật liệu VE/thay thế phải kèm bảng so sánh thông số & đơn giá tham chiếu.',
      'Mock-up (Bước 2): Dự án ≥ 10 đơn vị lặp lại bắt buộc hoàn thiện & nghiệm thu 01 phòng/căn mẫu (BM-QLDA-12) trước khi sản xuất hàng loạt.',
      'Defect / Punch List (Bước 6 & Mục 6.7): Nghiệm thu nội bộ trước bàn giao ≥ 05 ngày bằng BM-QLDA-07 & BM-QLDA-17; SM & Xưởng cử đội chuyên trách khắc phục 100% lỗi dứt điểm trong 48–72 giờ; hoàn thiện dứt điểm từng căn/phòng rồi mới chuyển tổ đội; nghiệm thu cuốn chiếu từng khu.',
      'Bảo vệ thành phẩm (TC/QT-01 & Mục 6.7b): Phòng hoàn thiện khóa cửa, ghi sổ ra vào; hư hỏng do tổ đội nào gây ra lập biên bản khấu trừ chi phí tổ đội đó.',
    ],
    kpi_targets: 'Xử lý Punch List/Defect 100% trong 72h · Tỷ lệ SD duyệt lần đầu (A/B) ≥ 80% · Yêu cầu nghiệm thu TVGS trước 24h (BM-QLDA-16)',
  },

  'Chi phí': {
    sop_code: 'QT-QLDA-01 (Bước 5, Mục 6.4f) & TC/QT-01 & TC-QT-QS (Cập nhật PS)',
    sop_title: 'Quy trình Kiểm soát Phát sinh (VO/EOT), Tạm ứng & Thanh quyết toán',
    forms: ['BM-QLDA-06 (Phiếu VO/Phát sinh)', 'BM-QLDA-11 (Sổ theo dõi VO & EOT)', '07 VO SUMMARY', '08 IPC REGISTER', 'FORM ĐNTU-GIAI CHI-ĐNTT', 'TC/QT-01/M24 (Báo cáo thu chi)'],
    escalation_rules: [
      'Phát sinh VO (Bước 5 QT-QLDA-01 & TC/QT-01): Mọi thay đổi/bổ sung phải lập BM-QLDA-06, đánh giá đủ 02 yếu tố Chi phí + Thời gian EOT trong 24–48 giờ; cập nhật ngay lên hệ thống ERP (TC-QT-QS) và 07 VO SUMMARY.',
      'Nguyên tắc "Không chữ ký – Không thi công": Tuyệt đối không tự ý thi công/sản xuất phát sinh khi chưa có xác nhận văn bản/email của CĐT về chi phí & EOT, trừ trường hợp khẩn cấp có chỉ đạo bằng văn bản của GĐTC.',
      'VO chờ CĐT xác nhận quá 05 ngày phải đưa vào danh sách vướng mắc tuần (BM-QLDA-09 / Báo cáo 16h Thứ 5); khi có > 3 PS bắt buộc kèm Bảng tổng hợp PS tăng & giảm song song.',
      'Tạm ứng & Thanh toán TP/NCC (Mục 6.5 & FORM ĐNTU-GIAI CHI-ĐNTT): Chỉ thanh toán theo khối lượng nghiệm thu, không tạm ứng vượt tiến độ thực tế; khi gửi hồ sơ tạm ứng về Phòng Kế toán (PKT) bắt buộc gắn cột thứ tự ưu tiên 1–2–3 (ưu tiên 1: lương công nhân/tổ đội đường găng, 2: vật tư gấp, 3: nhà thầu khác).',
      'Khi cắt khối lượng TP/NCC vi phạm: Kiểm tra giá trị quyết toán tạm còn lại có đủ bù khoản phạt vi phạm HĐ (12% QTT) và chi phí phát sinh tìm đơn vị thay thế trước khi trình P.GĐTC/GĐTC duyệt.',
    ],
    kpi_targets: 'Đánh giá VO/EOT trong 24–48h · Cập nhật chi phí tuần về GĐTC/PKT · Thanh toán bám sát 08 IPC REGISTER',
  },
};

const FIDIC_PMP_FRAMEWORKS = {
  'Tiến độ': {
    fidic_clauses: [
      'FIDIC Sub-Clause 8.3 (Programme) & 8.6 (Rate of Progress): Khi tiến độ chậm không do CĐT, gửi Revised Programme kèm phương án đẩy nhanh (Acceleration) để tránh bị áp dụng Delay Damages (Sub-Clause 8.7).',
      'FIDIC Sub-Clause 8.4 (Extension of Time — EOT) & Sub-Clause 20.1/20.2 (Notice of Claim — Time-Bar 28 ngày): Nếu có nguyên nhân chậm từ CĐT/TVGS/nhà thầu chỉ định (chậm mặt bằng, chậm duyệt mẫu/bản vẽ, VO), BẮT BUỘC gửi Notice of Claim trong 28 ngày (và thông báo nội bộ 03 ngày theo QT-QLDA-01) kèm Contemporary Records và phân tích Time Impact Analysis (TIA) để không bị mất quyền gia hạn (Time-Bar).',
      'FIDIC 2017 Sub-Clause 8.4 (Advance Warning): Phát hành Cảnh báo sớm bằng văn bản ngay khi nhận diện nguy cơ trễ mốc để ghi nhận thiện chí phối hợp & tách bạch Concurrent Delay.',
    ],
    pmp_standards: [
      'PMBOK Schedule Compression (Crashing vs Fast-Tracking): Ưu tiên Fast-Tracking (thi công cuốn chiếu song song các khu/căn độc lập đã sạch mặt bằng) kết hợp Crashing chọn lọc (tăng ca/thêm tổ đội chỉ trên các công tác nằm trên đường găng CPM có chi phí biên thấp nhất).',
      'Earned Value Management (EVM): Theo dõi SPI = EV/PV và dự báo ngày hoàn thành EAC(t) = Baseline Duration ÷ SPI; kiểm soát Total Float trên Critical Path hằng tuần.',
      'Risk Response (PMBOK): Ghi nhận vào Risk Register kèm Trigger Condition rõ ràng, gán Risk Owner và kích hoạt Schedule Reserve (buffer 10%).',
    ],
  },

  'Nhà thầu phụ': {
    fidic_clauses: [
      'FIDIC Sub-Clause 4.4 (Subcontractors) & Sub-Clause 15.1 (Notice to Correct): Phát hành Thông báo yêu cầu khắc phục (Notice to Correct) nêu rõ vi phạm cụ thể và thời hạn hợp lý (48h–7 ngày) làm điều kiện tiên quyết hợp lệ về mặt pháp lý trước khi cắt khối lượng.',
      'FIDIC Sub-Clause 15.2 (Termination for Default) & Sub-Clause 15.3 (Valuation at Date of Termination): Chốt biên bản định giá khối lượng hoàn thành tại thời điểm cắt giảm có chữ ký hoặc chứng kiến 3 bên (Contemporary Records) để tránh tranh chấp pháp lý về sau.',
      'FIDIC Sub-Clause 2.5 / 20.2 (Back-charge / Set-off): Lưu đầy đủ bảng chấm công, đơn giá nhân công hỗ trợ và hóa đơn chi phí thuê đơn vị thay thế để khấu trừ hợp lệ (Contra-charge) vào công nợ quyết toán tạm của thầu phụ.',
    ],
    pmp_standards: [
      'PMBOK Make-or-Buy Analysis: So sánh định lượng tổng chi phí & tiến độ giữa 2 phương án — (1) thuê TP thay thế qua P.KSCP vs (2) BCH tự tổ chức nhân công thực hiện (tính cả chi phí quản lý & rủi ro bảo hành).',
      'Procurement Performance Review (PMBOK): Đánh giá định kỳ năng lực TP bằng chỉ số PPC (≥ 80%), năng suất thực tế/định mức, tỷ lệ lỗi chất lượng và cập nhật Lessons Learned Register cho gói thầu sau.',
      'Risk Transfer & Escalation: Chuyển giao rủi ro chậm tiến độ sang TP thông qua cơ chế giữ lại thanh toán (Retention/Milestone Payment) gắn chặt nghiệm thu thực tế.',
    ],
  },

  'Nhà máy': {
    fidic_clauses: [
      'FIDIC Sub-Clause 7.3 (Inspection Off-site) & FAT (Factory Acceptance Test): Tổ chức nghiệm thu chất lượng tại xưởng trước khi đóng gói xuất kho để tránh vận chuyển hàng lỗi ra công trường gây tốn kém chi phí sửa chữa & trễ đường găng.',
      'FIDIC Sub-Clause 14.5 (Plant and Materials intended for the Works — Vesting Certificate): Với đơn hàng sản xuất lớn tại nhà máy/xưởng vệ tinh, lập Hồ sơ xác nhận quyền sở hữu vật tư/bán thành phẩm tại xưởng (Vesting Certificate + bảo hiểm + định danh lô hàng) để đủ điều kiện thanh toán đợt với CĐT, giảm áp lực dòng tiền.',
      'FIDIC Sub-Clause 13.2 (Value Engineering): Khi kẹt vật tư đầu vào (vải, veneer, phụ kiện nhập khẩu), đề xuất giải pháp kỹ thuật/vật liệu tương đương có sẵn bằng văn bản để rút ngắn thời gian sản xuất và chia sẻ lợi ích tiến độ với CĐT.',
    ],
    pmp_standards: [
      'PMBOK Resource Optimization (Resource Leveling & Smoothing): Kiểm tra biểu đồ tải xưởng theo tuần; khi vượt 100% công suất dây chuyền, chia nhỏ lô sản xuất (Batch Splitting / Kanban Pull) và thuê ngoài (Outsourcing) các cấu kiện tiêu chuẩn.',
      'Critical Chain / Just-in-Time Coordination: Đồng bộ điểm giao giữa lịch xuất xưởng (Off-site) và độ sẵn sàng mặt bằng công trường (On-site) qua Look-ahead 2 tuần để triệt tiêu tồn kho gây hư hỏng/ẩm mốc.',
    ],
  },

  'Nhà cung cấp': {
    fidic_clauses: [
      'FIDIC Sub-Clause 7.2 (Samples) & 7.5 (Rejection): Mọi vật tư giao đến phải khớp 100% mẫu đã duyệt + CO/CQ; lập Thông báo từ chối (Rejection Notice) trong 24h đối với hàng sai quy cách và ấn định hạn cấp bù theo điều khoản phạt chậm giao trên PO.',
      'FIDIC Sub-Clause 8.4(d) (Unforeseeable Shortages) & Sub-Clause 20.1: Nếu đứt gãy chuỗi cung ứng/hải quan bất khả kháng hoặc CĐT chậm chốt mẫu gây trượt lead-time nhập khẩu, lập ngay Notice of Claim trong 28 ngày kèm thư xác nhận chính thức của hãng/NCC.',
      'FIDIC Sub-Clause 13.2 (Value Engineering): Trình đề xuất vật liệu thay thế tương đương (kèm bảng so sánh Spec/Lead-time/Đơn giá) khi NCC gốc không đảm bảo tiến độ đường găng.',
    ],
    pmp_standards: [
      'PMBOK Procurement Management & Supply Chain Risk Mitigation: Duy trì chiến lược Dual-Sourcing (NCC chính + NCC dự phòng cấp 2 từ 3 báo giá), theo dõi Long-lead Procurement Log theo mốc lập ngược (Backward Pass) và dự phòng 3–5% vật tư cùng lô.',
      'Expediting & Earned Schedule: Áp dụng kiểm soát mốc trung gian (PO Confirmed → Raw Material Ready → Factory QC → Shipped → Customs → Site Delivery) thay vì chỉ kiểm tra vào ngày giao hàng cuối.',
    ],
  },

  'Chất lượng': {
    fidic_clauses: [
      'FIDIC Sub-Clause 7.2 (Samples), 7.3 (Inspection) & 7.6 (Remedial Work): Ghi nhận đầy đủ biên bản trình mẫu, nhật ký kiểm tra tại Hold Point; mọi yêu cầu sửa lỗi phải nêu rõ tiêu chuẩn kỹ thuật (Spec/Dung sai) và thời hạn khắc phục.',
      'FIDIC Sub-Clause 10.1 (Taking-Over Certificate — Minor Outstanding Work): Tách bạch lỗi ảnh hưởng công năng sử dụng với lỗi nhỏ hoàn thiện (Snag/Punch List) để vẫn đủ điều kiện pháp lý đề nghị CĐT cấp Chứng chỉ Bàn giao đúng hạn, chặn rủi ro phạt chậm tiến độ LD.',
      'FIDIC Sub-Clause 8.4 & 20.1: Nếu CĐT/TVGS chậm phê duyệt Shop Drawing (> 5 ngày) hoặc Mẫu vật liệu (> 10 ngày) so với thời hạn hợp đồng, phát hành văn bản nhắc nhở & Notice of Claim bảo lưu EOT.',
    ],
    pmp_standards: [
      'PMBOK Quality Control (5 Whys, Ishikawa Fishbone & Pareto 80/20): Phân loại nguyên nhân gốc rễ lỗi Defect (do thiết kế, vật tư, tay nghề hay bảo quản), tập trung xử lý dứt điểm 20% nhóm lỗi lặp lại nhiều nhất chiếm 80% khối lượng Punch List.',
      'Cost of Quality (CoQ): Tăng cường kiểm tra phòng ngừa tại nguồn (Mock-up, QC Xưởng, Hold Point, Checklist BM-QLDA-17) để tránh chi phí sửa chữa nội bộ/bên ngoài (Rework) gấp 5–10 lần khi bàn giao.',
    ],
  },

  'Chi phí': {
    fidic_clauses: [
      'FIDIC Clause 13 (Sub-Clause 13.1 & 13.3 Variation Procedure): Chỉ thi công phát sinh khi có Engineer’s Instruction / Variation Order bằng văn bản; nộp hồ sơ đề xuất VO gồm cả Giá trị + Ảnh hưởng tiến độ (EOT) + Biện pháp thi công để bảo vệ quyền thanh toán.',
      'FIDIC Sub-Clause 12.3 (Evaluation / Star Rates): Áp dụng đúng nguyên tắc định giá — ưu tiên đơn giá BOQ có sẵn, đơn giá tương tự, hoặc xây dựng đơn giá mới (Star Rate = Chi phí thực tế hợp lý + Lợi nhuận/Overhead định mức) kèm báo giá NCC làm căn cứ giải trình.',
      'FIDIC Sub-Clause 14.3, 14.6 & 14.8 (IPC & Delayed Payment): Tách riêng phần khối lượng đã thống nhất để phát hành IPC giải ngân trước (không để phần phát sinh đang tranh cãi chặn dòng tiền phần hợp đồng chính); theo dõi mốc chứng nhận 28 ngày & quyền tính lãi chậm trả / giảm tốc (Sub-Clause 16.1).',
    ],
    pmp_standards: [
      'PMBOK Perform Integrated Change Control (CCB): Mọi thay đổi phạm vi/đơn giá phải đi qua quy trình đánh giá tác động tích hợp (Scope – Schedule – Cost – Quality) và cập nhật vào Change Log / Cost Baseline.',
      'EVM Cost Control (CPI = EV/AC & TCPI): Đo lường chỉ số hiệu quả chi phí CPI, kiểm soát Variance at Completion (VAC) và ưu tiên phân bổ dòng tiền (Cash Flow Prioritization 1–2–3) cho các gói công việc trên đường găng.',
    ],
  },
};

function getEscalationLevel(delayDays) {
  const d = Number(delayDays || 0);
  if (d > 5) {
    return {
      level: 'Mức 3 (ĐỎ — Trễ > 5 ngày)',
      owner: 'PM báo cáo trực tiếp BGĐ / GĐTC trong 24h',
      action: 'BGĐ can thiệp nguồn lực cấp Công ty, phê duyệt phương án thay thế/cắt khối lượng hoặc làm việc trực tiếp với CĐT.',
    };
  }
  if (d >= 3) {
    return {
      level: 'Mức 2 (ĐỎ — Trễ 3–5 ngày)',
      owner: 'PM chủ trì, PC theo dõi hằng ngày',
      action: 'Phát hành Thông báo cảnh báo tiến độ, họp khẩn trong 24h, lập Recovery Plan trong 48h (tăng ca đêm, 2–3 ca, xưởng vệ tinh/thầu phụ bổ sung).',
    };
  }
  if (d >= 1) {
    return {
      level: 'Mức 1 (VÀNG — Trễ 1–2 ngày)',
      owner: 'SM / FM xử lý trực tiếp',
      action: 'Tự điều phối tăng ca, bổ sung nhân sự trong quyền hạn, ghi nhận vào BM-QLDA-05 và bù xong trong tuần.',
    };
  }
  return {
    level: 'Cảnh báo sớm (BM-QLDA-09)',
    owner: 'PM / PC phối hợp bộ phận liên quan',
    action: 'Ghi nhận ngay vào Nhật ký vướng mắc BM-QLDA-09, gán người xử lý & hạn chót trong 24h để tránh phát sinh trễ đường găng.',
  };
}

function getRelevantPtcContext(alert) {
  const cats = Array.isArray(alert.categories) && alert.categories.length
    ? alert.categories
    : [alert.category || 'Tiến độ'];
  const uniqueCats = Array.from(new Set([alert.category || 'Tiến độ', ...cats])).filter((c) => PTC_PROCEDURES[c]);
  if (!uniqueCats.includes('Tiến độ') && Number(alert.delay_days || 0) > 0) {
    uniqueCats.push('Tiến độ');
  }

  return {
    escalation: getEscalationLevel(alert.delay_days),
    matched_procedures: uniqueCats.map((c) => ({
      category: c,
      ...PTC_PROCEDURES[c],
      ...(FIDIC_PMP_FRAMEWORKS[c] || {}),
    })),
  };
}

function getAllPtcProceduresList() {
  return Object.entries(PTC_PROCEDURES).map(([category, info]) => ({
    category,
    ...info,
    ...(FIDIC_PMP_FRAMEWORKS[category] || {}),
  }));
}

module.exports = {
  PTC_PROCEDURES,
  FIDIC_PMP_FRAMEWORKS,
  getEscalationLevel,
  getRelevantPtcContext,
  getAllPtcProceduresList,
};
