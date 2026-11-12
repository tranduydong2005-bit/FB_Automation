# [Bước c] Đặc tả REST API, Cơ chế Xác thực, Phân quyền & Schema Validate

Tài liệu này định nghĩa chi tiết toàn bộ REST API của hệ thống (Base Path: `/api/v1`), bám sát kiến trúc tại [architecture.md](file:///Users/wter/Downloads/FB_Automation/docs/architecture.md) và schema cơ sở dữ liệu qua 5 bản migration ([001_initial_schema.sql](file:///Users/wter/Downloads/FB_Automation/migrations/001_initial_schema.sql), [002_sessions_and_idempotency.sql](file:///Users/wter/Downloads/FB_Automation/migrations/002_sessions_and_idempotency.sql), [003_security_quotas_and_cleanup.sql](file:///Users/wter/Downloads/FB_Automation/migrations/003_security_quotas_and_cleanup.sql), [004_retention_indexes_and_bucket_len.sql](file:///Users/wter/Downloads/FB_Automation/migrations/004_retention_indexes_and_bucket_len.sql), [005_error_category_duplicate_target.sql](file:///Users/wter/Downloads/FB_Automation/migrations/005_error_category_duplicate_target.sql)).

> **Lưu ý về phiên bản, quyền và chính sách của Meta:** Mọi chi tiết phụ thuộc vào cấu hình thực tế trên Meta App (như danh sách `subscribed_fields` của Webhook Page, yêu cầu `tasks` cụ thể cho từng loại bài đăng, danh sách metric `/insights` còn hiệu lực sau đợt ngừng hỗ trợ của Meta, hay cấu hình URL Deauthorize / Data Deletion Callback) đều được đánh dấu **"cần đối chiếu tài liệu Meta"** và không tự suy đoán cứng.

---

## 1. Cơ chế Xác thực Người dùng, Quản lý Session, Lockout & OAuth Callback

### 1.1. Token Phiên Ngẫu nhiên 32-Byte + Bảng `sessions` (Không tự viết JWT)
1. **Sinh & Lưu trữ Session Token:**
   - Khi đăng nhập thành công, server sinh **opaque token ngẫu nhiên 32 bytes** (`crypto.randomBytes(32).toString('base64url')`, 256-bit entropy).
   - **Tuyệt đối không tự viết hay dùng JWT.** Server chỉ lưu bản băm SHA-256 dạng 64 ký tự hex chữ thường (`token_hash = sha256_hex(raw_token)`) vào bảng `sessions` kèm `user_id`, `created_at`, `last_activity_at`, `expires_at`, `revoked_at`, `ip`, `user_agent` (cắt tối đa `512` ký tự).
2. **Dẫn xuất CSRF Token Stateless bằng HMAC (Không lưu CSRF Token thô):**
   - Thay vì lưu CSRF token thô trong DB, server dẫn xuất CSRF token trực tiếp từ `session.id` (UUID của dòng `sessions`) bằng khóa bí mật trên server (`CSRF_SERVER_SECRET`):
     ```js
     const csrfToken = crypto
       .createHmac('sha256', config.CSRF_SERVER_SECRET)
       .update(String(session.id), 'utf8')
       .digest('base64url');
     ```
   - Nhờ đó, cả `POST /api/v1/auth/login` và `GET /api/v1/auth/me` đều trả được `csrf_token` cho giao diện web mà không bao giờ phải lưu giá trị thô trong DB. Khi xác thực header `X-CSRF-Token`, server tính lại `expectedBuf` từ `session.id` hiện tại và so sánh với `headerBuf` bằng `crypto.timingSafeEqual` (kiểm tra `headerBuf.length === expectedBuf.length` trước).
3. **Cấu hình `COOKIE_SECURE` và Quy tắc Tách Kênh `Authorization: Bearer` vs Cookie:**
   - **Biến cấu hình `COOKIE_SECURE` (`true` | `false`):**
     - Khi `NODE_ENV=production`, hệ thống cưỡng bức `COOKIE_SECURE=true` (nếu cấu hình `false` khi khởi động ở production thì báo lỗi fail-fast).
     - Khi **`COOKIE_SECURE=true`** (chạy trên HTTPS): sử dụng tên cookie **`__Host-fb_session`** với các cờ:
       `__Host-fb_session=<raw_token>; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=<ttl>` (không đặt thuộc tính `Domain`, đúng chuẩn RFC 6265bis cho tiền tố `__Host-`).
     - Khi **`COOKIE_SECURE=false`** (chỉ dùng khi phát triển local qua HTTP thường như `http://localhost:3000`, nơi trình duyệt từ chối lưu cookie `__Host-` nếu không có cờ `Secure`): hệ thống tự động đổi sang tên cookie **`fb_session`** với các cờ:
       `fb_session=<raw_token>; HttpOnly; SameSite=Lax; Path=/; Max-Age=<ttl>`.
   - **Quy tắc ưu tiên tuyệt đối giữa `Bearer` và Cookie:** Nếu request có mặt header `Authorization` bắt đầu bằng `Bearer `, middleware **chỉ sử dụng giá trị `Bearer` token đó để xác thực** (bỏ qua hoàn toàn Cookie kể cả khi trình duyệt gửi kèm; nếu `Bearer` token sai/hết hạn thì trả `401 UNAUTHORIZED` ngay, không fallback sang Cookie).
   - **Khi xác thực bằng Cookie (`__Host-fb_session` hoặc `fb_session`):**
     - Với mọi request thay đổi trạng thái (`POST`, `PUT`, `PATCH`, `DELETE`) xác thực bằng Cookie, server **bắt buộc kiểm tra đồng thời 2 chốt**:
       1. Header `X-CSRF-Token` hợp lệ (khớp `HMAC(CSRF_SERVER_SECRET, session.id)` qua `timingSafeEqual`).
       2. Kiểm tra `Origin` / `Referer`: lấy `Origin` (nếu thiếu `Origin` thì trích xuất origin từ header `Referer`; **nếu thiếu cả `Origin` lẫn `Referer` thì từ chối ngay với `403 ORIGIN_REQUIRED`**). Giá trị origin phải khớp chính xác 100% với một phần tử trong `CORS_ALLOWED_ORIGINS`.
   - **Chống Login CSRF trên `POST /api/v1/auth/login` (Không dùng ngoại lệ header `X-Client-Type: api`):**
     - **Bỏ hoàn toàn ngoại lệ `X-Client-Type: api`** tại `/api/v1/auth/login`.
     - Nếu request tới `POST /api/v1/auth/login` có mặt header `Origin` hoặc `Referer`: giá trị origin **bắt buộc phải khớp chính xác 100%** với `CORS_ALLOWED_ORIGINS` (nếu không khớp → từ chối ngay với `403 ORIGIN_MISMATCH`).
     - Nếu request tới `POST /api/v1/auth/login` **thiếu cả `Origin` lẫn `Referer`**:
       - Khi `NODE_ENV === 'production'`: **từ chối ngay với `403 ORIGIN_REQUIRED`** trên `/api/v1/auth/login` (vì endpoint này thiết lập Cookie phiên cho trình duyệt; các client API tự động ở production sử dụng Bearer token riêng không dùng luồng cấp Cookie).
       - Chỉ khi `NODE_ENV !== 'production'` (môi trường dev/test chạy script hoặc integration test không gửi `Origin`), server mới cho phép xử lý đăng nhập nhưng **không gắn header `Set-Cookie`** trong phản hồi (chỉ trả `token` trong body để client dùng với `Authorization: Bearer`).
4. **TTL Tuyệt đối (`expires_at`) & Idle Timeout (`last_activity_at`):**
   - Mỗi phiên có hai ngưỡng thời gian:
     - **TTL tuyệt đối (`expires_at`):** Mặc định `24 giờ` kể từ khi đăng nhập (`SESSION_ABSOLUTE_TTL_SEC = 86400`).
     - **Idle Timeout (`last_activity_at`):** Mặc định `2 giờ` không hoạt động (`SESSION_IDLE_TTL_SEC = 7200`).
   - Tại middleware `requireAuth`, phiên chỉ hợp lệ khi:
     `s.revoked_at IS NULL AND s.expires_at > NOW() AND s.last_activity_at > NOW() - INTERVAL '2 hours'` (theo cấu hình `SESSION_IDLE_TTL_SEC`).
   - Khi request hợp lệ và `NOW() - s.last_activity_at >= INTERVAL '60 seconds'`, server cập nhật `last_activity_at = NOW()`.
5. **Thu hồi Toàn bộ Phiên khi Đổi Mật khẩu hoặc Khóa User:**
   - Khi người dùng tự đổi mật khẩu (`PATCH /api/v1/auth/password`), hoặc khi Admin đổi mật khẩu / khóa tài khoản (`is_active = FALSE` qua `PATCH /api/v1/users/:userId`), hệ thống **bắt buộc thu hồi toàn bộ phiên đang hoạt động của user đó trong cùng DB transaction**:
     ```sql
     UPDATE sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL;
     ```
6. **Ghi chú Chuẩn hóa Email Chữ thường (`CHECK (email = lower(email))`) cho DB cũ:**
   - Ràng buộc `chk_users_email_lowercase CHECK (email = lower(email))` nằm ở **Migration 003** ([003_security_quotas_and_cleanup.sql](file:///Users/wter/Downloads/FB_Automation/migrations/003_security_quotas_and_cleanup.sql)).
   - Do các bản migration thực thi tuần tự (`001 -> 002 -> 003 -> 004 -> 005`), trên một DB cũ đã có sẵn dữ liệu `users` chứa chữ hoa trước khi nâng cấp lên `003`, câu lệnh `ADD CONSTRAINT chk_users_email_lowercase` tại `003` sẽ báo lỗi ngay lập tức — **câu lệnh `UPDATE` đặt ở Migration 004 không bao giờ chạy tới và không thể cứu được DB cũ**.
   - Vì vậy, nếu triển khai trên một cơ sở dữ liệu cũ có dữ liệu trước `003`, quản trị viên **bắt buộc phải chạy chuẩn hóa dữ liệu TRƯỚC KHI chạy Migration 003**:
     1. Kiểm tra và xử lý các bản ghi trùng lặp sau khi hạ chữ thường: `SELECT lower(btrim(email)), COUNT(*) FROM users GROUP BY 1 HAVING COUNT(*) > 1;`.
     2. Chạy câu lệnh chuẩn hóa: `UPDATE users SET email = lower(btrim(email)) WHERE email <> lower(btrim(email));` trước khi áp dụng `003` (hoặc trên hệ thống lớn dùng `ADD CONSTRAINT ... NOT VALID` rồi `VALIDATE CONSTRAINT` ngay tại bước thêm constraint).

### 1.2. Lockout: Cửa sổ 15 phút, Tăng Nguyên tử, Bảng `auth_login_throttles` (`VARCHAR(160)`) & Chống Dò Email
1. **Giới hạn `(IP, email)` độc lập bảng `users` (qua bảng `auth_login_throttles` — nâng `bucket_key` lên `VARCHAR(160)` ở Migration 004):**
   - Trước khi truy vấn bảng `users`, server kiểm tra và tăng nguyên tử bộ đếm trong bảng `auth_login_throttles` cho 2 khóa:
     - `ip_email:<ip>:<sha256_hex(lower(email))>` (tối đa **5 lần thất bại / cửa sổ 15 phút**, khóa tạm `blocked_until = NOW() + INTERVAL '15 minutes'`).
     - `ip:<ip>` (tối đa **15 lần thất bại / cửa sổ 15 phút**).
   - Cột `auth_login_throttles.bucket_key` được định nghĩa là **`VARCHAR(160)`** (Migration 004 nâng từ `VARCHAR(128)` lên `VARCHAR(160)`) để chứa dư dả tiền tố `ip_email:` (9 ký tự) + địa chỉ IPv6 đầy đủ/IPv4-mapped (tối đa 45 ký tự) + dấu `:` (1 ký tự) + SHA-256 hex 64 ký tự = 119 ký tự mà không bao giờ bị tràn độ dài.
   - Thiết kế này hoạt động **độc lập hoàn toàn với bảng `users`**, nên kẻ tấn công gửi email không tồn tại vẫn bị chặn sau 5 lần thử.
2. **Băm giả (Dummy `scrypt`) cho Email lạ:**
   - Khi khởi động, server tạo sẵn một chuỗi `DUMMY_SCRYPT_HASH` trong RAM.
   - Nếu `SELECT ... FROM users WHERE email = $1` không tìm thấy bản ghi, server **vẫn thực hiện `scryptVerify(password, DUMMY_SCRYPT_HASH)`** trước khi trả lỗi `401 INVALID_CREDENTIALS`, đảm bảo thời gian xử lý đồng nhất để chống Timing Enumeration dò email.
3. **Cập nhật nguyên tử bộ đếm trên bảng `users` (có cửa sổ 15 phút & tự reset khi hết khóa):**
   - Nếu user đang bị khóa (`locked_until > NOW()`): ghi `audit_logs` (`AUTH_LOGIN_BLOCKED_LOCKED`) và trả `429 ACCOUNT_TEMPORARILY_LOCKED` kèm header `Retry-After`.
   - Nếu nhập sai mật khẩu, chạy `UPDATE users` nguyên tử:
     ```sql
     UPDATE users
     SET
       failed_login_attempts = CASE
         WHEN (locked_until IS NOT NULL AND locked_until <= NOW())
           OR (last_failed_login_at IS NULL)
           OR (last_failed_login_at <= NOW() - INTERVAL '15 minutes')
         THEN 1
         ELSE failed_login_attempts + 1
       END,
       last_failed_login_at = NOW(),
       locked_until = CASE
         WHEN (
           CASE
             WHEN (locked_until IS NOT NULL AND locked_until <= NOW())
               OR (last_failed_login_at IS NULL)
               OR (last_failed_login_at <= NOW() - INTERVAL '15 minutes')
             THEN 1
             ELSE failed_login_attempts + 1
           END
         ) >= 5
         THEN NOW() + INTERVAL '15 minutes'
         ELSE NULL
       END
     WHERE id = $1
     RETURNING failed_login_attempts, locked_until;
     ```
   - Nếu đăng nhập đúng (khi `locked_until IS NULL OR locked_until <= NOW()`): reset `failed_login_attempts = 0, last_failed_login_at = NULL, locked_until = NULL, last_login_at = NOW()` và xóa bucket `ip_email` tương ứng trong `auth_login_throttles`.
   - **Ghi `audit_logs` bắt buộc** cho mọi sự kiện: `AUTH_LOGIN_SUCCESS`, `AUTH_LOGIN_FAILED`, `AUTH_ACCOUNT_LOCKED`, `AUTH_ACCOUNT_UNLOCKED`, `AUTH_PASSWORD_CHANGED`, `AUTH_SESSIONS_REVOKED`.

### 1.3. Bảo mật OAuth Callback (`GET /api/v1/oauth/facebook/callback`)
1. **Không nhận `login_mode` từ Client:** Chế độ OAuth (`business` dùng `FB_LOGIN_CONFIG_ID` hoặc `standard`) chỉ đọc từ biến môi trường trên server.
2. **Consume `state` nguyên tử gắn đúng `user_id` của phiên Admin:**
   - Endpoint `GET /api/v1/oauth/facebook/callback` yêu cầu phiên đăng nhập hiện tại của Admin (`requireAuth` + `requireRole('admin')`).
   - Chuỗi `state` trên query được băm `state_hash = sha256_hex(state)` và consume nguyên tử bằng một câu lệnh `UPDATE ... RETURNING` duy nhất:
     ```sql
     UPDATE oauth_states
     SET consumed_at = NOW()
     WHERE state_hash = $1
       AND user_id = $2
       AND consumed_at IS NULL
       AND expires_at > NOW()
     RETURNING id, login_mode, redirect_uri;
     ```
   - Nếu không trả về dòng nào → ghi `audit_logs` và từ chối ngay với `400 OAUTH_STATE_INVALID_OR_EXPIRED`.
3. **Xử lý nhánh lỗi từ Meta (`error`, `error_code`, `error_reason`, `error_description`):**
   - Nếu người dùng từ chối cấp quyền hoặc Meta trả về tham số `error` / `error_code` trên query callback: server vẫn consume `state` (nếu hợp lệ), ghi `audit_logs` (`action = 'OAUTH_CALLBACK_ERROR'`, lưu `error_code`, `error_reason` đã làm sạch), và trả về phản hồi lỗi rõ ràng `400 OAUTH_AUTHORIZATION_DENIED` mà không gọi đổi token.

---

## 2. Idempotency, Dry-Run, Quota, Phân quyền, Bảo mật Media & Lưu giữ Dữ liệu

### 2.1. Quy trình `idempotency_keys` Nguyên tử, Danh sách Mã Lưu, Lưu tối thiểu & Kiểm tra lại Quyền khi Replay
1. **Chèn khóa, chạy nghiệp vụ và lưu response:**
   - Băm `key_hash = sha256_hex(Idempotency-Key)` và `request_hash = sha256_hex(canonical_json({ params, query, body }))`.
   - Thực hiện upsert có điều kiện chiếm lại khóa đã hết hạn (`expires_at <= NOW()`) hoặc khóa bị treo quá hạn in-flight (`response_body IS NULL AND locked_until <= NOW()`):
     ```sql
     INSERT INTO idempotency_keys (
       key_hash, user_id, endpoint, request_hash, response_body, status_code, locked_at, locked_until, expires_at
     ) VALUES ($1, $2, $3, $4, NULL, NULL, NOW(), NOW() + INTERVAL '2 minutes', NOW() + INTERVAL '24 hours')
     ON CONFLICT (user_id, endpoint, key_hash) DO UPDATE
     SET request_hash = EXCLUDED.request_hash,
         response_body = NULL,
         status_code = NULL,
         locked_at = NOW(),
         locked_until = NOW() + INTERVAL '2 minutes',
         created_at = NOW(),
         expires_at = EXCLUDED.expires_at
     WHERE idempotency_keys.expires_at <= NOW()
        OR (idempotency_keys.response_body IS NULL AND idempotency_keys.locked_until <= NOW())
     RETURNING *;
     ```
   - Chạy toàn bộ nghiệp vụ tạo DB (`posts`, `post_targets`, job `pg-boss`) và cập nhật `status_code` + `response_body` trong **cùng một DB transaction**.
   - **Danh sách đóng (whitelist) các mã trạng thái HTTP được lưu vào `idempotency_keys`:**
     - **Chỉ lưu kết quả `2xx` (`200..299`) và đúng 5 mã lỗi nghiệp vụ `400, 403, 404, 409, 422`** (được cưỡng bức ở tầng DB bởi `CHECK chk_idempotency_response_status_pair` trong Migration 003).
     - **Tất cả các mã trạng thái khác — bao gồm `401`, `413`, `429` (rate limit / lockout tạm thời) và toàn bộ `5xx` (`500, 502, 503, 504...`) — tuyệt đối KHÔNG lưu vào `idempotency_keys`.** Khi gặp các mã này, transaction được rollback (hoặc xóa dòng khóa in-flight) để client có thể retry an toàn bằng chính `Idempotency-Key` đó; nếu code cố tình ghi `status_code = 500` hoặc `429` xuống DB thì PostgreSQL cũng từ chối ngay bởi `CHECK` constraint.
   - Nếu câu `INSERT ... ON CONFLICT` không chiếm được khóa (do khóa đang còn hạn):
     - Nếu `existing.request_hash !== request_hash` → trả ngay **`409 IDEMPOTENCY_CONFLICT`**.
     - Nếu `existing.response_body IS NULL` (request trước đang chạy và `locked_until > NOW()`) → trả ngay **`409 IDEMPOTENCY_CONFLICT`** (`"Request cùng Idempotency-Key đang được xử lý"`).
2. **Lưu Response tối thiểu, Dựng lại từ DB & Kiểm tra lại Quyền Page khi Replay:**
   - Cột `response_body` trong `idempotency_keys` chỉ lưu dữ liệu tham chiếu tối thiểu (ví dụ `{ post_id, target_ids, schedule_id }` đối với `2xx`, hoặc `{ error_code, message, details }` đối với `400/403/404/409/422`).
   - Khi client replay cùng `Idempotency-Key` + cùng `request_hash`:
     1. Server **bắt buộc kiểm tra lại quyền hiện tại của user trên các Page liên quan** (`user_page_permissions`, `users.is_active`). Nếu sau lần gọi đầu tiên user đã bị thu hồi quyền trên Page đó, lần replay sẽ trả về `403 PAGE_ACCESS_DENIED` (không làm rò rỉ dữ liệu Page đã mất quyền).
     2. Nếu quyền hợp lệ, server đọc lại trạng thái mới nhất của `posts` / `post_targets` từ DB, dựng lại DTO qua whitelist và trả về kèm header `Idempotent-Replayed: true`.
3. **Khóa Idempotency cấp Target & Queue:**
   - `post_targets.idempotency_key = sha256_hex(user_id + "|" + key_hash + "|" + page_id)`.
   - Khi đẩy job vào `pg-boss@12.38.2`, luôn truyền **`singletonKey: target.id`** (tức `post_targets.id`) để hàng đợi không bao giờ xếp 2 job active cùng lúc cho cùng 1 `target_id`.
4. **Đối soát trước khi Retry sau Lỗi Mơ hồ & Lease/Heartbeat cho `publishing`:**
   - Khi lệnh gọi HTTP tới Graph API gặp lỗi mơ hồ (network timeout, socket reset/hang up, HTTP `502`/`503`/`504`), Worker **bắt buộc đặt `post_targets.needs_reconcile = TRUE`**.
   - Ở lần chạy kế tiếp (tự động hoặc qua `POST /api/v1/post-targets/:targetId/retry`), nếu `needs_reconcile = TRUE`, Worker **phải chạy bước đối soát (`reconcile`) qua `/published_posts` (hoặc `/scheduled_posts`) trước tiên**; chỉ khi xác nhận bài chưa lên Facebook mới được phép gọi lại `POST`.
   - Trong suốt quá trình `publishing`, Worker cấp phát lease `publishing_lease_expires_at = NOW() + INTERVAL '5 minutes'` và cập nhật nhịp tim `publishing_heartbeat_at = NOW()` mỗi 60 giây.

### 2.2. Quy tắc `dry_run` Một chiều, Thời điểm Đánh giá, Tạo Target Mới & Xử lý Lỗi `23505`
1. **Một chiều ở Request:** Client chỉ được phép truyền `dry_run: true` (`z.literal(true).optional()`). Truyền `dry_run: false` bị từ chối ngay (`400 VALIDATION_ERROR`).
2. **Đánh giá tại Thời điểm Chạy (Execution-time Evaluation):**
   - Công thức quyết định tại Worker:
     `effective_dry_run = (SERVER_DRY_RUN === true) || (target.is_dry_run === true)`
   - Nghĩa là nếu một `post_target` (hoặc `recurring_schedules`) được đánh dấu `is_dry_run = TRUE`, nó sẽ luôn chạy ở chế độ `dry-run` kể cả khi sau đó server đổi `DRY_RUN=false`. Ngược lại, nếu server đang bật `SERVER_DRY_RUN = true`, mọi target đều bị ép chạy `dry-run`.
3. **Không va chạm `UNIQUE (post_id, page_id, is_dry_run)`, Tạo Target Mới & Xử lý Lỗi `23505`:**
   - Bảng `post_targets` sử dụng ràng buộc **`UNIQUE (post_id, page_id, is_dry_run)`** (`uq_post_targets_post_page_dry_run` tại Migration 003).
   - **Quy tắc 1 — Tạo target mới thay vì sửa cờ của dòng đã chạy xong:** Khi một bài đăng đã từng chạy thử (`is_dry_run = TRUE`, `status = 'published'`), nếu sau đó người dùng gọi đăng thật (`publish-now` / `schedule` khi `SERVER_DRY_RUN = false`), tầng Service **tạo một dòng `post_targets` mới với `is_dry_run = FALSE`** (giữ nguyên dòng `is_dry_run = TRUE` làm lịch sử đối chiếu, tuyệt đối không đổi cờ `is_dry_run` trên dòng đã chạy xong).
   - **Quy tắc 2 — Bắt lỗi PostgreSQL `23505` (`unique_violation`) tại Worker, Hủy dòng Dry-Run đang cố đổi cờ ngoài Transaction lỗi (hoặc qua `SAVEPOINT`) và không retry mù:**
     - Trong trường hợp đặc biệt khi một dòng `scheduled` đang mang `is_dry_run = TRUE` (do được tạo lúc server bật dry-run) được Worker chuyển trạng thái nguyên tử `UPDATE post_targets SET status = 'publishing', is_dry_run = FALSE WHERE id = $target_id ...` nhưng trên DB đã tồn tại sẵn một dòng đăng thật `(post_id, page_id, is_dry_run = FALSE)`, PostgreSQL sẽ ném lỗi SQLSTATE **`23505` (`unique_violation` trên `uq_post_targets_post_page_dry_run`)**.
     - **Dòng bị hủy là dòng dry-run (`id = $target_id`, `is_dry_run = TRUE`) đang cố đổi cờ sang `FALSE`** (dòng đăng thật `is_dry_run = FALSE` đã tồn tại từ trước được giữ nguyên, không bị chạm tới).
     - Vì lỗi `23505` làm hỏng (abort) transaction hiện tại của PostgreSQL (`SQLSTATE 25P02`), Worker **phải thực hiện `ROLLBACK` transaction đã lỗi (hoặc dùng `SAVEPOINT sp_lock_target` trước câu `UPDATE` rồi `ROLLBACK TO SAVEPOINT sp_lock_target`)**, sau đó chạy **câu lệnh `UPDATE` riêng biệt** để hủy dòng dry-run đó:
       ```sql
       -- Lưu ý: last_error_code có kiểu INTEGER (dùng cho mã lỗi số của Meta Graph API) nên đặt là NULL;
       -- phân loại lỗi nội bộ ghi vào last_error_category = 'DUPLICATE_REAL_TARGET' (Migration 005) và last_error_message.
       UPDATE post_targets
       SET status = 'cancelled',
           last_error_code = NULL,
           last_error_subcode = NULL,
           last_error_category = 'DUPLICATE_REAL_TARGET',
           last_error_message = 'Dòng dry-run cố chuyển sang is_dry_run=FALSE nhưng bản ghi đăng thật (post_id, page_id, FALSE) đã tồn tại (SQLSTATE 23505)',
           updated_at = NOW()
       WHERE id = $1
         AND is_dry_run = TRUE;
       ```
     - Sau khi cập nhật `status = 'cancelled'`, Worker ghi log cảnh báo và **kết thúc job ngay lập tức (tuyệt đối không retry mù)**.

### 2.3. Quản lý Quota (`FOR UPDATE`), `allowed_time_windows`, `fb_native`, Bulk & Dedup Lock
1. **Khóa `FOR UPDATE` dòng Page & Tính cả `publishing` / `scheduled_on_fb` vào Quota:**
   - Trong Worker, trước khi chuyển target sang `publishing` (khi `effective_dry_run = false`), bắt buộc khóa dòng Page:
     ```sql
     SELECT id, status, token_status, is_auto_post_enabled, max_posts_per_day,
            min_interval_seconds, allowed_time_windows, buc_cooldown_until
     FROM fb_pages
     WHERE id = $1
     FOR UPDATE;
     ```
   - Số bài đã dùng trong ngày (theo ngày `Asia/Ho_Chi_Minh`) với `is_dry_run = FALSE` được tính bằng tổng các dòng có:
     - `status = 'published'` có `published_at` trong ngày hiện tại (`Asia/Ho_Chi_Minh`), **CỘNG VỚI**
     - `status = 'publishing'` đang chạy, **CỘNG VỚI**
     - `status = 'scheduled_on_fb'` có `fb_scheduled_publish_time` rơi vào ngày hiện tại (`Asia/Ho_Chi_Minh`).
   - Khoảng cách tối thiểu `min_interval_seconds` cũng kiểm tra dựa trên `MAX(COALESCE(published_at, publishing_started_at))` của các dòng `status IN ('published', 'publishing') AND is_dry_run = FALSE`.
2. **Kiểm tra `allowed_time_windows` trong Worker & Dời lịch không tăng `attempt_count`:**
   - Worker kiểm tra giờ hiện tại theo `Asia/Ho_Chi_Minh` có nằm trong ít nhất một khoảng của `fb_pages.allowed_time_windows` hay không (hỗ trợ cả khoảng trong ngày `start < end` như `06:00 -> 23:00` và khoảng qua đêm `start > end` như `22:00 -> 02:00`).
   - Nếu đang ngoài khung giờ cho phép, hoặc đã chạm `max_posts_per_day`, hoặc vi phạm `min_interval_seconds`, hoặc `buc_cooldown_until > NOW()`: Worker tính thời điểm hợp lệ sớm nhất tiếp theo (`next_slot`), cập nhật `scheduled_for = next_slot, status = 'scheduled'` (**tuyệt đối KHÔNG tăng `attempt_count`**), và đẩy lại job với `startAfter = next_slot`.
3. **Xử lý Vòng đời `fb_native` (`scheduled_publish_time`):**
   - Khi đặt lịch với `schedule_mode = 'fb_native'`, hệ thống kiểm tra quota của ngày đích (ngày của `scheduled_at` theo `Asia/Ho_Chi_Minh`).
   - Sau khi gửi lên Facebook (`published=false`, `scheduled_publish_time`), bản ghi mang trạng thái `scheduled_on_fb`.
   - Khi bài được Facebook tự động đăng vào thời điểm hẹn, trạng thái chuyển từ `scheduled_on_fb` → `published` (cập nhật `published_at`) qua 2 kênh:
     1. Sự kiện Webhook Page `feed` (`verb = 'add'`, khớp `fb_post_id`).
     2. Job đối soát định kỳ quét các dòng `status = 'scheduled_on_fb' AND fb_scheduled_publish_time <= EXTRACT(EPOCH FROM NOW())`, kiểm tra trên `/{fb_post_id}` hoặc `/{page-id}/published_posts` để chuyển sang `published`.
4. **Chính sách Bulk Publishing (`POST /api/v1/bulk-posts`):**
   - **Bước tiếp nhận & xếp hàng (HTTP Request): All-or-Nothing (Nguyên tử 100%).**
     Server kiểm tra toàn bộ các Page đích (tối đa 50 Pages duy nhất) phải thỏa mãn:
     1. User hiện tại có đủ quyền trên tất cả các Page đích.
     2. Tất cả Page đích đều đang `status = 'active'`, `token_status IN ('valid', 'expiring_soon')`, `is_auto_post_enabled = TRUE`, và trong mảng `fb_pages.tasks` có quyền đăng bài (`CREATE_CONTENT` hoặc `MANAGE` — *cần đối chiếu tài liệu Meta*).
     3. Không có Page đích nào bị trùng `content_hash` (khi `effective_dry_run = false`).
     Nếu bất kỳ Page nào vi phạm, toàn bộ request bị từ chối (`409` / `403` / `400`) kèm danh sách chi tiết từng `page_id` bị lỗi, không tạo bản ghi dở dang.
   - **Bước thực thi nền (Worker): Partial Completion (Thành công từng phần).**
     Sau khi đã tạo `post_targets` và đẩy job cho từng Page, mỗi Page chạy độc lập; bài gốc `posts.status` được cập nhật thành `completed` (tất cả thành công), `partial_failed` (một số thành công, một số thất bại), hoặc `failed` (tất cả thất bại).
5. **Chống Trùng Nội dung (`content_hash`) bằng `pg_advisory_xact_lock`:**
   - Khi kiểm tra trùng `content_hash` và chèn `post_targets` (với `is_dry_run = FALSE`), hệ thống gọi:
     ```sql
     SELECT pg_advisory_xact_lock(hashtext(page_id::text || ':' || content_hash));
     ```
     ngay trong transaction trước khi chạy câu `SELECT` kiểm tra trùng để chặn triệt để 2 request song song lọt qua cùng lúc.
6. **`PATCH /api/v1/pages/:pageId/config` chỉ được tắt Auto-Post; Bật lại qua `/resume`:**
   - Trong `PATCH /api/v1/pages/:pageId/config`, trường `is_auto_post_enabled` chỉ chấp nhận giá trị `false` (dùng khi Admin muốn tạm dừng thủ công một Page, đặt `pause_reason = 'MANUAL_ADMIN'`).
   - Để **bật lại** (`is_auto_post_enabled = TRUE`), Admin bắt buộc phải gọi `POST /api/v1/pages/:pageId/resume` (endpoint này kiểm tra `status = 'active'`, `token_status != 'reauth_required'`, xóa `pause_reason` và ghi `audit_logs`).

### 2.4. Quy tắc Phân quyền (`sub_user` Ownership, DTO Whitelist, Default `false`, Chặn tự khóa)
1. **Ownership của `sub_user`:**
   - `sub_user` chỉ được sửa (`PATCH`), xóa (`DELETE`), đặt lịch (`schedule`), đăng ngay (`publish-now`), hủy (`cancel`), hoặc retry trên các bài đăng (`posts`) và lịch lặp (`recurring_schedules`) **do chính mình tạo (`author_id = req.user.id` / `created_by = req.user.id`)**.
2. **Lọc `post_targets` và `page_groups` theo quyền thực tế:**
   - Khi `sub_user` xem bài đăng (`GET /api/v1/posts`, `GET /api/v1/posts/:postId`), mảng `post_targets` chỉ trả về các dòng thuộc Page mà `sub_user` đang có quyền trong `user_page_permissions`.
   - Khi `sub_user` gọi `GET /api/v1/page-groups`, chỉ hiển thị những nhóm không rỗng mà `sub_user` có quyền trên **toàn bộ (100%) các Page thành viên** trong nhóm đó.
3. **Kiểm tra quyền sở hữu `media_asset_ids`:**
   - Khi `sub_user` truyền `media_asset_ids`, hệ thống kiểm tra toàn bộ các media đó phải có `uploaded_by = req.user.id` và `status = 'ready'`.
4. **DTO Whitelist nghiêm ngặt:**
   - Mọi phản hồi API đều đi qua hàm serializer chỉ trích xuất đúng danh sách trường được phép (DTO Whitelist); **tuyệt đối không bao giờ trả về `encrypted_user_token`, `encrypted_page_token`, `encryption_iv`, `encryption_auth_tag`, `encryption_key_id`, `password_hash`, `token_hash`, `csrf_token_hash`**.
5. **Gán quyền Page (`PUT /api/v1/users/:userId/page-permissions`):**
   - Mặc định tất cả các cờ quyền (`can_create_post`, `can_schedule_post`, `can_publish_now`, `can_view_insights`) là **`false`**.
   - Không giới hạn ở 50 phần tử (cho phép truyền toàn bộ Page của tài khoản), nhưng validate **không trùng lặp `page_id`** trong mảng `permissions`, và kiểm tra user đích (`:userId`) **bắt buộc có `role = 'sub_user'`** (từ chối với `400 INVALID_TARGET_USER_ROLE` nếu `:userId` là `admin`).
6. **Chặn Admin tự khóa hoặc tự thu hồi toàn bộ quyền của chính mình:**
   - Trong `PATCH /api/v1/users/:userId`, nếu `:userId === req.user.id` và `is_active === false` (hoặc đổi `role`), trả về `400 CANNOT_MODIFY_OWN_ADMIN_STATUS`.

### 2.5. Bảo mật Media: Thứ tự Middleware trước `multer`, Chống SSRF cho `from-url` & Đường dẫn tương đối
1. **Thứ tự Middleware cho `POST /api/v1/media/upload`:**
   - Chuỗi middleware bắt buộc chạy theo đúng thứ tự:
     `requireAuth` → `requireCsrfAndOrigin` (nếu dùng Cookie) → `rateLimiter('media_upload')` → `requireAnyPageCreatePermission` → `multer` (streaming, giới hạn `10 MB` cho ảnh / `200 MB` cho video) → `verifyMagicBytesAndMove`.
   - Tuyệt đối không để request chưa xác thực hoặc sai CSRF chạm vào `multer`.
2. **Chống SSRF nhiều lớp cho `POST /api/v1/media/from-url`:**
   - Chỉ chấp nhận URL có scheme `https:`, cổng mặc định `443`, không chứa thông tin đăng nhập (`username`/`password`).
   - Trước khi kết nối, phân giải DNS (`dns.lookup(hostname, { all: true })`) và kiểm tra **mọi IP (IPv4 & IPv6)** trả về: chặn toàn bộ dải loopback, private, link-local, carrier-grade NAT, cloud metadata (`127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `100.64.0.0/10`, `0.0.0.0/8`, `::1`, `fc00::/7`, `fe80::/10`, `::ffff:0:0/96`), và ghim socket kết nối trực tiếp vào IP đã xác minh (chống DNS Rebinding).
   - **Tắt hoàn toàn HTTP Redirect (`redirect: 'error'` / `maxRedirects: 0`)**.
   - Áp dụng timeout chặt (`connectTimeout: 5000ms`, `totalTimeout: 30000ms`), giới hạn dung lượng đọc stream (`10 MB` cho ảnh, `200 MB` cho video) và **kiểm tra Magic Bytes** thực tế đầu stream trước khi lưu file `<uuid_v4>.<safe_ext>`.
3. **Lưu `storage_path` tương đối ngoài `public`:**
   - Cột `media_assets.storage_path` chỉ lưu đường dẫn tương đối (ví dụ `2026/11/<uuid_v4>.jpg`) tính từ thư mục gốc `MEDIA_STORAGE_DIR` (nằm ngoài `public`).

### 2.6. Chính sách Lưu giữ Dữ liệu (Data Retention) & Chỉ mục Dọn dẹp (Migration 004)
Job định kỳ `cleanup-expired` (chạy mỗi giờ, xóa theo lô `LIMIT 1000` để không khóa bảng) thực thi chính sách lưu giữ sau:
1. **Bảng `webhook_events` (bao gồm cả trạng thái `failed`):**
   - Khi tiếp nhận sự kiện tại `POST /api/v1/webhooks/facebook`, bản ghi được tạo với `status = 'received'` và `expires_at = NOW() + INTERVAL '30 days'`.
   - Khi Worker `webhook-event-process` xử lý xong ở trạng thái `processed` hoặc `ignored`: giữ nguyên hạn **30 ngày** (`expires_at = received_at + INTERVAL '30 days'`).
   - **Khi Worker chuyển sự kiện sang trạng thái `failed` (sau khi đã hết số lần retry):** Worker **bắt buộc đồng thời đặt `webhook_events.expires_at = NOW() + INTERVAL '90 days'`** trong câu lệnh `UPDATE`:
     ```sql
     UPDATE webhook_events
     SET status = 'failed',
         expires_at = NOW() + INTERVAL '90 days',
         last_error = $2
     WHERE id = $1;
     ```
   - **Job `cleanup-expired` xóa thống nhất theo `expires_at <= NOW()`:**
     ```sql
     DELETE FROM webhook_events
     WHERE id IN (
       SELECT id FROM webhook_events
       WHERE status IN ('processed', 'ignored', 'failed')
         AND expires_at <= NOW()
       ORDER BY expires_at ASC
       LIMIT 1000
     );
     ```
   - Chỉ mục hỗ trợ ([004_retention_indexes_and_bucket_len.sql](file:///Users/wter/Downloads/FB_Automation/migrations/004_retention_indexes_and_bucket_len.sql)):
     `CREATE INDEX idx_webhook_events_cleanup_expires ON webhook_events (expires_at) WHERE status IN ('processed', 'ignored', 'failed');`
2. **Bảng `sessions` (cả phiên hết hạn `expires_at` và phiên đã thu hồi `revoked_at`):**
   - Phiên hết hạn tự nhiên (`expires_at <= NOW()`): xóa ngay trong chu kỳ `cleanup-expired`, sử dụng chỉ mục `idx_sessions_expires_at ON sessions (expires_at)`.
   - Phiên đã bị thu hồi chủ động (`revoked_at IS NOT NULL`): giữ lại **7 ngày kể từ `revoked_at`** để phục vụ đối chiếu bảo mật, sau đó xóa theo lô:
     ```sql
     DELETE FROM sessions
     WHERE id IN (
       SELECT id FROM sessions
       WHERE (revoked_at IS NOT NULL AND revoked_at <= NOW() - INTERVAL '7 days')
          OR (expires_at <= NOW())
       LIMIT 1000
     );
     ```
   - Chỉ mục hỗ trợ ([004_retention_indexes_and_bucket_len.sql](file:///Users/wter/Downloads/FB_Automation/migrations/004_retention_indexes_and_bucket_len.sql)):
     `CREATE INDEX idx_sessions_revoked_at ON sessions (revoked_at) WHERE revoked_at IS NOT NULL;`
3. **Các bảng tạm khác:**
   - `oauth_states`: xóa khi `expires_at <= NOW()` (`idx_oauth_states_expires_at`).
   - `idempotency_keys`: xóa khi `expires_at <= NOW()` (`idx_idempotency_keys_expires_at`).
   - `auth_login_throttles`: xóa khi `window_started_at <= NOW() - INTERVAL '15 minutes' AND (blocked_until IS NULL OR blocked_until <= NOW())` (`idx_auth_login_throttles_cleanup`).

---

## 3. Danh sách Đầy đủ các Endpoint Gom nhóm theo Thứ tự Làm (`P0` / `P1` / `P2`)

### Đợt 0 — Bước (d): Health & Readiness Probes

| Mã | Ưu tiên | Method & Endpoint | Mô tả | `admin` | `sub_user` | Ghi chú |
| :--- | :---: | :--- | :--- | :---: | :---: | :--- |
| M0.1 | **P0** | `GET /api/v1/health` | Liveness check của HTTP server | Public | Public | Trả `{ ok: true, dry_run, data: { status: 'alive' } }`. |
| M0.2 | **P0** | `GET /api/v1/ready` | Readiness check (kiểm tra kết nối PostgreSQL & trạng thái `pg-boss`) | Public | Public | Trả `200` khi DB + Queue sẵn sàng, `503` khi lỗi. |

---

### Đợt 1 — Bước (e) / Module 1: Xác thực Session, OAuth Facebook Login for Business, Đồng bộ Page & Kiểm tra Token

| Mã | Ưu tiên | Method & Endpoint | Mô tả | `admin` | `sub_user` | Quyền theo Page / Ghi chú bảo mật |
| :--- | :---: | :--- | :--- | :---: | :---: | :--- |
| M1.1 | **P0** | `POST /api/v1/auth/login` | Đăng nhập, kiểm tra `Origin`/`Referer`, kiểm tra `auth_login_throttles` & `users.locked_until`, tạo `sessions` (32B token), set Cookie (`__Host-fb_session` khi `COOKIE_SECURE=true`, `fb_session` khi `COOKIE_SECURE=false` ở dev HTTP) + trả `token` & `csrf_token` | ✅ | ✅ | Băm giả nếu email lạ; khóa tạm 15m sau 5 lần sai; không dùng ngoại lệ `X-Client-Type: api`; ghi `audit_logs`. |
| M1.2 | **P0** | `POST /api/v1/auth/logout` | Đăng xuất: đặt `sessions.revoked_at = NOW()`, xóa Cookie (`__Host-fb_session` / `fb_session` theo `COOKIE_SECURE`) | ✅ | ✅ | Bắt buộc `X-CSRF-Token` + `Origin` nếu dùng Cookie. |
| M1.3 | **P0** | `GET /api/v1/auth/me` | Lấy thông tin user hiện tại, `csrf_token` (dẫn xuất HMAC) và danh sách quyền Page | ✅ | ✅ | Kiểm tra `is_active = TRUE`, TTL tuyệt đối & idle timeout. |
| M1.4 | **P0** | `PATCH /api/v1/auth/password` | Đổi mật khẩu cá nhân (`current_password`, `new_password`), thu hồi toàn bộ phiên của user | ✅ | ✅ | Ghi `audit_logs`, cấp lại phiên mới cho request hiện tại. |
| M1.5 | **P0** | `GET /api/v1/oauth/facebook/url` | Sinh URL OAuth (đọc `FB_LOGIN_MODE` / `FB_LOGIN_CONFIG_ID` từ server) + lưu `oauth_states` gắn `user_id` | ✅ | ❌ | Chỉ `admin`. Không nhận `login_mode` từ client. |
| M1.6 | **P0** | `GET /api/v1/oauth/facebook/callback` | Consume `state` nguyên tử gắn `user_id` của phiên Admin, xử lý nhánh `error` hoặc đổi long-lived token qua `POST`, kiểm tra `/debug_token`, mã hóa AES-256-GCM + `key_id`, đồng bộ `/me/accounts` | ✅ | ❌ | Chỉ `admin`. Không đưa secret/token lên URL query. |
| M1.7 | **P0** | `GET /api/v1/connected-accounts` | Xem trạng thái tài khoản chính, `token_status`, hạn token & `reauth_instructions` (DTO whitelist) | ✅ | ❌ | Chỉ `admin`. Không trả bất kỳ cột `encrypted_*`. |
| M1.8 | **P0** | `POST /api/v1/connected-accounts/:accountId/sync` | Nút "Đồng bộ lại": quét `/me/accounts` (phân trang), thêm Page mới, đánh dấu `revoked` Page bị gỡ quyền, kiểm tra `/debug_token` | ✅ | ❌ | Chỉ `admin`. Rate limit 30 req/phút. |
| M1.9 | **P0** | `GET /api/v1/pages` | Danh sách Page kèm trạng thái token, `is_auto_post_enabled`, `pause_reason` | ✅ (Tất cả) | ✅ (Được gán) | `sub_user` chỉ thấy Page có trong `user_page_permissions`. |
| M1.10 | **P0** | `GET /api/v1/pages/:pageId` | Xem chi tiết cấu hình 1 Page & quota đã dùng trong ngày (gồm cả `published`, `publishing`, `scheduled_on_fb`) | ✅ | ✅ (Được gán) | Kiểm tra quyền truy cập Page. |
| M1.11 | **P0** | `PATCH /api/v1/pages/:pageId/config` | Tắt `is_auto_post_enabled` (`false`), sửa `max_posts_per_day`, `min_interval_seconds`, `allowed_time_windows`, `template_variables`, `configured_insight_metrics` | ✅ | ❌ | Chỉ `admin`. Để bật lại `is_auto_post_enabled` phải gọi `/resume`. |
| M1.12 | **P2** | `POST /api/v1/connected-accounts/:accountId/disconnect` | Ngắt kết nối tài khoản chính (đổi trạng thái `revoked`, tắt auto-post; không xóa cứng) | ✅ | ❌ | Chỉ `admin`. |

---

### Đợt 2 — Bước (f) / Module 2: Bài đăng Text/Link, Worker, Phân loại lỗi, Idempotency, Đối soát bài kẹt & Dry-Run

| Mã | Ưu tiên | Method & Endpoint | Mô tả | `admin` | `sub_user` | Quyền theo Page / Ghi chú bảo mật |
| :--- | :---: | :--- | :--- | :---: | :---: | :--- |
| M2.1 | **P0** | `POST /api/v1/posts` | Tạo bản nháp (`draft`) hoặc tạo kèm danh sách `targets` (kiểm tra trùng `content_hash` có khóa `pg_advisory_xact_lock`) | ✅ | ✅ | Bắt buộc `Idempotency-Key`. Kiểm tra `can_create_post = TRUE` trên mọi `page_id` đích. |
| M2.2 | **P0** | `GET /api/v1/posts` | Danh sách bài đăng gốc kèm tổng hợp trạng thái các Page đích (lọc `post_targets` theo quyền Page) | ✅ (Tất cả) | ✅ (Được gán) | Phân trang cursor có validate. |
| M2.3 | **P0** | `GET /api/v1/posts/:postId` | Chi tiết bài đăng gốc & danh sách `post_targets` (chỉ trả các target mà user có quyền trên Page) | ✅ | ✅ | Kiểm tra quyền trên Page. |
| M2.4 | **P0** | `GET /api/v1/post-targets/:targetId` | Xem chi tiết trạng thái, lịch sử lỗi, thông tin đối soát & `dry_run_payload` của 1 `post_target` | ✅ | ✅ | Kiểm tra quyền trên `page_id` của target. |
| M2.5 | **P0** | `PATCH /api/v1/posts/:postId` | Sửa bản nháp (`draft`) hoặc bài đang `scheduled` / `scheduled_on_fb` | ✅ | ✅ (Bài của mình) | `sub_user` chỉ sửa bài có `author_id = mình` và còn `can_create_post`. |
| M2.6 | **P0** | `DELETE /api/v1/posts/:postId` | Xóa cứng nếu là `draft` / `cancelled` chưa đăng thật; từ chối xóa cứng nếu đã đăng thật / có insights | ✅ | ✅ (Bài của mình) | `sub_user` chỉ xóa bài có `author_id = mình`. |
| M2.7 | **P0** | `POST /api/v1/posts/:postId/publish-now` | Đẩy job đăng ngay vào `pg-boss` (`singletonKey = target_id`, cùng DB transaction) | ✅ | ✅ (Bài của mình) | Bắt buộc `Idempotency-Key`. Kiểm tra `can_publish_now = TRUE`. |
| M2.8 | **P0** | `POST /api/v1/post-targets/:targetId/retry` | Retry thủ công 1 Page đích bị `failed` / `failed_retryable` (nếu `needs_reconcile = TRUE` thì đối soát trước) | ✅ | ✅ (Bài của mình) | Kiểm tra `can_publish_now = TRUE` trên `page_id`. |
| M2.9 | **P0** | `POST /api/v1/post-targets/:targetId/cancel` | Hủy riêng 1 Page đích đang ở trạng thái `scheduled` / `scheduled_on_fb` / `failed_retryable` | ✅ | ✅ (Bài của mình) | Kiểm tra `can_schedule_post` hoặc `can_create_post`. |
| M2.10 | **P0** | `POST /api/v1/pages/:pageId/resume` | Mở khóa lại `is_auto_post_enabled = TRUE` cho Page sau khi kiểm tra lỗi `368` hoặc Reauth | ✅ | ❌ | Chỉ `admin`. |
| M2.11 | **P0** | `POST /api/v1/pages/:pageId/reconcile-posts` | Chạy đối soát thủ công bài kẹt `publishing` / bài hẹn `scheduled_on_fb` qua `/published_posts` & `/scheduled_posts` | ✅ | ❌ | Chỉ `admin`. |

---

### Đợt 3 — Bước (g.1): Upload & Quản lý Media (Ảnh 1 tấm, Nhiều ảnh & Video)

| Mã | Ưu tiên | Method & Endpoint | Mô tả | `admin` | `sub_user` | Quyền theo Page / Ghi chú bảo mật |
| :--- | :---: | :--- | :--- | :---: | :---: | :--- |
| M3.1 | **P1** | `POST /api/v1/media/upload` | Upload ảnh (`<=10MB`) / video (`<=200MB`) local qua `multer` (chạy sau Auth/CSRF/Rate-Limit), kiểm tra magic bytes, lưu đường dẫn tương đối ngoài `public` | ✅ | ✅ | `sub_user` cần `can_create_post = TRUE` trên ít nhất 1 Page. |
| M3.2 | **P1** | `POST /api/v1/media/from-url` | Tải media từ URL HTTPS có chống SSRF (chặn IP nội bộ sau DNS resolve, tắt redirect, timeout, giới hạn dung lượng, kiểm tra magic bytes) | ✅ | ✅ | `sub_user` cần `can_create_post = TRUE` trên ít nhất 1 Page. |
| M3.3 | **P1** | `GET /api/v1/media` | Danh sách media đã tải lên | ✅ | ✅ (Của mình) | `sub_user` chỉ thấy media có `uploaded_by = mình`. |
| M3.4 | **P1** | `GET /api/v1/media/:mediaId` | Xem chi tiết metadata của 1 media asset | ✅ | ✅ (Của mình) | Kiểm tra `uploaded_by` đối với `sub_user`. |
| M3.5 | **P1** | `DELETE /api/v1/media/:mediaId` | Xóa media chưa gắn vào bài đăng (hoặc đánh dấu `deleted` và xóa file vật lý nếu không còn tham chiếu trong `post_media`) | ✅ | ✅ (Của mình) | Kiểm tra `uploaded_by` đối với `sub_user`. |

---

### Đợt 4 — Bước (g.2): Lên lịch theo giờ, Lịch lặp Hằng ngày/Tuần, `scheduled_publish_time` & Hủy/Sửa

| Mã | Ưu tiên | Method & Endpoint | Mô tả | `admin` | `sub_user` | Quyền theo Page / Ghi chú bảo mật |
| :--- | :---: | :--- | :--- | :---: | :---: | :--- |
| M4.1 | **P1** | `POST /api/v1/posts/:postId/schedule` | Đặt lịch đăng theo giờ (`internal` mặc định hoặc `fb_native` 10 phút – 30 ngày, múi giờ `Asia/Ho_Chi_Minh`) | ✅ | ✅ (Bài của mình) | Bắt buộc `Idempotency-Key`. Kiểm tra `can_schedule_post = TRUE`. |
| M4.2 | **P1** | `POST /api/v1/posts/:postId/cancel` | Hủy toàn bộ các target chưa đăng của bài (hủy job `pg-boss` hoặc gọi `DELETE /{fb_post_id}` nếu `scheduled_on_fb`) | ✅ | ✅ (Bài của mình) | Kiểm tra `can_schedule_post = TRUE`. |
| M4.3 | **P1** | `GET /api/v1/recurring-schedules` | Danh sách cấu hình lịch lặp hằng ngày/tuần | ✅ | ✅ (Của mình) | Lọc theo `created_by` và quyền Page. |
| M4.4 | **P1** | `GET /api/v1/recurring-schedules/:scheduleId` | Xem chi tiết 1 cấu hình lịch lặp | ✅ | ✅ (Của mình) | Kiểm tra quyền trên toàn bộ Page đích của lịch. |
| M4.5 | **P1** | `POST /api/v1/recurring-schedules` | Tạo lịch lặp mới (`daily` / `weekly`, múi giờ `Asia/Ho_Chi_Minh`, có `is_dry_run`, tối đa 50 Pages) | ✅ | ✅ | Bắt buộc `Idempotency-Key`. Kiểm tra `can_create_post` + `can_schedule_post` và `uploaded_by` của media. |
| M4.6 | **P1** | `PATCH /api/v1/recurring-schedules/:scheduleId` | Sửa cấu hình hoặc bật/tắt (`is_active`) lịch lặp | ✅ | ✅ (Của mình) | Kiểm tra `can_schedule_post = TRUE`. |
| M4.7 | **P1** | `DELETE /api/v1/recurring-schedules/:scheduleId` | Ngừng và xóa cấu hình lịch lặp (giữ nguyên các bài `posts` đã sinh trước đó) | ✅ | ✅ (Của mình) | Kiểm tra `can_schedule_post = TRUE`. |

---

### Đợt 5 — Bước (g.3): Đăng Hàng loạt (Bulk Publishing), Nhóm Page, Giãn cách + Jitter & Biến thể

| Mã | Ưu tiên | Method & Endpoint | Mô tả | `admin` | `sub_user` | Quyền theo Page / Ghi chú bảo mật |
| :--- | :---: | :--- | :--- | :---: | :---: | :--- |
| M5.1 | **P1** | `POST /api/v1/bulk-posts` | Đăng/hẹn giờ hàng loạt lên nhiều Page hoặc Nhóm Page (tối đa **50 Pages/request**, tiếp nhận All-or-Nothing, chạy Worker Partial Completion) | ✅ | ✅ | Bắt buộc `Idempotency-Key`. Kiểm tra mọi Page đích phải `active`, token hợp lệ, đủ `tasks` và quyền `sub_user`. |
| M5.2 | **P1** | `GET /api/v1/page-groups` | Danh sách nhóm Page | ✅ | ✅ (Đủ quyền 100% Page) | `sub_user` chỉ thấy nhóm không rỗng mà mình có quyền trên mọi Page thành viên. |
| M5.3 | **P1** | `GET /api/v1/page-groups/:groupId` | Xem chi tiết nhóm Page và danh sách Page thành viên | ✅ | ✅ (Đủ quyền 100% Page) | Trả `403`/`404` nếu `sub_user` thiếu quyền trên bất kỳ Page nào trong nhóm. |
| M5.4 | **P1** | `POST /api/v1/page-groups` | Tạo nhóm Page mới (tối đa 50 Pages/nhóm, không trùng `page_id`) | ✅ | ❌ | Chỉ `admin`. |
| M5.5 | **P1** | `PUT /api/v1/page-groups/:groupId` | Cập nhật tên/mô tả và danh sách `page_ids` trong nhóm | ✅ | ❌ | Chỉ `admin`. |
| M5.6 | **P2** | `DELETE /api/v1/page-groups/:groupId` | Xóa nhóm Page (không ảnh hưởng dữ liệu Page) | ✅ | ❌ | Chỉ `admin`. |

---

### Đợt 6 — Bước (g.4): Thống kê Bài đăng & Page Insights Time-series

| Mã | Ưu tiên | Method & Endpoint | Mô tả | `admin` | `sub_user` | Quyền theo Page / Ghi chú bảo mật |
| :--- | :---: | :--- | :--- | :---: | :---: | :--- |
| M6.1 | **P1** | `GET /api/v1/post-targets/:targetId/insights` | Lịch sử time-series (`reactions`, `comments`, `shares` từ Post node; `reach` & `raw_insights_payload` từ `/insights`) | ✅ | ✅ | Kiểm tra `can_view_insights = TRUE` trên `page_id` của target. |
| M6.2 | **P1** | `POST /api/v1/post-targets/:targetId/insights/sync` | Đẩy job thu thập thống kê mới nhất cho 1 bài đăng | ✅ | ✅ | Kiểm tra `can_view_insights = TRUE`. |
| M6.3 | **P1** | `GET /api/v1/pages/:pageId/insights/summary` | Tổng hợp thống kê theo khoảng thời gian (`from <= to`) của 1 Page | ✅ | ✅ | Kiểm tra `can_view_insights = TRUE`. |

---

### Đợt 7 — Bước (g.5): Webhook Facebook (`X-Hub-Signature-256`), Đăng ký Webhook Page & Meta Callbacks

| Mã | Ưu tiên | Method & Endpoint | Mô tả | `admin` | `sub_user` | Quyền theo Page / Ghi chú bảo mật |
| :--- | :---: | :--- | :--- | :---: | :---: | :--- |
| M7.1 | **P1** | `GET /api/v1/webhooks/facebook` | Xác minh Webhook (`hub.mode`, `hub.verify_token`, `hub.challenge`) — **trả về `hub.challenge` dạng `text/plain` thuần** (ngoại lệ duy nhất của quy tắc JSON `dry_run`) | Public (Meta) | - | Rate limit theo IP; so sánh `hub.verify_token` bằng `crypto.timingSafeEqual`. |
| M7.2 | **P1** | `POST /api/v1/webhooks/facebook` | Xác thực `X-Hub-Signature-256` trên raw body (tách hex 64 ký tự, **decode sang Buffer 32B** rồi `timingSafeEqual`), lưu `webhook_events` (retention 30 ngày cho `processed`/`ignored`, 90 ngày cho `failed`) & trả `200 OK` ngay | Public (Meta) | - | Rate limit theo IP; xử lý bất đồng bộ qua `webhook-event-process`. |
| M7.3 | **P1** | `POST /api/v1/pages/:pageId/webhook-subscribe` | Đăng ký Page nhận sự kiện Webhook qua `POST /{fb_page_id}/subscribed_apps` | ✅ | ❌ | Chỉ `admin`. Danh sách `subscribed_fields` cần đối chiếu tài liệu Meta. |
| M7.4 | **P2** | `DELETE /api/v1/pages/:pageId/webhook-subscribe` | Hủy đăng ký Webhook của Page qua `DELETE /{fb_page_id}/subscribed_apps` | ✅ | ❌ | Chỉ `admin`. |
| M7.5 | **P2** | `POST /api/v1/webhooks/facebook/deauthorize` | Callback khi người dùng gỡ ứng dụng trên Facebook (xác thực `signed_request` bằng `APP_SECRET`, đánh dấu `revoked` cho tài khoản & Page) | Public (Meta) | - | Cấu hình URL trên Meta App Dashboard (cần đối chiếu tài liệu Meta). |
| M7.6 | **P2** | `POST /api/v1/webhooks/facebook/data-deletion` | Callback yêu cầu xóa dữ liệu từ Meta (xác thực `signed_request`, trả `{ url, confirmation_code }` theo chuẩn Meta) | Public (Meta) | - | Ngoại lệ định dạng trả về theo yêu cầu của Meta (cần đối chiếu tài liệu Meta). |
| M7.7 | **P2** | `GET /api/v1/webhooks/facebook/data-deletion/:confirmationCode` | Kiểm tra trạng thái yêu cầu xóa dữ liệu theo `confirmationCode` | Public | - | Phục vụ trang/endpoint tra cứu trạng thái xóa dữ liệu của Meta. |

---

### Đợt 8 — Bước (g.6): Phân quyền Người dùng Phụ (`sub_user`), Mở khóa User, Thu hồi Phiên, Cảnh báo & Audit Log

| Mã | Ưu tiên | Method & Endpoint | Mô tả | `admin` | `sub_user` | Quyền theo Page / Ghi chú bảo mật |
| :--- | :---: | :--- | :--- | :---: | :---: | :--- |
| M8.1 | **P1** | `GET /api/v1/users` | Danh sách người dùng (`admin` & `sub_user`) | ✅ | ❌ | Chỉ `admin`. |
| M8.2 | **P1** | `POST /api/v1/users` | Tạo tài khoản `sub_user` mới (email lưu chữ thường `lower(email)`) | ✅ | ❌ | Chỉ `admin`. |
| M8.3 | **P1** | `PATCH /api/v1/users/:userId` | Sửa tên, đổi mật khẩu, hoặc khóa/mở khóa bằng `is_active` (chặn Admin tự khóa mình; khi đổi mật khẩu hoặc `is_active=false` tự động thu hồi mọi `sessions`) | ✅ | ❌ | Chỉ `admin`. |
| M8.4 | **P1** | `POST /api/v1/users/:userId/unlock` | Mở khóa tài khoản đang bị khóa tạm do đăng nhập sai (`locked_until = NULL, failed_login_attempts = 0`) | ✅ | ❌ | Chỉ `admin`. Ghi `audit_logs`. |
| M8.5 | **P1** | `GET /api/v1/users/:userId/page-permissions` | Xem danh sách quyền trên từng Page của một `sub_user` | ✅ | ❌ | Chỉ `admin`. |
| M8.6 | **P1** | `PUT /api/v1/users/:userId/page-permissions` | Gán/cập nhật quyền theo từng Page cho `sub_user` (mặc định mọi cờ là `false`, kiểm tra không trùng `page_id` và user đích phải có `role = 'sub_user'`) | ✅ | ❌ | Chỉ `admin`. |
| M8.7 | **P1** | `POST /api/v1/users/:userId/revoke-sessions` | Thu hồi toàn bộ phiên đăng nhập của 1 người dùng | ✅ | ❌ | Chỉ `admin`. |
| M8.8 | **P1** | `POST /api/v1/auth/sessions/revoke-all` | Tự thu hồi toàn bộ phiên đăng nhập của chính mình | ✅ | ✅ | Bắt buộc `X-CSRF-Token` + `Origin` nếu dùng Cookie. |
| M8.9 | **P2** | `GET /api/v1/auth/sessions` | Xem danh sách các phiên đang hoạt động của chính mình (DTO whitelist, không có `token_hash`) | ✅ | ✅ | - |
| M8.10 | **P2** | `DELETE /api/v1/auth/sessions/:sessionId` | Thu hồi 1 phiên đăng nhập cụ thể của chính mình | ✅ | ✅ | Bắt buộc `X-CSRF-Token` + `Origin` nếu dùng Cookie. |
| M8.11 | **P1** | `GET /api/v1/alerts` | Danh sách cảnh báo vận hành (`REAUTH_REQUIRED`, `PAGE_PAUSED_368`, `RATE_LIMIT_BUC_80001`, v.v.) | ✅ (Tất cả) | ✅ (Page được gán) | Phân trang cursor. |
| M8.12 | **P1** | `PATCH /api/v1/alerts/:alertId/resolve` | Đánh dấu đã xử lý cảnh báo | ✅ | ❌ | Chỉ `admin`. |
| M8.13 | **P1** | `GET /api/v1/audit-logs` | Tra cứu nhật ký kiểm toán theo `user_id`, `page_id`, `action`, khoảng thời gian `from <= to` | ✅ | ❌ | Chỉ `admin`. Metadata đã qua bộ lọc che nhạy cảm. |

---

## 4. Schema Validate Chi tiết cho Từng Endpoint (`zod` — `.strict()`)

- **Giới hạn kích thước Request Body:**
  - Các endpoint JSON thông thường (`/api/v1/*`): `express.json({ limit: '256kb' })`.
  - Endpoint Webhook (`POST /api/v1/webhooks/facebook*`): `express.raw({ type: 'application/json', limit: '1mb' })`.
- **Tuyệt đối không dùng `z.coerce.boolean()` cho query string:** Vì trong JavaScript `Boolean("false") === true`, mọi tham số boolean trên query string đều phải dùng `StrictQueryBooleanSchema = z.enum(['true', 'false']).transform((v) => v === 'true')`.

### 4.1. Common Schemas & Helpers (Dùng chung)
```ts
// 1. Helper kiểm tra mảng không có phần tử trùng lặp
function hasUniqueElements<T>(arr: T[]): boolean {
  return new Set(arr).size === arr.length;
}

// 2. Helper kiểm tra URL chỉ dùng http:// hoặc https://
const HttpOrHttpsUrlSchema = z
  .string()
  .trim()
  .url()
  .max(2048)
  .refine((u) => {
    try {
      const parsed = new URL(u);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
      return false;
    }
  }, 'URL chỉ được phép sử dụng giao thức http:// hoặc https://');

// 3. Boolean trên query string an toàn (không dùng z.coerce.boolean)
const StrictQueryBooleanSchema = z
  .enum(['true', 'false'])
  .transform((val) => val === 'true');

// 4. Cursor phân trang: giải mã base64url và kiểm tra đúng cấu trúc { created_at: ISO, id: UUID }
const CursorTokenSchema = z
  .string()
  .trim()
  .min(16)
  .max(512)
  .refine((token) => {
    try {
      const decoded = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
      return (
        typeof decoded === 'object' &&
        decoded !== null &&
        typeof decoded.created_at === 'string' &&
        !Number.isNaN(Date.parse(decoded.created_at)) &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(decoded.id)
      );
    } catch {
      return false;
    }
  }, 'Cursor phân trang không hợp lệ');

const PaginationQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: CursorTokenSchema.optional(),
}).strict();

// 5. Header Idempotency-Key bắt buộc
const IdempotencyHeaderSchema = z.object({
  'idempotency-key': z
    .string()
    .trim()
    .min(8, 'Idempotency-Key tối thiểu 8 ký tự')
    .max(128, 'Idempotency-Key tối đa 128 ký tự')
    .regex(/^[A-Za-z0-9_.:-]+$/, 'Idempotency-Key chỉ chứa chữ, số và ký tự _ . : -'),
});

// 6. Cờ dry_run một chiều trong request: chỉ cho phép ép dry_run = true
const RequestDryRunFieldSchema = z
  .literal(true, {
    errorMap: () => ({
      message: 'Request chỉ được phép truyền dry_run=true; đăng thật chỉ khi DRY_RUN=false trên server',
    }),
  })
  .optional();

// 7. Múi giờ chuẩn của hệ thống
const TimezoneAsiaHoChiMinhSchema = z
  .literal('Asia/Ho_Chi_Minh')
  .default('Asia/Ho_Chi_Minh');

// 8. Khung giờ cho phép theo Asia/Ho_Chi_Minh (hỗ trợ cả trong ngày start < end và qua đêm start > end)
const TimeWindowSchema = z
  .object({
    start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Định dạng HH:mm (00:00 - 23:59)'),
    end: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Định dạng HH:mm (00:00 - 23:59)'),
  })
  .strict()
  .refine((w) => w.start !== w.end, 'Giờ bắt đầu (start) và giờ kết thúc (end) không được trùng nhau');

// 9. Helper kiểm tra ràng buộc chéo giữa post_type, base_message, link_url và media_asset_ids
function validatePostContentFields(
  val: { post_type: string; base_message: string; link_url?: string; media_asset_ids: string[] },
  ctx: z.RefinementCtx
) {
  if (!hasUniqueElements(val.media_asset_ids)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['media_asset_ids'],
      message: 'Danh sách media_asset_ids không được chứa phần tử trùng lặp',
    });
  }
  if (val.post_type === 'text') {
    if (val.base_message.length === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['base_message'], message: 'Bài text bắt buộc có base_message' });
    }
    if (val.link_url) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['link_url'], message: 'Bài text không được có link_url (hãy chọn post_type=link)' });
    }
    if (val.media_asset_ids.length > 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['media_asset_ids'], message: 'Bài text không đính kèm media_asset_ids' });
    }
  } else if (val.post_type === 'link') {
    if (!val.link_url) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['link_url'], message: 'Bài link bắt buộc có link_url' });
    }
    if (val.media_asset_ids.length > 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['media_asset_ids'], message: 'Bài link không đính kèm media_asset_ids' });
    }
  } else if (val.post_type === 'photo') {
    if (val.link_url) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['link_url'], message: 'Bài photo không dùng trường link_url riêng' });
    }
    if (val.media_asset_ids.length !== 1) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['media_asset_ids'], message: 'Bài photo đơn bắt buộc có đúng 1 media_asset_id (loại image)' });
    }
  } else if (val.post_type === 'multi_photo') {
    if (val.link_url) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['link_url'], message: 'Bài multi_photo không dùng trường link_url riêng' });
    }
    if (val.media_asset_ids.length < 2 || val.media_asset_ids.length > 10) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['media_asset_ids'], message: 'Bài multi_photo cần từ 2 đến 10 media_asset_ids (loại image)' });
    }
  } else if (val.post_type === 'video') {
    if (val.link_url) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['link_url'], message: 'Bài video không dùng trường link_url riêng' });
    }
    if (val.media_asset_ids.length !== 1) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['media_asset_ids'], message: 'Bài video bắt buộc có đúng 1 media_asset_id (loại video)' });
    }
  }
  // Lưu ý tầng Service: truy vấn bảng media_assets kiểm tra:
  // - Nếu post_type IN ('photo', 'multi_photo') -> mọi media_asset_ids phải có media_type = 'image' và status = 'ready'.
  // - Nếu post_type === 'video' -> media_asset_id phải có media_type = 'video' và status = 'ready'.
}
```

---

### 4.2. Schema Đợt 1 (Module 1): Auth, OAuth Facebook Login for Business & Pages

1. **`POST /api/v1/auth/login` (`P0`)**
   ```ts
   // Lưu ý: bỏ min(8) ở login để không lộ chính sách mật khẩu hoặc chặn mật khẩu cũ ở tầng validate
   const LoginBodySchema = z.object({
     email: z.string().trim().toLowerCase().email().max(255),
     password: z.string().min(1).max(128),
   }).strict();
   ```
2. **`PATCH /api/v1/auth/password` (`P0`)**
   ```ts
   const ChangeOwnPasswordBodySchema = z.object({
     current_password: z.string().min(1).max(128),
     new_password: z
       .string()
       .min(10, 'Mật khẩu mới tối thiểu 10 ký tự')
       .max(128)
       .regex(/[A-Z]/, 'Phải có ít nhất 1 chữ hoa')
       .regex(/[a-z]/, 'Phải có ít nhất 1 chữ thường')
       .regex(/[0-9]/, 'Phải có ít nhất 1 chữ số'),
   }).strict().refine((v) => v.current_password !== v.new_password, {
     path: ['new_password'],
     message: 'Mật khẩu mới phải khác mật khẩu hiện tại',
   });
   ```
3. **`GET /api/v1/oauth/facebook/url` (`P0`)**
   ```ts
   // Không nhận login_mode từ client; đọc hoàn toàn từ cấu hình server
   const OAuthUrlQuerySchema = z.object({}).strict();
   ```
4. **`GET /api/v1/oauth/facebook/callback` (`P0`)**
   ```ts
   // Hỗ trợ cả nhánh thành công (code + state) và nhánh lỗi từ Meta (error + state)
   const OAuthCallbackQuerySchema = z.object({
     state: z.string().trim().min(32).max(256),
     code: z.string().trim().min(1).max(2048).optional(),
     error: z.string().trim().max(128).optional(),
     error_code: z.string().trim().max(64).optional(),
     error_reason: z.string().trim().max(256).optional(),
     error_description: z.string().trim().max(1024).optional(),
   }).refine((q) => Boolean(q.code) || Boolean(q.error) || Boolean(q.error_code), {
     message: 'Callback OAuth phải có code hoặc thông tin error từ Meta',
   });
   ```
5. **`GET /api/v1/pages` (`P0`)**
   ```ts
   const ListPagesQuerySchema = PaginationQuerySchema.extend({
     status: z.enum(['active', 'revoked', 'paused', 'reauth_required']).optional(),
     is_auto_post_enabled: StrictQueryBooleanSchema.optional(),
   }).strict();
   ```
6. **`PATCH /api/v1/pages/:pageId/config` (`P0` — Chỉ cho phép tắt Auto-Post; bật lại phải qua `/resume`)**
   ```ts
   const UpdatePageConfigBodySchema = z.object({
     is_auto_post_enabled: z
       .literal(false, {
         errorMap: () => ({
           message: 'PATCH /config chỉ cho phép tắt auto-post (false). Để bật lại, hãy gọi POST /api/v1/pages/:pageId/resume',
         }),
       })
       .optional(),
     max_posts_per_day: z.number().int().min(0).max(200).optional(),
     min_interval_seconds: z.number().int().min(0).max(86400).optional(),
     allowed_time_windows: z.array(TimeWindowSchema).min(1).max(6).optional(),
     template_variables: z
       .record(z.string().regex(/^[a-zA-Z0-9_]{1,32}$/), z.string().max(500))
       .optional(),
     configured_insight_metrics: z
       .array(z.string().trim().regex(/^[a-z0-9_]{2,64}$/))
       .max(25)
       .refine(hasUniqueElements, 'configured_insight_metrics không được trùng lặp')
       .optional(),
   }).strict().refine((obj) => Object.keys(obj).length > 0, 'Cần truyền ít nhất 1 trường cấu hình để cập nhật');
   ```
7. **`POST /api/v1/pages/:pageId/resume` (`P0`)**
   ```ts
   const ResumePageBodySchema = z.object({
     note: z.string().trim().max(500).optional(),
   }).strict();
   ```

---

### 4.3. Schema Đợt 2 (Module 2): Tạo/Sửa Bài đăng Text/Link, Đăng ngay & Đối soát

1. **`POST /api/v1/posts` (`P0` — Bắt buộc Header `Idempotency-Key`)**
   ```ts
   const CreatePostBodySchema = z.object({
     title: z.string().trim().max(255).optional(),
     post_type: z.enum(['text', 'link', 'photo', 'multi_photo', 'video']),
     base_message: z.string().trim().max(63206).default(''),
     link_url: HttpOrHttpsUrlSchema.optional(),
     media_asset_ids: z.array(z.string().uuid()).max(10).default([]),
     dedup_window_hours: z.number().int().min(0).max(720).default(24),
     dry_run: RequestDryRunFieldSchema,
     targets: z
       .array(
         z.object({
           page_id: z.string().uuid(),
           variant_message: z.string().trim().min(1).max(63206).optional(),
         }).strict()
       )
       .max(50)
       .refine((items) => hasUniqueElements(items.map((i) => i.page_id)), 'Danh sách targets không được trùng page_id')
       .default([]),
   }).strict().superRefine((val, ctx) => {
     validatePostContentFields(val, ctx);
   });
   ```
2. **`PATCH /api/v1/posts/:postId` (`P0`)**
   ```ts
   const UpdatePostBodySchema = z.object({
     title: z.string().trim().max(255).optional(),
     post_type: z.enum(['text', 'link', 'photo', 'multi_photo', 'video']).optional(),
     base_message: z.string().trim().max(63206).optional(),
     link_url: HttpOrHttpsUrlSchema.nullable().optional(),
     media_asset_ids: z
       .array(z.string().uuid())
       .max(10)
       .refine(hasUniqueElements, 'media_asset_ids không được trùng lặp')
       .optional(),
     dedup_window_hours: z.number().int().min(0).max(720).optional(),
     targets: z
       .array(
         z.object({
           page_id: z.string().uuid(),
           variant_message: z.string().trim().min(1).max(63206).optional(),
         }).strict()
       )
       .max(50)
       .refine((items) => hasUniqueElements(items.map((i) => i.page_id)), 'targets không được trùng page_id')
       .optional(),
   }).strict().refine((obj) => Object.keys(obj).length > 0, 'Cần truyền ít nhất 1 trường để cập nhật');
   // Lưu ý tầng Service: sau khi merge các trường cập nhật với bản ghi posts hiện tại,
   // chạy lại validatePostContentFields(mergedPost) để đảm bảo post_type và nội dung/media luôn nhất quán.
   ```
3. **`GET /api/v1/posts` (`P0`)**
   ```ts
   const ListPostsQuerySchema = PaginationQuerySchema.extend({
     status: z.enum(['draft', 'scheduled', 'processing', 'completed', 'partial_failed', 'failed', 'cancelled']).optional(),
     page_id: z.string().uuid().optional(),
     include_dry_run: StrictQueryBooleanSchema.default('false'),
   }).strict();
   ```
4. **`POST /api/v1/posts/:postId/publish-now` (`P0` — Bắt buộc Header `Idempotency-Key`)**
   ```ts
   const PublishNowBodySchema = z.object({
     dry_run: RequestDryRunFieldSchema,
     stagger_delay_sec: z.number().int().min(0).max(3600).default(0),
     jitter_max_sec: z.number().int().min(0).max(600).default(0),
   }).strict();
   ```
5. **`POST /api/v1/pages/:pageId/reconcile-posts` (`P0`)**
   ```ts
   const ReconcilePostsBodySchema = z.object({
     limit: z.number().int().min(1).max(25).default(10),
   }).strict();
   ```

---

### 4.4. Schema Đợt 3, 4 & 5 (Bước g.1 – g.3): Media, Lên lịch, Lịch lặp & Đăng Hàng loạt

1. **`POST /api/v1/media/from-url` (`P1` — Chống SSRF)**
   ```ts
   const MediaFromUrlBodySchema = z.object({
     media_type: z.enum(['image', 'video']),
     remote_url: z
       .string()
       .trim()
       .url()
       .max(2048)
       .refine((u) => {
         try {
           const parsed = new URL(u);
           return (
             parsed.protocol === 'https:' &&
             (parsed.port === '' || parsed.port === '443') &&
             parsed.username === '' &&
             parsed.password === ''
           );
         } catch {
           return false;
         }
       }, 'Chỉ chấp nhận URL HTTPS trên cổng chuẩn 443 và không chứa thông tin xác thực trong URL'),
     mime_type: z.enum(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'video/mp4', 'video/quicktime']),
   }).strict().refine(
     (v) =>
       (v.media_type === 'image' && v.mime_type.startsWith('image/')) ||
       (v.media_type === 'video' && v.mime_type.startsWith('video/')),
     'mime_type phải khớp với media_type (image/* hoặc video/*)'
   );
   ```
2. **`GET /api/v1/media` (`P1`)**
   ```ts
   const ListMediaQuerySchema = PaginationQuerySchema.extend({
     media_type: z.enum(['image', 'video']).optional(),
   }).strict();
   ```
3. **`POST /api/v1/posts/:postId/schedule` (`P1` — Bắt buộc Header `Idempotency-Key`)**
   ```ts
   const SchedulePostBodySchema = z.object({
     schedule_mode: z.enum(['internal', 'fb_native']).default('internal'),
     scheduled_at: z.string().datetime({ offset: true }),
     timezone: TimezoneAsiaHoChiMinhSchema,
     stagger_delay_sec: z.number().int().min(0).max(3600).default(0),
     jitter_max_sec: z.number().int().min(0).max(600).default(0),
     dry_run: RequestDryRunFieldSchema,
   }).strict().superRefine((val, ctx) => {
     const targetMs = Date.parse(val.scheduled_at);
     const nowMs = Date.now();
     if (val.schedule_mode === 'fb_native') {
       const minMs = nowMs + 10 * 60 * 1000;
       const maxMs = nowMs + 30 * 24 * 60 * 60 * 1000;
       if (targetMs < minMs || targetMs > maxMs) {
         ctx.addIssue({
           code: z.ZodIssueCode.custom,
           path: ['scheduled_at'],
           message: 'Khi dùng schedule_mode=fb_native, scheduled_at phải cách hiện tại từ 10 phút đến 30 ngày',
         });
       }
     } else if (targetMs <= nowMs + 30 * 1000) {
       ctx.addIssue({
         code: z.ZodIssueCode.custom,
         path: ['scheduled_at'],
         message: 'Thời gian hẹn giờ phải lớn hơn thời điểm hiện tại ít nhất 30 giây',
       });
     }
   });
   ```
4. **`POST /api/v1/bulk-posts` (`P1` — Bắt buộc Header `Idempotency-Key`, Tối đa 50 Pages)**
   ```ts
   const BulkPostBodySchema = z.object({
     title: z.string().trim().max(255).optional(),
     post_type: z.enum(['text', 'link', 'photo', 'multi_photo', 'video']),
     base_message: z.string().trim().max(63206).default(''),
     link_url: HttpOrHttpsUrlSchema.optional(),
     media_asset_ids: z.array(z.string().uuid()).max(10).default([]),
     target_page_ids: z
       .array(z.string().uuid())
       .max(50)
       .refine(hasUniqueElements, 'target_page_ids không được trùng lặp')
       .default([]),
     target_group_ids: z
       .array(z.string().uuid())
       .max(20)
       .refine(hasUniqueElements, 'target_group_ids không được trùng lặp')
       .default([]),
     page_variants: z.record(z.string().uuid(), z.string().trim().min(1).max(63206)).default({}),
     schedule_mode: z.enum(['immediate', 'internal', 'fb_native']).default('internal'),
     scheduled_at: z.string().datetime({ offset: true }).optional(),
     timezone: TimezoneAsiaHoChiMinhSchema,
     stagger_delay_sec: z.number().int().min(0).max(3600).default(60),
     jitter_max_sec: z.number().int().min(0).max(600).default(30),
     dedup_window_hours: z.number().int().min(0).max(720).default(24),
     dry_run: RequestDryRunFieldSchema,
   }).strict().superRefine((val, ctx) => {
     // 1. Kiểm tra post_type <-> base_message / link_url / media_asset_ids
     validatePostContentFields(val, ctx);

     // 2. Phải chọn ít nhất 1 Page đích hoặc 1 Nhóm Page
     if (val.target_page_ids.length === 0 && val.target_group_ids.length === 0) {
       ctx.addIssue({
         code: z.ZodIssueCode.custom,
         path: ['target_page_ids'],
         message: 'Phải chọn ít nhất 1 Page đích (target_page_ids) hoặc 1 Nhóm Page (target_group_ids)',
       });
     }

     // 3. Nếu không truyền target_group_ids, mọi key trong page_variants phải nằm trong target_page_ids
     // (Khi có target_group_ids, tầng Service tiếp tục kiểm tra page_variants ⊆ tập Page đích sau khi mở rộng nhóm)
     if (val.target_group_ids.length === 0) {
       const pageSet = new Set(val.target_page_ids);
       for (const variantPageId of Object.keys(val.page_variants)) {
         if (!pageSet.has(variantPageId)) {
           ctx.addIssue({
             code: z.ZodIssueCode.custom,
             path: ['page_variants', variantPageId],
             message: `page_id ${variantPageId} trong page_variants không thuộc danh sách target_page_ids`,
           });
         }
       }
     }

     // 4. Ràng buộc schedule_mode <-> scheduled_at
     const nowMs = Date.now();
     if (val.schedule_mode === 'immediate') {
       if (val.scheduled_at !== undefined) {
         ctx.addIssue({
           code: z.ZodIssueCode.custom,
           path: ['scheduled_at'],
           message: 'Khi schedule_mode=immediate, không được truyền scheduled_at',
         });
       }
     } else {
       if (!val.scheduled_at) {
         ctx.addIssue({
           code: z.ZodIssueCode.custom,
           path: ['scheduled_at'],
           message: `Khi schedule_mode=${val.schedule_mode}, bắt buộc phải truyền scheduled_at`,
         });
       } else {
         const baseMs = Date.parse(val.scheduled_at);
         if (val.schedule_mode === 'fb_native') {
           const minMs = nowMs + 10 * 60 * 1000;
           const maxMs = nowMs + 30 * 24 * 60 * 60 * 1000;
           const maxStaggerMs = (Math.max(1, val.target_page_ids.length) - 1) * val.stagger_delay_sec * 1000 + val.jitter_max_sec * 1000;
           if (baseMs < minMs || baseMs + maxStaggerMs > maxMs) {
             ctx.addIssue({
               code: z.ZodIssueCode.custom,
               path: ['scheduled_at'],
               message: 'Với fb_native, thời điểm hẹn (kể cả cộng giãn cách + jitter) phải nằm trong khoảng 10 phút đến 30 ngày',
             });
           }
         } else if (baseMs <= nowMs + 30 * 1000) {
           ctx.addIssue({
             code: z.ZodIssueCode.custom,
             path: ['scheduled_at'],
             message: 'scheduled_at phải lớn hơn thời điểm hiện tại ít nhất 30 giây',
           });
         }
       }
     }
   });
   ```
5. **`POST /api/v1/recurring-schedules` & `PATCH /api/v1/recurring-schedules/:scheduleId` (`P1`)**
   ```ts
   const CreateRecurringScheduleBodySchema = z.object({
     title: z.string().trim().min(2).max(255),
     post_type: z.enum(['text', 'link', 'photo', 'multi_photo', 'video']),
     base_message: z.string().trim().max(63206).default(''),
     link_url: HttpOrHttpsUrlSchema.optional(),
     media_asset_ids: z.array(z.string().uuid()).max(10).default([]),
     frequency: z.enum(['daily', 'weekly']),
     days_of_week: z
       .array(z.number().int().min(1).max(7))
       .max(7)
       .refine(hasUniqueElements, 'days_of_week không được chứa ngày trùng lặp')
       .default([]),
     time_of_day: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/, 'Định dạng HH:mm hoặc HH:mm:ss'),
     timezone: TimezoneAsiaHoChiMinhSchema,
     start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
     end_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
     stagger_delay_sec: z.number().int().min(0).max(3600).default(60),
     jitter_max_sec: z.number().int().min(0).max(600).default(30),
     target_page_ids: z
       .array(z.string().uuid())
       .max(50)
       .refine(hasUniqueElements, 'target_page_ids không được trùng lặp')
       .default([]),
     target_group_ids: z
       .array(z.string().uuid())
       .max(20)
       .refine(hasUniqueElements, 'target_group_ids không được trùng lặp')
       .default([]),
     page_variants: z.record(z.string().uuid(), z.string().trim().min(1).max(63206)).default({}),
     dry_run: RequestDryRunFieldSchema,
   }).strict().superRefine((val, ctx) => {
     validatePostContentFields(val, ctx);

     if (val.target_page_ids.length === 0 && val.target_group_ids.length === 0) {
       ctx.addIssue({
         code: z.ZodIssueCode.custom,
         path: ['target_page_ids'],
         message: 'Phải chọn ít nhất 1 target_page_ids hoặc 1 target_group_ids',
       });
     }
     if (val.frequency === 'daily' && val.days_of_week.length > 0) {
       ctx.addIssue({
         code: z.ZodIssueCode.custom,
         path: ['days_of_week'],
         message: 'Khi frequency=daily, mảng days_of_week bắt buộc phải để rỗng ([])',
       });
     }
     if (val.frequency === 'weekly' && val.days_of_week.length === 0) {
       ctx.addIssue({
         code: z.ZodIssueCode.custom,
         path: ['days_of_week'],
         message: 'Khi frequency=weekly, bắt buộc chọn ít nhất 1 ngày trong days_of_week (1..7)',
       });
     }
     if (val.end_date && val.end_date < val.start_date) {
       ctx.addIssue({
         code: z.ZodIssueCode.custom,
         path: ['end_date'],
         message: 'end_date phải lớn hơn hoặc bằng start_date',
       });
     }
     if (val.target_group_ids.length === 0) {
       const pageSet = new Set(val.target_page_ids);
       for (const variantPageId of Object.keys(val.page_variants)) {
         if (!pageSet.has(variantPageId)) {
           ctx.addIssue({
             code: z.ZodIssueCode.custom,
             path: ['page_variants', variantPageId],
             message: `page_id ${variantPageId} trong page_variants không thuộc danh sách target_page_ids`,
           });
         }
       }
     }
   });

   const UpdateRecurringScheduleBodySchema = z.object({
     title: z.string().trim().min(2).max(255).optional(),
     base_message: z.string().trim().max(63206).optional(),
     link_url: HttpOrHttpsUrlSchema.nullable().optional(),
     media_asset_ids: z.array(z.string().uuid()).max(10).refine(hasUniqueElements).optional(),
     frequency: z.enum(['daily', 'weekly']).optional(),
     days_of_week: z.array(z.number().int().min(1).max(7)).max(7).refine(hasUniqueElements).optional(),
     time_of_day: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/).optional(),
     start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
     end_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
     stagger_delay_sec: z.number().int().min(0).max(3600).optional(),
     jitter_max_sec: z.number().int().min(0).max(600).optional(),
     target_page_ids: z.array(z.string().uuid()).max(50).refine(hasUniqueElements).optional(),
     target_group_ids: z.array(z.string().uuid()).max(20).refine(hasUniqueElements).optional(),
     page_variants: z.record(z.string().uuid(), z.string().trim().min(1).max(63206)).optional(),
     is_active: z.boolean().optional(),
   }).strict().refine((obj) => Object.keys(obj).length > 0, 'Cần truyền ít nhất 1 trường để cập nhật');
   // Lưu ý tầng Service: sau khi merge với bản ghi recurring_schedules hiện tại, chạy lại toàn bộ kiểm tra chéo
   // (post_type <-> media/link, frequency <-> days_of_week, end_date >= start_date, page_variants ⊆ target pages <= 50).
   ```
6. **`POST /api/v1/page-groups` & `PUT /api/v1/page-groups/:groupId` (`P1`)**
   ```ts
   const PageGroupBodySchema = z.object({
     name: z.string().trim().min(2).max(128),
     description: z.string().trim().max(500).optional(),
     page_ids: z
       .array(z.string().uuid())
       .min(1)
       .max(50)
       .refine(hasUniqueElements, 'Danh sách page_ids trong nhóm không được trùng lặp'),
   }).strict();
   ```

---

### 4.5. Schema Đợt 6, 7 & 8 (Bước g.4 – g.6): Insights, Webhook, Users, Alerts & Audit Logs

1. **`GET /api/v1/post-targets/:targetId/insights` & `GET /api/v1/pages/:pageId/insights/summary` (`P1`)**
   ```ts
   const InsightsQuerySchema = PaginationQuerySchema.extend({
     from: z.string().datetime({ offset: true }).optional(),
     to: z.string().datetime({ offset: true }).optional(),
     include_dry_run: StrictQueryBooleanSchema.default('false'),
   }).strict().refine(
     (q) => !q.from || !q.to || Date.parse(q.from) <= Date.parse(q.to),
     { path: ['to'], message: 'Thời gian kết thúc (to) phải lớn hơn hoặc bằng thời gian bắt đầu (from)' }
   );
   ```
2. **`GET /api/v1/webhooks/facebook` & `POST /api/v1/webhooks/facebook` (`P1`)**
   ```ts
   const WebhookVerifyQuerySchema = z.object({
     'hub.mode': z.literal('subscribe'),
     'hub.verify_token': z.string().min(1).max(256),
     'hub.challenge': z.string().min(1).max(256),
   });

   const WebhookSignatureHeaderSchema = z.object({
     'x-hub-signature-256': z.string().regex(/^sha256=[a-fA-F0-9]{64}$/),
   });

   const WebhookPostBodySchema = z.object({
     object: z.literal('page'),
     entry: z.array(
       z.object({
         id: z.string().min(1).max(64),
         time: z.number().int().optional(),
         changes: z.array(z.record(z.any())).optional(),
         messaging: z.array(z.record(z.any())).optional(),
       })
     ).min(1).max(100),
   });

   // Schema cho POST /api/v1/pages/:pageId/webhook-subscribe
   const PageWebhookSubscribeBodySchema = z.object({
     subscribed_fields: z
       .array(z.string().trim().regex(/^[a-z0-9_]{2,64}$/))
       .min(1)
       .max(20)
       .refine(hasUniqueElements, 'subscribed_fields không được trùng lặp')
       .default(['feed']), // Danh sách trường hợp lệ cần đối chiếu tài liệu Meta
   }).strict();

   // Schema cho POST /api/v1/webhooks/facebook/deauthorize và data-deletion
   const MetaSignedRequestBodySchema = z.object({
     signed_request: z.string().trim().min(16).max(8192),
   });
   ```
3. **`POST /api/v1/users`, `PATCH /api/v1/users/:userId`, `PUT /api/v1/users/:userId/page-permissions` (`P1` — Chỉ Admin)**
   ```ts
   const CreateUserBodySchema = z.object({
     email: z.string().trim().toLowerCase().email().max(255),
     password: z
       .string()
       .min(10, 'Mật khẩu tối thiểu 10 ký tự')
       .max(128)
       .regex(/[A-Z]/, 'Phải có ít nhất 1 chữ hoa')
       .regex(/[a-z]/, 'Phải có ít nhất 1 chữ thường')
       .regex(/[0-9]/, 'Phải có ít nhất 1 chữ số'),
     full_name: z.string().trim().min(2).max(255),
     role: z.enum(['admin', 'sub_user']).default('sub_user'),
   }).strict();

   const UpdateUserBodySchema = z.object({
     full_name: z.string().trim().min(2).max(255).optional(),
     password: z
       .string()
       .min(10)
       .max(128)
       .regex(/[A-Z]/)
       .regex(/[a-z]/)
       .regex(/[0-9]/)
       .optional(),
     is_active: z.boolean().optional(),
   }).strict().refine((obj) => Object.keys(obj).length > 0, 'Cần ít nhất 1 trường để cập nhật');

   // Quyền mặc định là false (Least Privilege); không giới hạn ở 50 Page nhưng cấm trùng lặp page_id
   // Tầng Service bắt buộc kiểm tra user đích (:userId) có role === 'sub_user'
   const SetUserPagePermissionsBodySchema = z.object({
     permissions: z
       .array(
         z.object({
           page_id: z.string().uuid(),
           can_create_post: z.boolean().default(false),
           can_schedule_post: z.boolean().default(false),
           can_publish_now: z.boolean().default(false),
           can_view_insights: z.boolean().default(false),
         }).strict()
       )
       .max(500)
       .refine((items) => hasUniqueElements(items.map((i) => i.page_id)), 'Danh sách permissions không được trùng page_id'),
   }).strict();
   ```
4. **`GET /api/v1/alerts`, `PATCH /api/v1/alerts/:alertId/resolve`, `GET /api/v1/audit-logs` (`P1`)**
   ```ts
   const ListAlertsQuerySchema = PaginationQuerySchema.extend({
     resolved: StrictQueryBooleanSchema.optional(),
     severity: z.enum(['info', 'warning', 'critical']).optional(),
     page_id: z.string().uuid().optional(),
     alert_type: z
       .enum([
         'REAUTH_REQUIRED',
         'PAGE_PAUSED_368',
         'PAGE_REVOKED',
         'RATE_LIMIT_BUC_80001',
         'STUCK_POST_UNCONFIRMED',
         'INSIGHT_METRIC_DEPRECATED',
       ])
       .optional(),
   }).strict();

   const ResolveAlertBodySchema = z.object({
     resolution_note: z.string().trim().max(500).optional(),
   }).strict();

   const ListAuditLogsQuerySchema = PaginationQuerySchema.extend({
     user_id: z.string().uuid().optional(),
     page_id: z.string().uuid().optional(),
     action: z.string().trim().max(128).optional(),
     from: z.string().datetime({ offset: true }).optional(),
     to: z.string().datetime({ offset: true }).optional(),
   }).strict().refine(
     (q) => !q.from || !q.to || Date.parse(q.from) <= Date.parse(q.to),
     { path: ['to'], message: 'Thời gian to phải lớn hơn hoặc bằng from' }
   );
   ```
