# Bối cảnh dự án FB_Automation (đọc file này đầu tiên)

## Mục tiêu
Hệ thống quản lý nhiều Facebook Page của một tài khoản chính và đăng bài tự động, dùng Graph API chính thức. Không scrape, không tự động hóa trình duyệt.

## Quyết định đã chốt
- Stack: Node.js v26 + Express, PostgreSQL, pg-boss@12.38.2 (không dùng Redis), pg@8.23.1.
- Loại app Meta: Facebook Login for Business (dùng FB_LOGIN_CONFIG_ID), chế độ Development.
- Quyền trong cấu hình: pages_show_list, pages_manage_posts, pages_read_engagement, pages_manage_metadata, business_management. Cân nhắc sau: publish_video, read_insights, pages_read_user_engagement.
- Upload media: file local (multer) trước, URL sau. Video dùng Resumable Upload trên host graph-video.facebook.com (kiểm tra trạng thái video qua graph.facebook.com).
- DRY_RUN=true là mặc định; chỉ server mới được bật đăng thật.
- Dedup và quota luôn kèm is_dry_run = FALSE.
- Quy tắc xóa: chỉ xóa cứng nháp/bài hủy chưa đăng; còn lại đánh dấu trạng thái.
- JSON body limit: `256kb` cho route thường; `4mb` riêng cho `/api/v1/bulk-posts` và `/api/v1/recurring-schedules`.
- Media upload: dùng `multer.diskStorage` vào `MEDIA_STORAGE_DIR/tmp` ngoài `public`, áp giới hạn riêng theo magic bytes (`10MB` ảnh / `200MB` video), giới hạn upload đồng thời.

## Quy tắc cho agent
- Không đọc, in hay ghi log .env hoặc token.
- Test chỉ chạy trên database có tên kết thúc _test.
- Không gọi mạng tới Facebook bằng token thật, không dùng trình duyệt tích hợp với facebook.com.
- Điểm chưa chắc về phiên bản/quyền/metric của Meta: ghi "cần đối chiếu tài liệu Meta".

## Tiến độ
- (a) kiến trúc: xong. (b) schema: xong. (c) API spec: xong. (d) khung dự án (+ đồng bộ mã lỗi/disk cleanup): xong. (e) Đợt 1 (`auth`, `oauth`, `pages`, `crypto`, `graph-client`): xong. (f) Đợt 2 (`idempotency`, `posts` text/link, `pages` `/resume` & `/reconcile-posts`, Worker `post-publish-page` & `stuck-publishing-reconcile`): xong. (g) Đợt 3 (`media`, `schedule`, `recurring`, `page-groups`, `bulk-posts`, `insights`, `webhooks`, `users/RBAC`, `sessions`, `alerts`, `audit-logs`, `cleanup-expired`): xong. (h) Frontend Đợt 1 (`web/` React + TS + Vite + Tailwind: Auth/Sessions, OAuth/Connected Accounts, Pages & Page Groups, DRY_RUN banner): xong. (i) Frontend Đợt 2 (`web/` React + TS: Media upload/from-url, Posts & Targets CRUD/publish/schedule/cancel/retry, Bulk Posts, Recurring Schedules): xong. (j) Frontend Đợt 3 (`web/` React + TS: Insights summary/sync/history, Alerts & resolve, Users/RBAC & Page Permissions matrix, Audit Logs): xong.

## Việc đang chờ
- Đối chiếu tài liệu Meta cho các điểm đánh dấu "cần đối chiếu tài liệu Meta" và chạy thử End-to-End (`DRY_RUN=true` trước -> Page test thật).

## Quy tắc tiết kiệm quota
- Không đọc lại toàn bộ api_spec.md; dùng grep tìm đúng mục rồi đọc đoạn cần thiết.
- Không đọc lại file đã đọc trong cùng phiên trừ khi file đã đổi.
- Gom mọi sửa của một vòng vào một lượt: đọc → sửa hết → chạy test một lần → commit một lần.
- Chỉ chạy test liên quan; chạy cả bộ một lần ở cuối.
- Chưa có DB thật thì sửa thẳng migration 001, không thêm migration mới.
- Báo cáo tối đa 20 dòng: file đã sửa và kết quả test.
- Quyết định đã chốt ghi vào đây, không bàn lại.