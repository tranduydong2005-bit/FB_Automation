#!/usr/bin/env node
/**
 * Smoke test E2E local cho chế độ `DRY_RUN=true` (`scripts/smoke-e2e.mjs`).
 * - Chỉ sử dụng biến môi trường (`BASE_URL`, `SMOKE_ADMIN_EMAIL`, `SMOKE_ADMIN_PASSWORD`).
 * - Không đọc `.env`, không hardcode mật khẩu, tuyệt đối không in cookie/token/password ra console.
 */

import crypto from 'node:crypto';

function sanitizeBaseUrl(rawUrl) {
  const candidate = (rawUrl || 'http://127.0.0.1:3000').trim();
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`BASE_URL không hợp lệ: ${candidate}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`BASE_URL chỉ hỗ trợ http:// hoặc https:// (nhận được ${parsed.protocol})`);
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return {
    baseUrl: `${parsed.origin}${cleanPath}`,
    origin: parsed.origin,
  };
}

function extractSessionCookie(headers) {
  const setCookies =
    typeof headers.getSetCookie === 'function'
      ? headers.getSetCookie()
      : headers.get('set-cookie')
        ? [headers.get('set-cookie')]
        : [];

  for (const rawCookie of setCookies) {
    const pair = String(rawCookie || '').split(';')[0]?.trim();
    if (!pair) continue;
    if (pair.startsWith('__Host-fb_session=') || pair.startsWith('fb_session=')) {
      return pair;
    }
  }
  return null;
}

async function parseJsonSafe(res) {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { raw_text_length: text.length };
  }
}

