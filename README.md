# OpsPulse AI — Tổng hợp Zalo · Gmail · ERP & Cảnh báo Chậm trễ

Ứng dụng Web tự động gom thông tin từ **Zalo**, **Gmail** và **ERP**, phát hiện các hạng mục chậm trễ hoặc có nguy cơ trễ hạn, đề xuất phương án xử lý cụ thể bằng **Gemini AI** và tổng hợp **Báo cáo theo Ngày & Tuần**.

## Tính năng chính

1. **Tổng hợp đa kênh (Zalo · Gmail · ERP)**
   - **Gmail OAuth 2.0 API**: Kết nối tài khoản Google, lọc email theo từ khóa/thời gian (`newer_than:7d`), tự động làm mới token và gom nội dung email.
   - **Zalo OA / Bot Webhook**: Endpoint `POST /api/webhooks/zalo` hỗ trợ xác thực chữ ký Zalo OA (`X-ZEvent-Signature`) hoặc `X-Webhook-Secret` (kết nối Zalo OA, Zalo Bot, n8n, Make), kèm nút gửi thử tin nhắn Zalo ngay trên UI.
   - **ERP Linh hoạt**: Hỗ trợ **Import trực tiếp Excel (`.xlsx`), CSV, TSV, JSON** (có sẵn file mẫu CSV tiếng Việt), nhận đẩy dữ liệu real-time qua `POST /api/webhooks/erp`, và cổng **REST API Sync** sẵn sàng kết nối Odoo, MISA AMIS, Base.vn, SAP hoặc ERP nội bộ.

2. **Cảnh báo chậm trễ & Đề xuất phương án xử lý bằng Gemini AI**
   - Sử dụng **Gemini API** (`gemini-2.5-flash` / `gemini-2.5-pro`) để phân tích ngữ nghĩa đa kênh, gộp tín hiệu trùng lặp, xác định nguyên nhân gốc rễ, mức độ ưu tiên (`Nghiêm trọng / Cao / Trung bình / Thấp`) và đề xuất các bước hành động cụ thể (`P1 / P2 / P3`).
   - Có sẵn **Chế độ phân tích thông minh nội bộ (Offline)** khi chưa nhập Gemini API Key để chạy thử ngay.
   - Luồng quản trị hành động: **AI đề xuất → Đã duyệt → Đang triển khai → Hoàn thành**.

3. **Báo cáo Tổng hợp Ngày & Tuần**
   - Chọn bất kỳ ngày nào để tạo **Báo cáo Ngày** hoặc **Báo cáo Tuần (Thứ 2 – Chủ nhật)**.
   - Tích hợp KPI đa kênh, Tóm tắt điều hành, Danh sách điểm nóng chậm trễ và Bảng phương án xử lý ưu tiên.
   - Xuất báo cáo một chạm sang **Markdown (`.md`)**, **Excel (`.csv` UTF-8 BOM)** hoặc **In / Lưu PDF**.

## Cài đặt & Khởi chạy

Yêu cầu: **Node.js >= 22.5** (sử dụng `node:sqlite` tích hợp sẵn, không cần cài thêm thư viện ngoài).

```bash
cd /Users/maithao/ops-pulse-app
cp .env.example .env   # (Tùy chọn) điền GEMINI_API_KEY hoặc cấu hình ngay trên giao diện Web
npm start
```

Mở trình duyệt tại: **http://127.0.0.1:3080**

## Chạy kiểm thử tự động

```bash
npm test
```

## Cấu trúc thư mục

- `server/index.js` — HTTP Server, REST API & bộ lập lịch tự động đồng bộ nền
- `server/db.js` — Cơ sở dữ liệu SQLite (`data/ops-pulse.db`) và bộ dữ liệu mẫu đa kênh
- `server/services/ai-engine.js` — Gemini AI & bộ phân tích ngữ nghĩa dự phòng
- `server/services/gmail-connector.js` — Gmail OAuth 2.0 & Gmail REST API v1
- `server/services/zalo-connector.js` — Zalo OA Webhook, xác thực MAC & Zalo API
- `server/services/erp-connector.js` — Import `.xlsx`/`.csv`/`.json`, ERP Webhook & REST API
- `server/services/report-service.js` — Tổng hợp & xuất báo cáo Ngày / Tuần
- `public/` — Giao diện Web SPA (Dashboard, Cảnh báo, Luồng tin, Báo cáo, Kết nối)
