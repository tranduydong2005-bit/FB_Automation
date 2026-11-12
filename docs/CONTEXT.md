# Bối cảnh dự án FB_Automation (đọc file này đầu tiên)

## Mục tiêu
Hệ thống quản lý nhiều Facebook Page của một tài khoản chính và đăng bài tự động, dùng Graph API chính thức. Không scrape, không tự động hóa trình duyệt.

## Quyết định đã chốt
- Stack: Node.js v26 + Express, PostgreSQL, pg-boss@12.38.2 (không dùng Redis), pg@8.23.1.
- Loại app Meta: Facebook Login for Business (dùng FB_LOGIN_CONFIG_ID), chế độ Development.
- Quyền trong cấu hình: pages_show_list, pages_manage_posts, pages_read_engagement, pages_manage_metadata, business_management. Cân nhắc sau: publish_video, read_insights, pages_read_user_engagement.
- Upload media: file local (multer) trước, URL sau. Video dùng Resumable Upload, host graph.facebook.com.
- DRY_RUN=true là mặc định; chỉ server mới được bật đăng thật.
- Dedup và quota luôn kèm is_dry_run = FALSE.
- Quy tắc xóa: chỉ xóa cứng nháp/bài hủy chưa đăng; còn lại đánh dấu trạng thái.

## Quy tắc cho agent
- Không đọc, in hay ghi log .env hoặc token.
- Test chỉ chạy trên database có tên kết thúc _test.
- Không gọi mạng tới Facebook bằng token thật, không dùng trình duyệt tích hợp với facebook.com.
- Điểm chưa chắc về phiên bản/quyền/metric của Meta: ghi "cần đối chiếu tài liệu Meta".

## Tiến độ
- (a) kiến trúc: xong. (b) schema: xong. (c) API spec: đang sửa. (d) khung dự án: chưa.

## Việc đang chờ
- Ghi mỗi khi chốt hoặc đổi quyết định.