function assertCondition(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function formatHttpFailure(res, body) {
  const code = body?.error?.code || body?.code || 'UNKNOWN';
  const msg = body?.error?.message || body?.message || '';
  return `HTTP ${res.status} (${code}${msg ? `: ${msg}` : ''})`;
}

async function runStep(label, fn) {
  try {
    const detail = await fn();
    console.log(`[PASS] ${label}${detail ? ` — ${detail}` : ''}`);
  } catch (err) {
    console.error(`[FAIL] ${label} — ${err?.message || String(err)}`);
    throw err;
  }
}

async function main() {
  const email = process.env.SMOKE_ADMIN_EMAIL?.trim() || '';
  const password = process.env.SMOKE_ADMIN_PASSWORD || '';

  if (!email || !password) {
    console.error(
      'Thiếu biến môi trường bắt buộc SMOKE_ADMIN_EMAIL hoặc SMOKE_ADMIN_PASSWORD.\n' +
        'Cách chạy:\n' +
        '  SMOKE_ADMIN_EMAIL=admin@example.com SMOKE_ADMIN_PASSWORD=... npm run smoke:e2e\n' +
        '  (Tùy chọn: BASE_URL=http://127.0.0.1:3000)'
    );
    process.exit(1);
  }

  const { baseUrl, origin } = sanitizeBaseUrl(process.env.BASE_URL);
  console.log(`Bắt đầu Smoke E2E tại ${baseUrl} (Origin: ${origin})`);

  let sessionCookie = null;
  let csrfToken = null;
  let createdPostId = null;

  async function apiRequest(method, apiPath, { jsonBody = null, headers = {} } = {}) {
    const reqHeaders = {
      Origin: origin,
      ...headers,
    };
    if (sessionCookie) {
      reqHeaders.Cookie = sessionCookie;
    }
    if (csrfToken && method !== 'GET' && method !== 'HEAD') {
      reqHeaders['X-CSRF-Token'] = csrfToken;
    }

    const init = {
      method,
      headers: reqHeaders,
    };
    if (jsonBody !== null) {
      reqHeaders['Content-Type'] = 'application/json';
      init.body = JSON.stringify(jsonBody);
    }

    const res = await fetch(`${baseUrl}${apiPath}`, init);
    const body = await parseJsonSafe(res);
    return { res, body };
  }

  try {
    await runStep('GET /api/v1/health', async () => {
      const { res, body } = await apiRequest('GET', '/api/v1/health');
      assertCondition(res.status === 200, formatHttpFailure(res, body));
      assertCondition(body?.ok === true, 'Phản hồi không có ok=true');
      assertCondition(
        body?.dry_run === true,
        `Server phải chạy ở chế độ DRY_RUN=true (nhận dry_run=${String(body?.dry_run)})`
      );
      return `status=${body?.data?.status}, dry_run=true`;
    });

    await runStep('GET /api/v1/ready', async () => {
      const { res, body } = await apiRequest('GET', '/api/v1/ready');
      assertCondition(res.status === 200, formatHttpFailure(res, body));
      assertCondition(body?.ok === true && body?.dry_run === true, 'Ready response không hợp lệ');
      return `db=${body?.data?.database}, queue=${body?.data?.queue}`;
    });

    await runStep('POST /api/v1/auth/login', async () => {
      const { res, body } = await apiRequest('POST', '/api/v1/auth/login', {
        jsonBody: { email, password },
      });
      assertCondition(res.status === 200, formatHttpFailure(res, body));
      assertCondition(body?.ok === true, 'Login response không có ok=true');

      const cookie = extractSessionCookie(res.headers);
      const token = body?.data?.csrf_token;
      assertCondition(Boolean(cookie), 'Không nhận được session cookie từ Set-Cookie');
      assertCondition(typeof token === 'string' && token.length >= 16, 'Thiếu csrf_token hợp lệ');

      sessionCookie = cookie;
      csrfToken = token;
      return `role=${body?.data?.user?.role || 'unknown'}`;
    });

    await runStep('GET /api/v1/auth/me', async () => {
      const { res, body } = await apiRequest('GET', '/api/v1/auth/me');
      assertCondition(res.status === 200, formatHttpFailure(res, body));
      assertCondition(
        body?.ok === true && body?.data?.user?.email === email.toLowerCase(),
        'Thông tin user từ /auth/me không khớp'
      );
      return `user_id=${body?.data?.user?.id}`;
    });

    for (const endpoint of [
      '/api/v1/pages',
      '/api/v1/media',
      '/api/v1/posts',
      '/api/v1/alerts',
      '/api/v1/audit-logs',
    ]) {
      await runStep(`GET ${endpoint}`, async () => {
        const { res, body } = await apiRequest('GET', endpoint);
        assertCondition(res.status === 200, formatHttpFailure(res, body));
        assertCondition(body?.ok === true && body?.dry_run === true, 'Response không hợp lệ');
        const count = Array.isArray(body?.data?.items)
          ? body.data.items.length
          : Array.isArray(body?.data?.pages)
            ? body.data.pages.length
            : null;
        return count !== null ? `items=${count}` : 'ok';
      });
    }

    await runStep('POST /api/v1/posts (tạo bài nháp DRY_RUN)', async () => {
      const idempotencyKey = `smoke-e2e-${crypto.randomUUID()}`;
      const { res, body } = await apiRequest('POST', '/api/v1/posts', {
        headers: {
          'Idempotency-Key': idempotencyKey,
        },
        jsonBody: {
          title: 'Smoke E2E Draft',
          post_type: 'text',
          base_message: `Smoke E2E verification draft (${new Date().toISOString()})`,
          dry_run: true,
          targets: [],
        },
      });
      assertCondition(res.status === 201, formatHttpFailure(res, body));
      const postId = body?.data?.post?.id;
      assertCondition(typeof postId === 'string' && postId.length > 0, 'Thiếu data.post.id');
      assertCondition(
        body?.data?.post?.status === 'draft',
        `Trạng thái bài mới phải là draft (nhận ${body?.data?.post?.status})`
      );
      createdPostId = postId;
      return `post_id=${postId}`;
    });

    await runStep('GET /api/v1/posts/:postId', async () => {
      const { res, body } = await apiRequest('GET', `/api/v1/posts/${createdPostId}`);
      assertCondition(res.status === 200, formatHttpFailure(res, body));
      assertCondition(
        body?.ok === true && body?.data?.post?.id === createdPostId,
        'Không đọc lại được đúng bài nháp vừa tạo'
      );
      return `status=${body?.data?.post?.status}`;
    });

    await runStep('DELETE /api/v1/posts/:postId', async () => {
      const postIdToDelete = createdPostId;
      const { res, body } = await apiRequest('DELETE', `/api/v1/posts/${postIdToDelete}`);
      assertCondition(res.status === 200, formatHttpFailure(res, body));
      assertCondition(body?.ok === true, 'Xóa bài nháp không trả ok=true');
      createdPostId = null;
      return `deleted=${postIdToDelete}`;
    });

    await runStep('POST /api/v1/auth/logout', async () => {
      const { res, body } = await apiRequest('POST', '/api/v1/auth/logout');
      assertCondition(res.status === 200, formatHttpFailure(res, body));
      assertCondition(body?.data?.logged_out === true, 'Logout không trả logged_out=true');
      sessionCookie = null;
      csrfToken = null;
      return 'logged_out=true';
    });

    console.log('Smoke E2E DRY_RUN=true hoàn tất: tất cả bước PASS.');
  } finally {
    if (createdPostId && sessionCookie && csrfToken) {
      try {
        await apiRequest('DELETE', `/api/v1/posts/${createdPostId}`);
      } catch {
        // Best-effort cleanup
      }
    }
    if (sessionCookie && csrfToken) {
      try {
        await apiRequest('POST', '/api/v1/auth/logout');
      } catch {
        // Best-effort cleanup
      }
    }
  }
}

main().catch(() => {
  process.exit(1);
});
